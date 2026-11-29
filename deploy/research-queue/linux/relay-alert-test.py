#!/usr/bin/env python3
"""Frozen Amendment 5 unit/preflight acceptance (fixture-only)."""
import os
import subprocess
import tempfile
import unittest
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent


class AlertUnits(unittest.TestCase):
    def test_both_jobs_use_one_existing_canonical_trigger(self):
        trigger = HERE / "relay-alert@.service"
        self.assertTrue(trigger.is_file())
        text = trigger.read_text(encoding="utf-8")
        self.assertIn("ConditionPathExists=%E/kayla-alerts/RUNNER_READY", text)
        self.assertIn("q137_dispatch.py", text)
        self.assertNotIn("start --wait kayla-alert-checks.service", text)
        dispatch = (HERE / "relay-alert-dispatch.py").read_text()
        self.assertIn("kayla-q137-alert-checks.service", dispatch)
        self.assertIn("kayla-alert-agent.service", dispatch)
        self.assertIn("kayla-q137-alert-agent-no-egress.service", dispatch)
        self.assertNotIn("Feishu", text)
        for name in ("relay-linux.service", "trl-registrar-linux.service"):
            unit = (HERE / name).read_text(encoding="utf-8")
            self.assertIn("OnFailure=relay-alert@%n", unit)
            self.assertNotIn("research-queue-alert@", unit)
            self.assertIn("relay-alert-guard.py", (HERE / "relay-alert@.service").read_text())
            self.assertIn("q137_guard.py", unit)

    def test_preflight_binds_exact_pair_and_ready_marker(self):
        checker = HERE / "relay-alert-preflight.py"
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            release = root / "release"
            config = root / "config"
            release.mkdir()
            config.mkdir()
            current = root / "current"
            current.symlink_to(release)
            current_config = root / "current-config"
            current_config.symlink_to(config)
            ready = root / "RUNNER_READY"
            env = os.environ | {
                "Q137_ALERT_CURRENT": str(current),
                "Q137_ALERT_CONFIG_CURRENT": str(current_config),
                "Q137_ALERT_EXPECTED_RELEASE": str(release),
                "Q137_ALERT_EXPECTED_CONFIG": str(config),
                "Q137_ALERT_RUNNER_READY": str(ready),
            }
            run = lambda: subprocess.run(
                ["/usr/bin/python3", "-I", str(checker)], env=env,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            self.assertNotEqual(run().returncode, 0)
            ready.write_text("ready\n", encoding="ascii")
            self.assertEqual(run().returncode, 0)
            wrong = root / "wrong"
            wrong.mkdir()
            current.unlink()
            current.symlink_to(wrong)
            self.assertNotEqual(run().returncode, 0)

    def test_static_audit_detects_missing_target_and_enabled_rule(self):
        audit = HERE / "relay-alert-audit.py"
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for name in ("relay-linux.service", "trl-registrar-linux.service"):
                (root / name).write_text((HERE / name).read_text(encoding="utf-8"), encoding="utf-8")
            rules = root / "rules.json"
            rules.write_text(json.dumps({"rules": {}}), encoding="utf-8")
            cmd = ["/usr/bin/python3", "-I", str(audit), "--unit-dir", str(root),
                   "--rules", str(rules), "--enabled", "relay-linux.timer"]
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            (root / "relay-alert@.service").write_text(
                (HERE / "relay-alert@.service").read_text(encoding="utf-8"), encoding="utf-8")
            rules.write_text(json.dumps({"rules": {
                "qrp-relay-runtime": {}, "qrp-trl-registrar-runtime": {},
            }}), encoding="utf-8")
            self.assertEqual(subprocess.run(cmd, capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
