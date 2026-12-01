"""#73 N13 judge reader for the canonical Linux alert checks; standard library only.

Installed by relay-alert-successor.py as alerts/q73_n13.py and wired into checks.CHECKS as two
separate checks (RULING_N13R4 R-6):

  linux-q73-n13      -> /srv/v6-prod/control/n13/STATUS.json      (Mon 12-07 full run)
  linux-q73-n13-sat  -> /srv/v6-prod/control/n13-sat/STATUS.json  (Sat 12-05 subset)

Configuration is rules.checks.q73N13.judges[<check name>] from ALERT_RULE_FRAGMENT_q73-n13-r4.json
(statusPath, service, instantsCst, activeFromCst, activeToCst).  The rules themselves are installed by
ops-coord with that fragment; this module only reads.  It reads the judge's STATUS.json (schema
Q73_N13_STATUS_V1, written by n13_judge.write_status_and_alert) and `systemctl --user show` of the
judge service.  Nothing is started, enabled or written.

Findings per check (<p> = linux/q73-n13 or linux/q73-n13-sat, <r> = linux-q73-n13 or linux-q73-n13-sat):
  <p>/alert       rule <r>-alert  STATUS.alert true or outcome in ALERT_OUTCOMES.  Not time-gated.
  <p>/unit        rule <r>-unit   systemd Result != success.  Unit not loaded -> not judged.
  <p>/stale       rule <r>-stale  only from activeFrom + 15 min to activeTo: STATUS missing, runAt
                                  unreadable, or runAt before the latest instant whose +15 min passed.
  <p>/read-error  rule <r>-alert  STATUS present but refused/unreadable/unparseable/wrong shape, or
                                  the systemctl read failed.  The fragment has no read-error rule and
                                  the agent drops findings with an unknown rule, so a read error rides
                                  on the alert rule: never green.
active None = not judged (PENDING), never an alert.
"""
import errno
import json
import os
import stat
from datetime import datetime, timedelta, timezone

CST = timezone(timedelta(hours=8))
STATUS_SCHEMA = "Q73_N13_STATUS_V1"
ALERT_OUTCOMES = frozenset({"FAIL", "ERROR", "CHAIN_BROKEN", "ENABLE_PARTIAL", "ENABLE_DRIFT"})
GRACE = timedelta(minutes=15)
RUN_AT_TOLERANCE = timedelta(seconds=60)
MAX_BYTES = 65536
SYSTEMCTL = "/usr/bin/systemctl"
MON = "linux-q73-n13"
SAT = "linux-q73-n13-sat"
LABELS = {MON: "N13 首日验收（周一）", SAT: "N13 周六子集"}


class Q73N13ConfigError(Exception):
    pass


def _finding(key, rule, active, title, reason=None, detail=None):
    row = {"key": key, "rule": rule, "active": active, "title": title}
    if reason:
        row["reason"] = reason
    if detail:
        row["detail"] = detail
    return row


def _cst_instant(text):
    return datetime.strptime(text, "%Y-%m-%d %H:%M").replace(tzinfo=CST)


def _parse_run_at(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


def read_status(path):
    """-> ("missing", None) | ("ok", dict) | ("error", code).  Missing = ENOENT only (file or parent)."""
    flags = os.O_RDONLY | os.O_NONBLOCK
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return "missing", None
        return "error", "OPEN_" + (errno.errorcode.get(exc.errno) or "OSERROR")
    try:
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode):
            return "error", "NOT_REGULAR_FILE"
        if meta.st_size > MAX_BYTES:
            return "error", "TOO_LARGE"
        raw = os.read(fd, MAX_BYTES + 1)
    except OSError as exc:
        return "error", "READ_" + (errno.errorcode.get(exc.errno) or "OSERROR")
    finally:
        os.close(fd)
    if len(raw) > MAX_BYTES:
        return "error", "TOO_LARGE"
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError):
        return "error", "UNPARSEABLE"
    if not isinstance(doc, dict):
        return "error", "NOT_OBJECT"
    if "schema" in doc and doc["schema"] != STATUS_SCHEMA:
        return "error", "SCHEMA"
    if "outcome" not in doc and "alert" not in doc:
        return "error", "NO_OUTCOME"
    if "outcome" in doc and not isinstance(doc["outcome"], str):
        return "error", "OUTCOME_TYPE"
    if "alert" in doc and not isinstance(doc["alert"], bool):
        return "error", "ALERT_TYPE"
    return "ok", doc


