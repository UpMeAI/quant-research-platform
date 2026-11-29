#!/usr/bin/env python3
"""Frozen Amendment 5 unit/preflight acceptance (fixture-only)."""
import unittest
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
            self.assertIn("q137_guard.py --workload", unit)
            self.assertIn("ConditionPathExists=%E/kayla-alerts/RUNNER_READY", unit)


if __name__ == "__main__":
    unittest.main()
