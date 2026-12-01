#!/usr/bin/env python3
"""push-coverage: notification-delivery coverage, report-only, into the alert ledger.

Row push-coverage-producer (plan-coord ruling on design note 3795658d, 12-01).  Notification-delivery coverage has had no
producer since 10-09 (the one-shot check-push-coverage.sh died on a launchd ssh config error, and nothing read its output).

It compares each sender's OWN receipts with what that sender was expected to send.  Feishu custom-bot webhooks return no
message id, so "delivered" can only mean the sender's own receipt says so.

Streams:
  q137      the canonical alert agent (Mac now; the Linux successor after 12-08).  Inputs: <state>/messages.jsonl (its
            delivery log), <state>/agent-state.json (its incidents), rules.json and MODE.
            - data.push_coverage.q137_failed  a live send whose latest attempt for that key in the lookback is not ok
                                              (Feishu error, ALL_TRANSPORTS_FAILED, SKIPPED_NETWORK_DOWN, ...).  This is the
                                              agent's own failed deliveries, recorded by a local append: it works with Feishu down.
            - data.push_coverage.q137_unsent  an incident the agent should have sent (open, confirmed more than
                                              --grace-minutes ago, live rule, level allowed in quiet hours, not digest-only,
                                              not maintenance-silenced, not swap) with no send yet.
            MODE not "live": nothing is expected, so neither check fires (the receipt says NOT_LIVE).
  v6        V6 notifications (BOOK_NOTIFY, intraday, EOD_RECON alerts; NOTIFICATION_RECEIPT_V1, src/notify/delivery.js).
            - data.push_coverage.v6_failed    an event whose latest receipt in the lookback is FAILED.  The 20:20 exclusion
                                              covers the notifications themselves, not their delivery (ruling item 2).
            NOT_CONFIGURED / DISABLED are configuration facts, kept distinct and never an alert.  SENT / DEDUPED = delivered.
            Not configured on this host (no --v6-* input) = the stream is NOT_CONFIGURED, not OK.
  smartflow US / crypto: a separate deferred row (secret-free HK status projection), not read here.

A source that cannot be read fires data.push_coverage.source_unreadable for that source and its own checks are NOT
reconciled, so an unreadable source never resolves an open alert and is never reported as covered.

Report-only: it never sends a message (the channel it measures may be the one that is down), never changes the agent's
state, and writes only (a) the alert ledger through alert_ledger.reconcile (append-only) and (b) one line per run to
--runs-log (append-only; the real stderr of every read is kept there, which the 10-09 check lost).
Exit code 0 whenever it wrote its result, also when alerts fire; 1 only when the ledger itself cannot be written.
"""
import argparse
import datetime
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
for candidate in (HERE, os.path.join(HERE, "..", "..", "..", "services", "alert-ledger")):
    if os.path.isfile(os.path.join(candidate, "alert_ledger.py")) and candidate not in sys.path:
        sys.path.insert(0, candidate)
import alert_ledger  # noqa: E402  (standard library only)

SCHEMA = "PUSH_COVERAGE_RUN_V2"
CHECK_Q137_FAILED = "data.push_coverage.q137_failed"
CHECK_Q137_UNSENT = "data.push_coverage.q137_unsent"
CHECK_V6_FAILED = "data.push_coverage.v6_failed"
CHECK_UNREADABLE = "data.push_coverage.source_unreadable"
V6_DELIVERED = ("SENT", "DEDUPED")
V6_CONFIG_FACTS = ("NOT_CONFIGURED", "DISABLED")
V6_DOCKER_SCRIPT = ("for f in $(find /app/data/runtime -name notification-receipts.jsonl 2>/dev/null); "
                    "do tail -n 5000 \"$f\"; done")
LEVEL_SEVERITY = {"P0": "critical", "P1": "critical", "P2": "warning", "P3": "info"}


class SourceError(Exception):
    def __init__(self, code, detail=""):
        Exception.__init__(self, code)
        self.code = code
        self.detail = str(detail or "")[-400:]


def parse_time(value):
    if not isinstance(value, str) or not value:
        return None
    text = value.strip().replace("Z", "+00:00")
    try:
        t = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=datetime.timezone.utc)
    return t.astimezone(datetime.timezone.utc)


