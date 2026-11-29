#!/usr/bin/env python3
"""Regression tests for the Amendment 5 independent-review remediation."""
import importlib.util
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path


HERE = Path(__file__).resolve().parent
PRODUCT = HERE / "relay-alert-projection.py"


def load_product():
    if not PRODUCT.is_file():
        raise AssertionError("relay-alert-projection.py is missing")
    spec = importlib.util.spec_from_file_location("relay_alert_projection", PRODUCT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


NOW = datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc)


def service():
    return 0, {"LoadState": "loaded", "ActiveState": "inactive",
               "Result": "success", "ExecMainStatus": "0"}


def timer():
    return 0, {"LoadState": "loaded", "ActiveState": "active",
               "UnitFileState": "enabled"}


class ClosedStatusSchema(unittest.TestCase):
    def test_missing_unknown_malformed_and_future_fields_fail_closed(self):
        q = load_product()
        for name, spec in q.SPECS.items():
            good = {"schema": spec["schema"], "lastOkAt": NOW.isoformat(),
                    "rc": 0, "counts": {}, "error": None}
            self.assertEqual(q.evaluate(name, service(), timer(), good, NOW)[:2], (False, None))
            for key in tuple(good):
                bad = dict(good); bad.pop(key)
                self.assertTrue(q.evaluate(name, service(), timer(), bad, NOW)[0], key)
            for key, value in (("counts", []), ("error", "unexpected"), ("rc", True)):
                bad = dict(good, **{key: value})
                self.assertTrue(q.evaluate(name, service(), timer(), bad, NOW)[0], key)
            self.assertTrue(q.evaluate(name, service(), timer(), dict(good, future="field"), NOW)[0])
            future = dict(good, lastOkAt=(NOW + timedelta(seconds=1)).isoformat())
            self.assertTrue(q.evaluate(name, service(), timer(), future, NOW)[0])


class PersistentSelfAudit(unittest.TestCase):
    def test_missing_target_or_rule_is_canonical_infra_self_finding(self):
        q = load_product()
        rules = {"rules": {spec["rule"]: {} for spec in q.SPECS.values()}}
        rules["rules"]["qrp-alert-self-audit"] = {}

        def runner(args, _stdin, _timeout):
            unit = args[3]
            if unit.endswith(".timer"):
                return 0, "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n", ""
            if unit in (spec["service"] for spec in q.SPECS.values()):
                return 0, ("LoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n"
                           f"OnFailure=relay-alert@{unit}\n"), ""
            return 0, "LoadState=loaded\n", ""

        healthy = q.audit(runner, rules)
        self.assertEqual(healthy["key"], "infra/self/q137-alert-wiring")
        self.assertEqual(healthy["rule"], "qrp-alert-self-audit")
        self.assertIs(healthy["active"], False)
        rules["rules"].pop("qrp-relay-runtime")
        missing_one = q.audit(runner, rules)
        self.assertIs(missing_one["active"], True)
        self.assertEqual(missing_one["rule"], "qrp-alert-self-audit")
        rules["rules"].pop("qrp-trl-registrar-runtime")
        missing_both = q.audit(runner, rules)
        self.assertIs(missing_both["active"], True)
        self.assertEqual(missing_both["rule"], "qrp-alert-self-audit")

        def missing_target(args, stdin, timeout):
            rc, out, err = runner(args, stdin, timeout)
            if args[3].startswith("relay-alert@"):
                out = "LoadState=not-found\n"
            return rc, out, err
        target_rules = {spec["rule"]: {} for spec in q.SPECS.values()}
        target_rules["qrp-alert-self-audit"] = {}
        self.assertIs(q.audit(missing_target, {"rules": target_rules})["active"], True)


if __name__ == "__main__":
    unittest.main()
