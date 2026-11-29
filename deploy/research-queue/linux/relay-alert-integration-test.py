#!/usr/bin/env python3
"""Versioned Amendment 5 producer-to-agent and state-transfer acceptance."""
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path


CANDIDATE = Path(os.environ["Q137_CANDIDATE"])
BASE_RULES = Path(os.environ["Q137_BASE_RULES"])
RUNTIME_TOOLS = CANDIDATE / "tools" / "q137_runtime_tools.py"
sys.path.insert(0, str(CANDIDATE / "alerts"))
import agent  # noqa: E402
import q137_runtime as q  # noqa: E402
from common import parse_time  # noqa: E402

_spec = importlib.util.spec_from_file_location("q137_runtime_tools", RUNTIME_TOOLS)
runtime_tools = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(runtime_tools)
NOW = parse_time("2026-11-29T12:00:00Z")
SECRET_SENTINELS = (
    "Q137-WEBHOOK-SENTINEL-2c2d8f8e",
    "Q137-SIGN-SENTINEL-9c340a71",
)


def runner(args, _stdin, _timeout):
    unit = args[3]
    if unit.startswith("relay-alert@"):
        return 0, "LoadState=loaded\n", ""
    if unit.endswith(".timer"):
        return 0, "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n", ""
    return 0, ("LoadState=loaded\nActiveState=inactive\nResult=success\n"
               f"ExecMainStatus=0\nOnFailure=relay-alert@{unit}\n"), ""


def finding():
    return {
        "key": "linux/qrp-runtime/relay", "rule": "qrp-relay-runtime",
        "active": True, "title": "relay failed", "reason": "SERVICE_FAILED",
        "detail": {"rc": 1},
    }


def mac_state():
    incident = {
        "key": "linux/qrp-runtime/relay", "rule": "qrp-relay-runtime", "level": "P1",
        "source": "qrp-runtime", "firstSeenAt": "2026-11-29T10:00:00+00:00",
        "firstObsAt": "2026-11-29T10:00:00+00:00", "lastObsAt": "2026-11-29T11:59:00+00:00",
        "streak": 2, "confirmedAt": "2026-11-29T10:00:00+00:00",
        "sentAt": "2026-11-29T10:00:01+00:00", "lastSentAt": "2026-11-29T11:59:00+00:00",
        "resendCount": 0, "status": "open", "absentRuns": 0, "notes": [],
        "title": "relay failed", "reason": "SERVICE_FAILED",
    }
    return {
        "schema": "ALERT_AGENT_STATE_V1", "incidents": {incident["key"]: incident},
        "held": {}, "history": [], "lastAlertAt": {incident["key"]: incident["sentAt"]},
        "knownFailures": {}, "runs": 18,
        "sourceAt": {"qrp-runtime": incident["lastObsAt"]},
    }


class Amendment5Integration(unittest.TestCase):
    def rules(self):
        return json.loads((CANDIDATE / "config" / "rules.json").read_text(encoding="utf-8"))

    def test_missing_either_runtime_rule_persists_self_audit_and_sends_once(self):
        for missing in ("qrp-relay-runtime", "qrp-trl-registrar-runtime"):
            rules = self.rules()
            rules["rules"].pop(missing)
            audit = q.audit(runner, rules)
            self.assertTrue(audit["active"])
            self.assertEqual(audit["rule"], "qrp-alert-self-audit")
            engine = agent.Engine(rules, None, NOW, {"active": [], "invalid": []}, "live")
            engine.observe([agent.Source("qrp-runtime", "QRP", at=NOW, findings=[audit])])
            messages = engine.decide()
            self.assertEqual(len(messages), 1)
            state = engine.finish()
            self.assertIn("infra/self/q137-alert-wiring", state["incidents"])

    def test_actual_base_has_neither_rule_and_no_egress_is_secret_free(self):
        base = json.loads(BASE_RULES.read_text(encoding="utf-8"))
        self.assertTrue({"qrp-relay-runtime", "qrp-trl-registrar-runtime"}.isdisjoint(base["rules"]))
        rules = self.rules()
        previous = {name: os.environ.get(name) for name in
                    ("FEISHU_ALERT_WEBHOOK_URL", "FEISHU_ALERT_SIGN_SECRET")}
        os.environ["FEISHU_ALERT_WEBHOOK_URL"] = SECRET_SENTINELS[0]
        os.environ["FEISHU_ALERT_SIGN_SECRET"] = SECRET_SENTINELS[1]
        stdout, stderr = io.StringIO(), io.StringIO()
        transport_input = []
        class Fake:
            mode = "live"
            def send(self, text):
                transport_input.append(text)
                return {"ok": True, "transport": "fake-no-egress"}
        try:
            engine = agent.Engine(rules, None, NOW, {"active": [], "invalid": []}, "live")
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                engine.observe([agent.Source("qrp-runtime", "QRP", at=NOW, findings=[finding()])])
                messages = engine.decide()
                with tempfile.TemporaryDirectory() as td:
                    results = agent.deliver(messages, Fake(), NOW, td)
                    sinks = [stdout.getvalue(), stderr.getvalue(), json.dumps(finding()),
                             json.dumps(engine.finish()),
                             (Path(td) / "messages.jsonl").read_text(encoding="utf-8"),
                             json.dumps(transport_input)]
        finally:
            for name, value in previous.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value
        self.assertEqual(len(messages), 1)
        self.assertEqual(len(results), 1)
        # Amendment 6 starts all three rules dry-run.  The agent invocation and
        # message attempt are recorded, but even the fake transport is not
        # called in NO_EGRESS.
        self.assertEqual(len(transport_input), 0)
        for sink in sinks:
            for secret in SECRET_SENTINELS:
                self.assertNotIn(secret, sink)

    def test_mac_state_reconcile_destination_readback_agent_replay_zero_duplicate(self):
        rules = self.rules()
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "mac-agent-state.json"
            destination = root / "linux"
            snapshot = {"schema": "Q137_FINAL_STATE_SNAPSHOT_V1",
                        "capturedAt": datetime.now(timezone.utc).isoformat(),
                        "macSenderAbsent": True,
                        "capturedAfterBootout": True, "macBootoutReadbackSha256": "a" * 64,
                        "transportReceiptSha256": "b" * 64, "agentState": mac_state()}
            source.write_text(json.dumps(snapshot, sort_keys=True) + "\n", encoding="utf-8")
            source.chmod(0o600)
            self.assertEqual(runtime_tools.final_reconcile(source, destination), "CREATED")
            imported = json.loads((destination / "agent-state.json").read_text(encoding="utf-8"))
            replay = agent.Engine(rules, imported, NOW + timedelta(minutes=1),
                                  {"active": [], "invalid": []}, "live")
            replay.observe([agent.Source("qrp-runtime", "QRP", at=NOW + timedelta(minutes=1),
                                         findings=[finding()])])
            self.assertEqual(replay.decide(), [])


if __name__ == "__main__":
    unittest.main()
