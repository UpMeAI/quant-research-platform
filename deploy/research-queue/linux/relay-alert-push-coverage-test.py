#!/usr/bin/env python3
"""Tests for relay-alert-push-coverage.py (row push-coverage-producer).  Standard library only; synthetic inputs only.

Run: python3 -I -B deploy/research-queue/linux/relay-alert-push-coverage-test.py   (tests/q137_push_coverage.test.js runs it)
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "services", "alert-ledger"))
import alert_ledger  # noqa: E402


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pc = load("push_coverage", "relay-alert-push-coverage.py")
NOW = "2026-12-02T03:00:00.000Z"
RULES = {"agent": {"quietHours": {"allowLevels": ["P1"]}},
         "rules": {"live-rule": {"level": "P1"}, "dry-rule": {"level": "P1", "dryRun": True},
                   "digest-rule": {"level": "P1", "digestOnly": True}, "p2-rule": {"level": "P2"}}}


def msg(at, key, ok, mode="live", transport="direct", error=None, kind="ALERT", level="P1"):
    return {"at": at, "mode": mode, "kind": kind, "level": level, "keys": [key] if key else [], "ok": ok,
            "transport": transport, "error": error, "text": "x"}


def inc(key, rule="live-rule", level="P1", confirmed="2026-12-02T02:00:00Z", sent=None, **extra):
    d = {"key": key, "rule": rule, "level": level, "status": "open", "confirmedAt": confirmed, "sentAt": sent,
         "title": key, "notes": []}
    d.update(extra)
    return d


def receipt(at, event_id, status, group="MAIN", severity="WARN"):
    return {"version": "NOTIFICATION_RECEIPT_V1", "eventId": event_id, "group": group, "channel": "FEISHU",
            "category": "BOOK", "severity": severity, "deliveredAt": at, "status": status, "reason": status}


class World:
    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="push-coverage-test-")
        self.state = os.path.join(self.root, "state")
        os.makedirs(self.state)
        self.ledger = os.path.join(self.root, "ledger")
        self.rules = os.path.join(self.root, "rules.json")
        self.mode = os.path.join(self.root, "MODE")
        self.v6 = os.path.join(self.root, "notification-receipts.jsonl")
        self.runs = os.path.join(self.root, "push-coverage-runs.jsonl")
        self.write(self.rules, json.dumps(RULES))
        self.write(self.mode, "live\n")
        self.set_messages([])
        self.set_incidents({})

    def write(self, path, text):
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def set_messages(self, rows):
        self.write(os.path.join(self.state, "messages.jsonl"), "".join(json.dumps(r) + "\n" for r in rows))

    def set_incidents(self, incidents):
        self.write(os.path.join(self.state, "agent-state.json"), json.dumps({"incidents": incidents}))

    def set_v6(self, rows):
        self.write(self.v6, "".join(json.dumps(r) + "\n" for r in rows))

    def argv(self, *extra):
        return ["--agent-state", self.state, "--rules", self.rules, "--mode-file", self.mode, "--ledger-dir", self.ledger,
                "--runs-log", self.runs, "--now", NOW] + list(extra)

    def run(self, *extra, docker_runner=None):
        args = pc.parser().parse_args(self.argv(*extra))
        kwargs = {"docker_runner": docker_runner} if docker_runner else {}
        return pc.run(args, now=pc.parse_time(NOW), **kwargs)

    def view(self):
        return alert_ledger.read_ledger(self.ledger, now=NOW)

    def open_by_check(self):
        out = {}
        for rec in self.view()["open"] or []:
            out.setdefault(rec["check"], []).append(rec)
        return out


class Q137(unittest.TestCase):
    def test_own_failed_delivery_is_a_ledger_alert_with_feishu_down(self):
        w = World()
        w.set_messages([msg("2026-12-02T02:50:00Z", "mac/v6/x", False, error="ALL_TRANSPORTS_FAILED")])
        code, result = w.run()
        self.assertEqual(code, 0)
        self.assertEqual(result["verdict"], "ATTENTION")
        recs = w.open_by_check()[pc.CHECK_Q137_FAILED]
        self.assertEqual([r["subject"] for r in recs], ["q137:mac/v6/x"])
        self.assertEqual(recs[0]["severity"], "critical")
        self.assertEqual(recs[0]["class"], "data")
        self.assertIn("ALL_TRANSPORTS_FAILED", recs[0]["title"])

    def test_later_success_for_the_key_resolves(self):
        w = World()
        w.set_messages([msg("2026-12-02T02:00:00Z", "k1", False, error="SKIPPED_NETWORK_DOWN")])
        w.run()
        self.assertIn(pc.CHECK_Q137_FAILED, w.open_by_check())
        w.set_messages([msg("2026-12-02T02:00:00Z", "k1", False, error="SKIPPED_NETWORK_DOWN"),
                        msg("2026-12-02T02:30:00Z", "k1", True, kind="RESEND")])
        w.run()
        self.assertNotIn(pc.CHECK_Q137_FAILED, w.open_by_check())
        self.assertEqual([h["subject"] for h in w.view()["history"]], ["q137:k1"])

    def test_dry_run_rows_and_non_live_mode_are_not_expected_sends(self):
        w = World()
        w.set_messages([msg("2026-12-02T02:50:00Z", "k1", False, mode="dry-run", transport="dry-run")])
        w.set_incidents({"k2": inc("k2")})
        w.write(w.mode, "dry-run\n")
        code, result = w.run()
        self.assertEqual(result["streams"]["q137"]["state"], "NOT_LIVE")
        self.assertEqual(w.open_by_check(), {})
        w.write(w.mode, "live\n")
        w.set_incidents({})
        w.run()
        self.assertEqual(w.open_by_check(), {}, "a dry-run row in live mode is not a delivery")

    def test_expected_send_without_receipt_is_unsent(self):
        w = World()
        w.set_incidents({
            "late": inc("late"),
            "fresh": inc("fresh", confirmed="2026-12-02T02:45:00Z"),
            "sent": inc("sent", sent="2026-12-02T02:01:00Z"),
            "dry": inc("dry", rule="dry-rule"),
            "dryinc": inc("dryinc", dryRun=True),
            "digest": inc("digest", rule="digest-rule"),
            "p2": inc("p2", rule="p2-rule", level="P2"),
            "maint": inc("maint", notes=["维护静默（x.json）"]),
            "unconfirmed": inc("unconfirmed", confirmed=None),
        })
        w.run()
        self.assertEqual([r["subject"] for r in w.open_by_check()[pc.CHECK_Q137_UNSENT]], ["q137:late"])

    def test_failed_send_is_reported_once_not_also_as_unsent(self):
        w = World()
        w.set_messages([msg("2026-12-02T02:10:00Z", "late", False, error="feishu code=19001")])
        w.set_incidents({"late": inc("late")})
        w.run()
        opened = w.open_by_check()
        self.assertIn(pc.CHECK_Q137_FAILED, opened)
        self.assertNotIn(pc.CHECK_Q137_UNSENT, opened)


class V6(unittest.TestCase):
    def test_failed_receipt_fires_and_config_facts_do_not(self):
        w = World()
        w.set_v6([receipt("2026-12-02T02:00:00.000Z", "e1", "FAILED", group="ALERT"),
                  receipt("2026-12-02T02:00:00.000Z", "e2", "NOT_CONFIGURED"),
                  receipt("2026-12-02T02:00:00.000Z", "e3", "DISABLED"),
                  receipt("2026-12-02T02:00:00.000Z", "e4", "SENT"),
                  receipt("2026-12-02T02:00:00.000Z", "e5", "DEDUPED")])
        code, result = w.run("--v6-receipts", w.v6)
        recs = w.open_by_check()[pc.CHECK_V6_FAILED]
        self.assertEqual([r["subject"] for r in recs], ["v6:ALERT:e1"])
        self.assertEqual(recs[0]["severity"], "critical")
        self.assertEqual(recs[0]["market"], "CN_A")
        self.assertEqual(result["streams"]["v6"]["counts"]["NOT_CONFIGURED"], 1)

    def test_retry_sent_resolves(self):
        w = World()
        w.set_v6([receipt("2026-12-02T02:00:00.000Z", "e1", "FAILED")])
        w.run("--v6-receipts", w.v6)
        w.set_v6([receipt("2026-12-02T02:00:00.000Z", "e1", "FAILED"), receipt("2026-12-02T02:05:00.000Z", "e1", "SENT")])
        w.run("--v6-receipts", w.v6)
        self.assertNotIn(pc.CHECK_V6_FAILED, w.open_by_check())

    def test_not_configured_stream_is_said_not_ok(self):
        w = World()
        code, result = w.run()
        self.assertEqual(result["streams"]["v6"]["state"], "NOT_CONFIGURED")
        self.assertEqual(result["streams"]["smartflow"]["state"], "NOT_CONFIGURED")

    def test_docker_read_failure_is_unreadable_with_its_stderr_kept(self):
        class R:
            returncode = 255
            stdout = ""
            stderr = "/Users/x/.ssh/config line 4: Can't open user config file: Operation not permitted"
        w = World()
        code, result = w.run("--v6-docker", "ashare-v6-scheduler-1", docker_runner=lambda *a, **k: R())
        self.assertEqual(code, 0)
        self.assertEqual(result["verdict"], "UNREADABLE")
        self.assertEqual([r["subject"] for r in w.open_by_check()[pc.CHECK_UNREADABLE]], ["v6"])
        with open(w.runs, encoding="utf-8") as f:
            line = json.loads(f.read().splitlines()[-1])
        self.assertIn("Operation not permitted", line["errors"]["v6"]["stderr"])

    def test_docker_read_parses_receipts(self):
        class R:
            returncode = 0
            stdout = json.dumps(receipt("2026-12-02T02:00:00.000Z", "e9", "FAILED")) + "\n"
            stderr = ""
        seen = []
        w = World()
        w.run("--v6-docker", "c1", docker_runner=lambda argv, **k: seen.append(argv) or R())
        self.assertEqual(seen[0][:3], ["docker", "exec", "c1"])
        self.assertEqual([r["subject"] for r in w.open_by_check()[pc.CHECK_V6_FAILED]], ["v6:MAIN:e9"])


class Unreadable(unittest.TestCase):
    def test_unreadable_source_never_resolves_and_is_never_ok(self):
        w = World()
        w.set_messages([msg("2026-12-02T02:50:00Z", "k1", False, error="x")])
        w.run()
        self.assertIn(pc.CHECK_Q137_FAILED, w.open_by_check())
        os.rename(os.path.join(w.state, "messages.jsonl"), os.path.join(w.state, "messages.jsonl.aside-test"))
        code, result = w.run()
        self.assertEqual(result["verdict"], "UNREADABLE")
        self.assertEqual(result["streams"]["q137"]["code"], "Q137_MESSAGES_MISSING")
        opened = w.open_by_check()
        self.assertIn(pc.CHECK_Q137_FAILED, opened, "unknown is not resolved")
        self.assertEqual([r["subject"] for r in opened[pc.CHECK_UNREADABLE]], ["q137"])

    def test_ledger_unwritable_exits_1(self):
        w = World()
        blocker = os.path.join(w.root, "not-a-dir")
        w.write(blocker, "x")
        args = pc.parser().parse_args(w.argv()[:-4] + ["--ledger-dir", blocker, "--now", NOW])
        code, result = pc.run(args, now=pc.parse_time(NOW))
        self.assertEqual(code, 1)
        self.assertEqual(result["verdict"], "LEDGER_WRITE_FAILED")

    def test_heartbeat_is_stamped_every_run(self):
        w = World()
        w.run()
        self.assertEqual(w.view()["status"], "FRESH")
        self.assertEqual(w.view()["open"], [])


class Cli(unittest.TestCase):
    def test_cli_runs_isolated_and_writes_the_ledger(self):
        w = World()
        w.set_messages([msg("2026-12-02T02:50:00Z", "k1", False, error="x")])
        r = subprocess.run([sys.executable, "-I", "-B", os.path.join(HERE, "relay-alert-push-coverage.py")] + w.argv(),
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(r.stdout.startswith("push-coverage ATTENTION"))
        self.assertIn(pc.CHECK_Q137_FAILED, w.open_by_check())


class Successor(unittest.TestCase):
    def test_successor_ships_the_producer_ledger_library_and_units(self):
        succ = load("relay_alert_successor", "relay-alert-successor.py")
        pairs = dict((src, dst) for src, dst in succ.PUSH_COVERAGE_FILES)
        self.assertEqual(pairs["relay-alert-push-coverage.py"], "alerts/q137_push_coverage.py")
        self.assertEqual(pairs["kayla-q137-push-coverage.service"], "systemd/kayla-q137-push-coverage.service")
        self.assertEqual(pairs["kayla-q137-push-coverage.timer"], "systemd/kayla-q137-push-coverage.timer")
        for src, _ in succ.PUSH_COVERAGE_FILES:
            self.assertTrue(os.path.isfile(os.path.join(HERE, src)), src)
        self.assertTrue(os.path.isfile(succ.ALERT_LEDGER_LIB))
        unit = open(os.path.join(HERE, "kayla-q137-push-coverage.service"), encoding="utf-8").read()
        self.assertIn("q137_push_coverage.py", unit)
        self.assertIn("QRP_ALERT_LEDGER_DIR=/srv/qrp-var/alerts", unit)
        self.assertNotIn("feishu", unit.lower())


if __name__ == "__main__":
    unittest.main(verbosity=1)