def read_unit(runner, service):
    """-> ("ok", {Result,...}) | ("not-loaded", values) | ("error", code)."""
    try:
        rc, out, _ = runner([SYSTEMCTL, "--user", "show", service, "-p", "LoadState", "-p", "Result",
                             "-p", "ExecMainStatus", "-p", "ActiveEnterTimestamp"], None, 15)
    except Exception as exc:  # timeout, missing binary: a failed read, never healthy
        return "error", "SYSTEMCTL_" + type(exc).__name__
    if rc != 0:
        return "error", f"SYSTEMCTL_RC_{rc}"
    values = {}
    for line in (out or "").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            values[key] = value
    if values.get("LoadState") == "not-found":
        return "not-loaded", values
    if not values.get("Result"):
        return "error", "SYSTEMCTL_NO_RESULT"
    return "ok", values


def _stale(judge, kind, doc, now):
    """-> (active, reason, detail).  None outside the judge window or inside the first grace."""
    start, end = _cst_instant(judge["activeFromCst"]), _cst_instant(judge["activeToCst"])
    due = [i for i in (_cst_instant(t) for t in judge["instantsCst"]) if i + GRACE <= now]
    if now < start + GRACE or now > end or not due:
        return None, None, None
    latest = max(due)
    detail = {"expectedSince": latest.isoformat()}
    if kind == "missing":
        return True, "STATUS_MISSING", detail
    if kind != "ok":
        return None, None, None  # the read error carries it
    run_at = _parse_run_at(doc.get("runAt"))
    detail["runAt"] = doc.get("runAt")
    if run_at is None:
        return True, "RUNAT_UNREADABLE", detail
    if run_at < latest - RUN_AT_TOLERANCE:
        return True, "STATUS_STALE", detail
    return False, None, detail


def findings_for(name, judge, runner, now):
    prefix = "linux/" + name[len("linux-"):]
    label = LABELS.get(name, name)
    kind, value = read_status(judge["statusPath"])
    unit_kind, unit = read_unit(runner, judge["service"])
    errors = []
    if kind == "error":
        errors.append("STATUS:" + value)
    if unit_kind == "error":
        errors.append("UNIT:" + unit)
    out = []

    if kind == "ok":
        outcome = value.get("outcome")
        firing = value.get("alert") is True or outcome in ALERT_OUTCOMES
        out.append(_finding(f"{prefix}/alert", f"{name}-alert", firing,
                            f"{label}判定 {outcome or '—'}" + ("（告警）" if firing else ""),
                            reason=(outcome or "ALERT") if firing else None,
                            detail={k: value.get(k) for k in ("seq", "runAt", "outcome", "reason", "failedItems",
                                                              "errorItems", "resultFile") if k in value}))
    else:
        out.append(_finding(f"{prefix}/alert", f"{name}-alert", None,
                            f"{label} STATUS " + ("尚不存在" if kind == "missing" else "不可读，不判断")))

    if unit_kind == "ok":
        result = unit.get("Result")
        bad = result != "success"
        out.append(_finding(f"{prefix}/unit", f"{name}-unit", bad, f"{judge['service']} Result={result}",
                            reason=f"RESULT_{result}" if bad else None,
                            detail={"ExecMainStatus": unit.get("ExecMainStatus"),
                                    "ActiveEnterTimestamp": unit.get("ActiveEnterTimestamp")} if bad else None))
    else:
        out.append(_finding(f"{prefix}/unit", f"{name}-unit", None,
                            f"{judge['service']} " + ("未加载" if unit_kind == "not-loaded" else "读取失败，不判断")))

    active, reason, detail = _stale(judge, kind, value, now)
    title = {None: f"{label} STATUS 新鲜度不判断（窗口外或读取失败）", False: f"{label} STATUS 按时更新"}.get(
        active, f"{label} STATUS 未按时更新（{reason}）")
    out.append(_finding(f"{prefix}/stale", f"{name}-stale", active, title, reason=reason, detail=detail))

    out.append(_finding(f"{prefix}/read-error", f"{name}-alert", bool(errors),
                        f"{label}读取失败：{'，'.join(errors)}" if errors else f"{label}读取正常",
                        reason=errors[0] if errors else None,
                        detail={"errors": errors, "statusPath": judge["statusPath"]} if errors else None))
    return out


def check_named(ctx, name):
    judge = ((ctx.cfg.get("q73N13") or {}).get("judges") or {}).get(name)
    if not isinstance(judge, dict):
        if name in (ctx.rules.get("sources") or {}):
            raise Q73N13ConfigError("Q73N13_CONFIG_MISSING:" + name)
        return []
    return findings_for(name, judge, ctx.run, ctx.now)


def check_mon(ctx):
    return check_named(ctx, MON)


def check_sat(ctx):
    return check_named(ctx, SAT)