def iso_z(t):
    return t.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (t.microsecond // 1000)


def clip(text, n):
    text = " ".join(str(text).split())
    return text if len(text) <= n else text[: n - 1] + "~"


def read_jsonl_text(text):
    rows = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def read_file(path, code):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except FileNotFoundError as e:
        raise SourceError(code + "_MISSING", e)
    except OSError as e:
        raise SourceError(code + "_READ_ERROR", e)


def read_json(path, code):
    try:
        doc = json.loads(read_file(path, code))
    except ValueError as e:
        raise SourceError(code + "_INVALID_JSON", e)
    if not isinstance(doc, dict):
        raise SourceError(code + "_NOT_OBJECT")
    return doc


# ---------------- q137 ----------------

def q137_findings(messages, state, rules, mode, now, grace_minutes, lookback_hours, evidence):
    """Returns (failed, unsent, summary).  Pure: all inputs are already-read documents."""
    since = now - datetime.timedelta(hours=lookback_hours)
    summary = {"mode": mode, "liveRows": 0, "failedKeys": 0, "unsent": 0}
    if mode != "live":
        summary["state"] = "NOT_LIVE"
        return [], [], summary
    latest = {}
    for row in messages:
        at = parse_time(row.get("at"))
        if at is None or at < since or at > now + datetime.timedelta(minutes=5):
            continue
        if row.get("mode") != "live" or str(row.get("transport") or "").startswith("dry-run"):
            continue
        summary["liveRows"] += 1
        keys = row.get("keys") or []
        subjects = list(keys) if keys else ["%s:batch" % (row.get("kind") or "?")]
        for subject in subjects:
            prev = latest.get(subject)
            if prev is None or at >= prev[0]:
                latest[subject] = (at, row)
    failed = []
    for subject, (at, row) in sorted(latest.items()):
        if row.get("ok") is True:
            continue
        level = row.get("level") or "P2"
        failed.append({
            "check": CHECK_Q137_FAILED, "subject": clip("q137:" + subject, 256), "class": "data",
            "severity": LEVEL_SEVERITY.get(level, "warning"), "market": "MULTI", "affected": {"kind": "none", "ids": []},
            "title": clip("告警未送达 [%s] %s：%s（%s）" % (level, row.get("kind") or "?", subject,
                                                       row.get("error") or "ok=%s" % row.get("ok")), 200),
            "evidence": clip("%s#at=%s" % (evidence["messages"], iso_z(at)), 1024),
        })
    summary["failedKeys"] = len(failed)
    agent = rules.get("agent") or {}
    allow = set(((agent.get("quietHours") or {}).get("allowLevels")) or [])
    rule_cfg = rules.get("rules") or {}
    unsent = []
    for key, inc in sorted((state.get("incidents") or {}).items()):
        if not isinstance(inc, dict) or inc.get("status") != "open" or inc.get("sentAt"):
            continue
        confirmed = parse_time(inc.get("confirmedAt"))
        if confirmed is None or now - confirmed < datetime.timedelta(minutes=grace_minutes):
            continue
        rule = rule_cfg.get(inc.get("rule")) or {}
        if inc.get("dryRun") or rule.get("dryRun") or rule.get("digestOnly") or inc.get("rule") == "swap":
            continue
        level = inc.get("level")
        if level not in allow:
            continue  # may be held legitimately (quiet hours, P2 dedupe); the digest carries it
        if any(str(n).startswith("维护静默") for n in inc.get("notes") or []):
            continue
        if key in latest and latest[key][1].get("ok") is not True:
            continue  # already reported as q137_failed: one alert per incident
        unsent.append({
            "check": CHECK_Q137_UNSENT, "subject": clip("q137:" + key, 256), "class": "data",
            "severity": LEVEL_SEVERITY.get(level, "warning"), "market": "MULTI", "affected": {"kind": "none", "ids": []},
            "title": clip("告警应发未发 [%s] %s：确认于 %s，至今无发送" % (level, inc.get("title") or key, iso_z(confirmed)), 200),
            "evidence": clip("%s#incidents.%s" % (evidence["state"], key), 1024),
        })
    summary["unsent"] = len(unsent)
    summary["state"] = "ATTENTION" if failed or unsent else "OK"
    return failed, unsent, summary


def read_q137(state_dir, rules_file, mode_file):
    messages_path = os.path.join(state_dir, "messages.jsonl")
    state_path = os.path.join(state_dir, "agent-state.json")
    messages = read_jsonl_text(read_file(messages_path, "Q137_MESSAGES"))
    state = read_json(state_path, "Q137_AGENT_STATE")
    rules = read_json(rules_file, "Q137_RULES")
    mode = read_file(mode_file, "Q137_MODE").strip()
    return messages, state, rules, mode, {"messages": messages_path, "state": state_path}


# ---------------- v6 ----------------

def v6_findings(receipts, now, lookback_hours, evidence):
    since = now - datetime.timedelta(hours=lookback_hours)
    latest = {}
    counts = {}
    for r in receipts:
        if r.get("version") != "NOTIFICATION_RECEIPT_V1":
            continue
        at = parse_time(r.get("deliveredAt"))
        if at is None or at < since or at > now + datetime.timedelta(minutes=5):
            continue
        status = str(r.get("status") or "?")
        counts[status] = counts.get(status, 0) + 1
        subject = "v6:%s:%s" % (r.get("group") or "?", r.get("eventId") or r.get("contentHash") or "?")
        prev = latest.get(subject)
        if prev is None or at >= prev[0]:
            latest[subject] = (at, r)
    failed = []
    for subject, (at, r) in sorted(latest.items()):
        status = str(r.get("status") or "?")
        if status in V6_DELIVERED or status in V6_CONFIG_FACTS:
            continue
        severity = "critical" if r.get("group") == "ALERT" or r.get("severity") == "CRITICAL" else "warning"
        failed.append({
            "check": CHECK_V6_FAILED, "subject": clip(subject, 256), "class": "data", "severity": severity,
            "market": "CN_A", "affected": {"kind": "none", "ids": []},
            "title": clip("V6 通知未送达 %s %s：%s %s" % (r.get("group") or "?", r.get("category") or "?", status,
                                                    r.get("reason") or ""), 200),
            "evidence": clip("%s#%s@%s" % (evidence, r.get("eventId") or "?", iso_z(at)), 1024),
        })
    return failed, {"counts": counts, "events": len(latest), "failed": len(failed),
                    "state": "ATTENTION" if failed else "OK"}


def read_v6_files(paths):
    rows = []
    for p in paths:
        rows.extend(read_jsonl_text(read_file(p, "V6_RECEIPTS")))
    return rows, ",".join(paths)


def read_v6_docker(container, runner=subprocess.run, docker="docker", timeout=30):
    try:
        r = runner([docker, "exec", container, "sh", "-c", V6_DOCKER_SCRIPT], capture_output=True, text=True,
                   timeout=timeout)
    except (OSError, subprocess.SubprocessError) as e:
        raise SourceError("V6_DOCKER_EXEC_FAILED", e)
    if r.returncode != 0:
        raise SourceError("V6_DOCKER_EXEC_FAILED:EXIT_%d" % r.returncode, r.stderr)
    return read_jsonl_text(r.stdout), "docker:%s:/app/data/runtime/**/notification-receipts.jsonl" % container


# ---------------- run ----------------

def unreadable_alert(source, err):
    return {"check": CHECK_UNREADABLE, "subject": source, "class": "data", "severity": "warning", "market": "MULTI",
            "affected": {"kind": "none", "ids": []},
            "title": clip("送达覆盖检查读不到 %s：%s（不判断，不当作已送达）" % (source, err.code), 200),
            "evidence": clip("%s: %s" % (err.code, err.detail or "-"), 1024)}


def run(args, now=None, docker_runner=subprocess.run):
    now = now or datetime.datetime.now(datetime.timezone.utc)
    at = iso_z(now)
    producer = args.producer
    result = {"schema": SCHEMA, "at": at, "producer": producer, "ledgerDir": args.ledger_dir, "streams": {}, "errors": {}}
    unreadable = []
    q137_failed = q137_unsent = None
    try:
        messages, state, rules, mode, evidence = read_q137(args.agent_state, args.rules, args.mode_file)
        q137_failed, q137_unsent, result["streams"]["q137"] = q137_findings(
            messages, state, rules, mode, now, args.grace_minutes, args.lookback_hours, evidence)
    except SourceError as e:
        unreadable.append(unreadable_alert("q137", e))
        result["streams"]["q137"] = {"state": "UNREADABLE", "code": e.code}
        result["errors"]["q137"] = {"code": e.code, "stderr": e.detail}
    v6_failed = None
    if args.v6_receipts or args.v6_docker:
        try:
            if args.v6_docker:
                receipts, evidence = read_v6_docker(args.v6_docker, runner=docker_runner)
            else:
                receipts, evidence = read_v6_files(args.v6_receipts)
            v6_failed, result["streams"]["v6"] = v6_findings(receipts, now, args.lookback_hours, evidence)
        except SourceError as e:
            unreadable.append(unreadable_alert("v6", e))
            result["streams"]["v6"] = {"state": "UNREADABLE", "code": e.code}
            result["errors"]["v6"] = {"code": e.code, "stderr": e.detail}
    else:
        result["streams"]["v6"] = {"state": "NOT_CONFIGURED"}
    result["streams"]["smartflow"] = {"state": "NOT_CONFIGURED", "note": "deferred row: secret-free HK status projection"}
    ledger = {}
    try:
        if q137_failed is not None:
            ledger[CHECK_Q137_FAILED] = alert_ledger.reconcile(args.ledger_dir, producer=producer, check=CHECK_Q137_FAILED,
                                                               firing=q137_failed, at=at)
            ledger[CHECK_Q137_UNSENT] = alert_ledger.reconcile(args.ledger_dir, producer=producer, check=CHECK_Q137_UNSENT,
                                                               firing=q137_unsent, at=at)
        if v6_failed is not None:
            ledger[CHECK_V6_FAILED] = alert_ledger.reconcile(args.ledger_dir, producer=producer, check=CHECK_V6_FAILED,
                                                             firing=v6_failed, at=at)
        ledger[CHECK_UNREADABLE] = alert_ledger.reconcile(args.ledger_dir, producer=producer, check=CHECK_UNREADABLE,
                                                          firing=unreadable, at=at)
        result["ledger"] = ledger
        code = 0
    except (OSError, ValueError) as e:
        result["ledger"] = ledger
        result["errors"]["ledger"] = {"code": "LEDGER_WRITE_FAILED", "stderr": clip(e, 400)}
        code = 1
    states = [s.get("state") for s in result["streams"].values()]
    result["verdict"] = ("LEDGER_WRITE_FAILED" if code else "UNREADABLE" if "UNREADABLE" in states
                         else "ATTENTION" if "ATTENTION" in states else "OK")
    line = json.dumps(result, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    if args.runs_log:
        try:
            os.makedirs(os.path.dirname(os.path.abspath(args.runs_log)), exist_ok=True)
            with open(args.runs_log, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError as e:
            print("push-coverage: runs log not written: %s" % e, file=sys.stderr)
    print("push-coverage %s %s" % (result["verdict"], json.dumps({k: v.get("state") for k, v in result["streams"].items()},
                                                                  sort_keys=True)))
    return code, result


def parser():
    p = argparse.ArgumentParser(description="Notification-delivery coverage into the alert ledger (report-only).")
    p.add_argument("--agent-state", required=True, help="the alert agent's state dir (messages.jsonl, agent-state.json)")
    p.add_argument("--rules", required=True, help="the agent's rules.json")
    p.add_argument("--mode-file", required=True, help="the agent's MODE file")
    p.add_argument("--v6-receipts", action="append", default=[], help="a V6 notification-receipts.jsonl (repeatable)")
    p.add_argument("--v6-docker", default=None, help="read V6 receipts from this container (docker exec, read-only)")
    p.add_argument("--ledger-dir", default=os.environ.get("QRP_ALERT_LEDGER_DIR", alert_ledger.DEFAULT_DIR))
    p.add_argument("--runs-log", default=None, help="append one JSON line per run here")
    p.add_argument("--producer", default="push-coverage")
    p.add_argument("--grace-minutes", type=int, default=30)
    p.add_argument("--lookback-hours", type=int, default=24)
    p.add_argument("--now", default=None, help="fixed UTC instant (tests)")
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if args.v6_receipts and args.v6_docker:
        print("push-coverage: --v6-receipts and --v6-docker are exclusive", file=sys.stderr)
        return 2
    now = parse_time(args.now) if args.now else None
    if args.now and now is None:
        print("push-coverage: bad --now", file=sys.stderr)
        return 2
    code, _ = run(args, now=now)
    return code


if __name__ == "__main__":
    sys.exit(main())
