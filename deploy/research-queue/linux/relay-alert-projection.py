"""Canonical #137 closed runtime projections; standard library only."""
import json
import os
import stat
import hashlib
import importlib.util
from datetime import datetime, timedelta, timezone


SPECS = {
    "relay": {
        "rule": "qrp-relay-runtime",
        "service": "relay-linux.service",
        "timer": "relay-linux.timer",
        "status": "/srv/research-lane/ops-logs/research-queue-relay/status.json",
        "schema": "Q137_RELAY_STATUS_V1",
        "fresh": 25,
    },
    "trl": {
        "rule": "qrp-trl-registrar-runtime",
        "service": "trl-registrar-linux.service",
        "timer": "trl-registrar-linux.timer",
        "status": "/srv/research-lane/ops-logs/trl-registrar/status.json",
        "schema": "Q137_TRL_REGISTRAR_STATUS_V1",
        "fresh": 5,
    },
}

STATUS_FIELDS = frozenset(("schema", "lastOkAt", "rc", "counts", "error"))
SELF_AUDIT_RULE = "qrp-alert-self-audit"


def _parse_time(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(timezone.utc)


def _show(runner, unit, fields):
    rc, out, _ = runner([
        "/usr/bin/systemctl", "--user", "show", unit,
        *[item for field in fields for item in ("-p", field)],
    ], None, 15)
    values = {}
    for line in out.splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            values[key] = value
    return rc, values


def _read(path):
    flags = os.O_RDONLY | os.O_NONBLOCK
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(path, flags)
        try:
            meta = os.fstat(fd)
            if not stat.S_ISREG(meta.st_mode) or meta.st_size > 65536:
                return None
            raw = os.read(fd, 65537)
        finally:
            os.close(fd)
        if len(raw) > 65536:
            return None
        return json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeError, ValueError):
        return None


def _closed_status(status, spec):
    if not isinstance(status, dict) or set(status) != STATUS_FIELDS:
        return False
    if status["schema"] != spec["schema"]:
        return False
    if isinstance(status["rc"], bool) or not isinstance(status["rc"], int):
        return False
    if not isinstance(status["counts"], dict):
        return False
    if status["rc"] == 0:
        return status["error"] is None
    return status["error"] is None or isinstance(status["error"], str)


def evaluate(name, service_read, timer_read, status, now):
    spec = SPECS[name]
    src, service = service_read
    trc, timer = timer_read
    detail = {"service": service, "timer": timer, "status": status}
    required_timer = ("LoadState", "UnitFileState", "ActiveState")
    if trc != 0 or any(not timer.get(key) for key in required_timer):
        return True, "TIMER_STATE_UNKNOWN", detail
    disabled = timer["UnitFileState"] == "disabled"
    if not disabled and (timer["UnitFileState"] != "enabled" or timer["LoadState"] != "loaded"):
        return True, "TIMER_STATE_INVALID", detail
    # A staged-disabled workload is explicitly outside the health population.
    # This must precede service/status inspection: an unstarted service has no
    # successful result or status file yet and is not a live incident.
    if disabled:
        return None, "NOT_APPLICABLE", detail
    required_service = ("LoadState", "ActiveState", "Result", "ExecMainStatus")
    if src != 0 or any(not service.get(key) for key in required_service):
        return True, "SERVICE_STATE_UNKNOWN", detail
    if (service["ActiveState"] == "inactive" and not service.get("InvocationID") and
            status is None):
        return None, "NOT_APPLICABLE", detail
    if timer["ActiveState"] != "active":
        return True, "TIMER_NOT_ACTIVE", detail
    try:
        exit_code = int(service["ExecMainStatus"])
    except (TypeError, ValueError):
        return True, "SERVICE_RESULT_MALFORMED", detail
    if service["ActiveState"] == "failed" or service["Result"] != "success" or exit_code != 0:
        return True, "SERVICE_FAILED", detail
    if not _closed_status(status, spec):
        return True, "STATUS_MISSING_OR_MALFORMED", detail
    if status["rc"] != 0:
        return True, "STATUS_NONZERO", detail
    last_ok = _parse_time(status["lastOkAt"])
    if last_ok is None:
        return True, "LAST_OK_MISSING_OR_MALFORMED", detail
    if last_ok > now:
        return True, "LAST_OK_IN_FUTURE", detail
    if now - last_ok > timedelta(minutes=spec["fresh"]):
        return True, "STATUS_STALE", detail
    return False, None, detail


def divergence_episode(entity, unit_failure, status_failure, previous, now):
    """Give one stable id to a continuous mismatch, and a new id after recovery."""
    if unit_failure == status_failure:
        return None
    if (isinstance(previous, dict) and previous.get("unitFailure") is unit_failure and
            previous.get("statusFailure") is status_failure and
            isinstance(previous.get("observationId"), str)):
        return previous
    started = now.astimezone(timezone.utc).isoformat()
    identity = {"entity": entity, "unitFailure": unit_failure,
                "statusFailure": status_failure, "episodeStartedAt": started}
    return dict(identity, observationId=hashlib.sha256(
        json.dumps(identity, sort_keys=True).encode()).hexdigest())


def audit(runner, rules):
    bad = []
    for spec in SPECS.values():
        rc, unit = _show(runner, spec["service"], ("LoadState", "OnFailure"))
        target = f"relay-alert@{spec['service']}"
        targets = unit.get("OnFailure", "").split()
        if rc != 0 or unit.get("LoadState") != "loaded" or targets != [target]:
            bad.append(f"ONFAILURE_INVALID:{spec['service']}")
        else:
            trc, target_state = _show(runner, target, ("LoadState",))
            if trc != 0 or target_state.get("LoadState") != "loaded":
                bad.append(f"TARGET_MISSING:{target}")
        _trc, timer_state = _show(runner, spec["timer"], ("UnitFileState",))
        if timer_state.get("UnitFileState") == "enabled" and spec["rule"] not in rules.get("rules", {}):
            bad.append(f"RULE_MISSING:{spec['timer']}:{spec['rule']}")
    return {
        "key": "infra/self/q137-alert-wiring",
        "rule": SELF_AUDIT_RULE,
        "active": bool(bad),
        "title": "#137 alert wiring escaped its reviewed target" if bad else "#137 alert wiring is intact",
        "reason": "Q137_ALERT_WIRING_INVALID" if bad else None,
        "detail": {"findings": bad},
        "immediate": True,
    }


def check(ctx):
    from common import iso, state_dir

    records_path = os.path.join(os.path.dirname(__file__), "q137_records.py")
    if not os.path.exists(records_path):
        records_path = os.path.join(os.path.dirname(__file__), "relay-alert-records.py")
    spec = importlib.util.spec_from_file_location("q137_records_runtime", records_path)
    records = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(records)

    rows = [audit(ctx.run, ctx.rules)]
    previous = {row.get("key"): row for row in
                (ctx.previous.get("qrp-runtime", {}).get("findings") or [])}
    for name, spec in SPECS.items():
        service_read = _show(ctx.run, spec["service"],
                             ("LoadState", "ActiveState", "Result", "ExecMainStatus",
                              "InvocationID"))
        timer_read = _show(ctx.run, spec["timer"],
                           ("LoadState", "ActiveState", "UnitFileState"))
        status = _read(spec["status"])
        active, reason, detail = evaluate(name, service_read, timer_read, status, ctx.now)
        service_failed = active is True and reason == "SERVICE_FAILED"
        status_failed = isinstance(status, dict) and status.get("rc") not in (None, 0)
        prior_episode = ((previous.get(f"linux/qrp-runtime/{name}") or {}).get("detail") or {}).get(
            "divergenceEpisode")
        episode = divergence_episode(spec["rule"], service_failed, status_failed,
                                     prior_episode, ctx.now)
        detail["divergenceEpisode"] = episode
        if episode is not None:
            row = {
                "schema": "Q137_DIVERGENCE_V1", "at": iso(ctx.now), "entity": spec["rule"],
                "unitFailure": service_failed, "statusFailure": status_failed,
                "episodeStartedAt": episode["episodeStartedAt"],
                "observationId": episode["observationId"],
            }
            records.append_bounded(
                os.path.join(state_dir(), "self-audit", "q137-divergence.jsonl"), row)
        key = f"linux/qrp-runtime/{name}"
        if active is True and (previous.get(key) or {}).get("active") is True:
            row = {
                "schema": "Q137_WATCHLIST_V1", "observedAt": iso(ctx.now),
                "expiresAt": iso(ctx.now + timedelta(days=30)), "entity": spec["rule"], "reason": reason,
            }
            row["observationId"] = hashlib.sha256(json.dumps({
                "entity": row["entity"], "reason": reason,
                "expiresDate": (ctx.now + timedelta(days=30)).date().isoformat(),
            }, sort_keys=True).encode()).hexdigest()
            records.append_bounded(
                os.path.join(state_dir(), "self-audit", "q137-watchlist.jsonl"), row)
        title = f"{spec['service']} " + ("not applicable (timer disabled)" if active is None else
                (f"failed: {reason}" if active else "healthy"))
        rows.append({"key": key, "rule": spec["rule"], "active": active,
                     "title": title, "reason": reason, "detail": detail})
    return rows
