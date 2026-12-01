#!/usr/bin/env python3
"""Tests for the #73 N13 alert reader (relay-alert-n13.py -> alerts/q73_n13.py); standard library only.

Run: python3 -I deploy/research-queue/linux/relay-alert-n13-test.py
"""
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

HERE = pathlib.Path(__file__).resolve().parent
CST = timezone(timedelta(hours=8))


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


n13 = load("q73_n13_under_test", "relay-alert-n13.py")

MON_INSTANTS = ["2026-12-07 05:40", "2026-12-07 08:05", "2026-12-07 09:35", "2026-12-07 10:05", "2026-12-07 11:40",
                "2026-12-07 15:12", "2026-12-07 15:40", "2026-12-07 19:00", "2026-12-07 21:10", "2026-12-07 22:40",
                "2026-12-08 00:10", "2026-12-08 01:00", "2026-12-08 02:05", "2026-12-08 02:30"]
SAT_INSTANTS = [i.replace("2026-12-07", "2026-12-05").replace("2026-12-08", "2026-12-06") for i in MON_INSTANTS]


def at(text):
    return datetime.strptime(text, "%Y-%m-%d %H:%M").replace(tzinfo=CST).astimezone(timezone.utc)


def status_doc(outcome="PASS", alert=False, run_at="2026-12-07T08:05:01+08:00", **extra):
    doc = {"schema": "Q73_N13_STATUS_V1", "seq": 2, "runAt": run_at, "outcome": outcome, "overall": outcome,
           "action": "none", "reason": "", "alert": alert, "resultFile": "000002.json", "resultSha256": "0" * 64,
           "bundleSha256": "1" * 64, "deadline": "2026-12-08T03:00:00+08:00", "items": {}, "failedItems": [],
           "errorItems": [], "pendingItems": [], "info": ""}
    doc.update(extra)
    return doc


class Runner:
    def __init__(self, result="success", rc=0, load_state="loaded", raises=None):
        self.result, self.rc, self.load_state, self.raises = result, rc, load_state, raises
        self.calls = []

    def __call__(self, args, input_text=None, timeout=60):
        self.calls.append(list(args))
        if self.raises:
            raise self.raises
        out = f"LoadState={self.load_state}\nResult={self.result}\nExecMainStatus=0\nActiveEnterTimestamp=\n"
        return self.rc, out if self.rc == 0 else "", "" if self.rc == 0 else "Failed to connect to bus"


class Ctx:
    def __init__(self, rules, now, runner):
        self.rules, self.cfg, self.now, self.run = rules, rules["checks"], now, runner
        self.previous = {}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.tmp.name)
        self.mon_status = root / "control" / "n13" / "STATUS.json"
        self.sat_status = root / "control" / "n13-sat" / "STATUS.json"
        self.rules = {
            "sources": {"linux-q73-n13": {"adapter": "check", "staleMinutes": 20, "dryRun": True},
                        "linux-q73-n13-sat": {"adapter": "check", "staleMinutes": 20, "dryRun": True}},
            "rules": {},
            "checks": {"q73N13": {"judges": {
                "linux-q73-n13": {"statusPath": str(self.mon_status), "service": "q73-n13-judge.service",
                                  "instantsCst": MON_INSTANTS, "activeFromCst": "2026-12-07 05:40",
                                  "activeToCst": "2026-12-08 03:00"},
                "linux-q73-n13-sat": {"statusPath": str(self.sat_status), "service": "q73-n13-sat-judge.service",
                                      "instantsCst": SAT_INSTANTS, "activeFromCst": "2026-12-05 05:40",
                                      "activeToCst": "2026-12-06 03:00"},
            }}},
        }

    def tearDown(self):
        for path in (self.mon_status, self.sat_status):
            if path.exists():
                os.chmod(path, 0o600)
        self.tmp.cleanup()

    def write(self, path, doc):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(doc if isinstance(doc, str) else json.dumps(doc))

    def run_mon(self, now, runner=None):
        return {f["key"]: f for f in n13.check_mon(Ctx(self.rules, at(now), runner or Runner()))}

    def run_sat(self, now, runner=None):
        return {f["key"]: f for f in n13.check_sat(Ctx(self.rules, at(now), runner or Runner()))}

    def active(self, findings):
        return sorted(k for k, f in findings.items() if f["active"] is True)


class AlertTrigger(Base):
    def test_sticky_fail_record_alerts_on_the_alert_rule(self):
        self.write(self.mon_status, status_doc(
            "FAIL", True, failedItems=["H4"], reason="H4:FAIL",
            items={"H4": "FAIL"}, run_at="2026-12-07T09:35:02+08:00"))
        f = self.run_mon("2026-12-07 09:40")
        self.assertEqual(self.active(f), ["linux/q73-n13/alert"])
        self.assertEqual(f["linux/q73-n13/alert"]["rule"], "linux-q73-n13-alert")
        self.assertEqual(f["linux/q73-n13/alert"]["reason"], "FAIL")

    def test_every_alert_outcome_alerts_even_if_alert_flag_false(self):
        for outcome in ("FAIL", "ERROR", "CHAIN_BROKEN", "ENABLE_PARTIAL", "ENABLE_DRIFT"):
            self.write(self.mon_status, status_doc(outcome, False))
            self.assertIn("linux/q73-n13/alert", self.active(self.run_mon("2026-12-07 08:10")), outcome)

    def test_alert_flag_true_with_pending_outcome_alerts(self):
        self.write(self.mon_status, status_doc("PENDING", True))
        self.assertEqual(self.active(self.run_mon("2026-12-07 08:10")), ["linux/q73-n13/alert"])

    def test_dry_trigger_minimal_doc_before_window_gives_exactly_one_sat_alert(self):
        self.write(self.sat_status, {"outcome": "FAIL", "alert": True})
        f = self.run_sat("2026-12-05 03:00")
        self.assertEqual(self.active(f), ["linux/q73-n13-sat/alert"])
        self.assertEqual(f["linux/q73-n13-sat/alert"]["rule"], "linux-q73-n13-sat-alert")


class Green(Base):
    def test_pass_is_silent(self):
        self.write(self.mon_status, status_doc("PASS", False, run_at="2026-12-07T08:05:01+08:00"))
        f = self.run_mon("2026-12-07 08:30")
        self.assertEqual(self.active(f), [])
        for key in ("alert", "unit", "stale", "read-error"):
            self.assertIs(f[f"linux/q73-n13/{key}"]["active"], False, key)

    def test_sat_pending_outcome_is_normal_and_silent(self):
        self.write(self.sat_status, status_doc("PENDING", False, run_at="2026-12-05T08:05:00+08:00"))
        f = self.run_sat("2026-12-05 08:30")
        self.assertEqual(self.active(f), [])
        self.assertIs(f["linux/q73-n13-sat/alert"]["active"], False)


class MissingAndStale(Base):
    def test_missing_record_after_first_expected_run_alerts(self):
        f = self.run_mon("2026-12-07 06:00")
        self.assertEqual(self.active(f), ["linux/q73-n13/stale"])
        self.assertEqual(f["linux/q73-n13/stale"]["rule"], "linux-q73-n13-stale")
        self.assertEqual(f["linux/q73-n13/stale"]["reason"], "STATUS_MISSING")

    def test_missing_record_within_grace_of_first_run_is_pending(self):
        f = self.run_mon("2026-12-07 05:50")
        self.assertEqual(self.active(f), [])
        self.assertIsNone(f["linux/q73-n13/stale"]["active"])

    def test_record_not_updated_for_the_latest_due_instant_is_stale(self):
        self.write(self.mon_status, status_doc("PASS", False, run_at="2026-12-07T05:40:03+08:00"))
        self.assertEqual(self.active(self.run_mon("2026-12-07 08:25")), ["linux/q73-n13/stale"])

    def test_record_inside_grace_of_next_instant_is_fresh(self):
        self.write(self.mon_status, status_doc("PASS", False, run_at="2026-12-07T05:40:03+08:00"))
        f = self.run_mon("2026-12-07 08:15")
        self.assertIs(f["linux/q73-n13/stale"]["active"], False)

    def test_unreadable_run_at_in_window_is_stale_not_green(self):
        self.write(self.mon_status, status_doc("PASS", False, run_at="yesterday"))
        self.assertIn("linux/q73-n13/stale", self.active(self.run_mon("2026-12-07 08:30")))

    def test_after_window_staleness_is_not_judged(self):
        f = self.run_mon("2026-12-08 09:00")
        self.assertIsNone(f["linux/q73-n13/stale"]["active"])


class Pending(Base):
    def test_before_first_expected_run_nothing_alerts(self):
        f = self.run_sat("2026-12-04 23:00")
        self.assertEqual(self.active(f), [])
        self.assertIsNone(f["linux/q73-n13-sat/stale"]["active"])
        self.assertIsNone(f["linux/q73-n13-sat/alert"]["active"])
        self.assertIs(f["linux/q73-n13-sat/read-error"]["active"], False)

    def test_unit_not_loaded_is_not_judged(self):
        f = self.run_sat("2026-12-04 23:00", Runner(load_state="not-found"))
        self.assertIsNone(f["linux/q73-n13-sat/unit"]["active"])


class Unit(Base):
    def test_unit_result_not_success_alerts(self):
        self.write(self.mon_status, status_doc("PASS", False))
        f = self.run_mon("2026-12-07 08:10", Runner(result="exit-code"))
        self.assertEqual(self.active(f), ["linux/q73-n13/unit"])
        self.assertEqual(f["linux/q73-n13/unit"]["rule"], "linux-q73-n13-unit")

    def test_unit_read_is_systemctl_user_show_of_the_configured_service(self):
        runner = Runner()
        self.run_sat("2026-12-05 08:10", runner)
        self.assertEqual(runner.calls[0][:4], ["/usr/bin/systemctl", "--user", "show", "q73-n13-sat-judge.service"])
        self.assertIn("Result", runner.calls[0])


class ReadErrors(Base):
    def assert_read_error(self, findings, prefix="linux/q73-n13"):
        self.assertIs(findings[f"{prefix}/read-error"]["active"], True)
        self.assertEqual(findings[f"{prefix}/read-error"]["rule"], prefix.replace("/", "-", 1) + "-alert")
        self.assertIsNot(findings[f"{prefix}/alert"]["active"], False, "a refused read is never green")

    def test_permission_refused_is_error(self):
        if os.geteuid() == 0:
            self.skipTest("root ignores file modes")
        self.write(self.mon_status, status_doc("PASS", False))
        os.chmod(self.mon_status, 0)
        self.assert_read_error(self.run_mon("2026-12-07 08:10"))

    def test_unreadable_directory_is_error_not_missing(self):
        if os.geteuid() == 0:
            self.skipTest("root ignores file modes")
        self.write(self.mon_status, status_doc("PASS", False))
        os.chmod(self.mon_status.parent, 0)
        try:
            f = self.run_mon("2026-12-07 08:10")
        finally:
            os.chmod(self.mon_status.parent, 0o700)
        self.assert_read_error(f)

    def test_unparseable_json_is_error(self):
        self.write(self.mon_status, '{"schema": "Q73_N13_STATUS_V1", "outcome": "PA')
        self.assert_read_error(self.run_mon("2026-12-07 08:10"))

    def test_wrong_shape_is_error(self):
        for bad in ([1, 2], {"schema": "OTHER_V1", "outcome": "PASS", "alert": False},
                    {"outcome": 3, "alert": False}, {"outcome": "PASS", "alert": "no"}, {"seq": 1}):
            self.write(self.mon_status, json.dumps(bad))
            self.assert_read_error(self.run_mon("2026-12-07 08:10"))

    def test_directory_in_place_of_status_is_error(self):
        self.mon_status.mkdir(parents=True)
        self.assert_read_error(self.run_mon("2026-12-07 08:10"))

    def test_systemctl_failure_is_error(self):
        self.write(self.sat_status, status_doc("PASS", False, run_at="2026-12-05T08:05:00+08:00"))
        f = self.run_sat("2026-12-05 08:10", Runner(rc=1))
        self.assertIs(f["linux/q73-n13-sat/read-error"]["active"], True)
        self.assertIsNone(f["linux/q73-n13-sat/unit"]["active"])

    def test_systemctl_exception_is_error(self):
        f = self.run_sat("2026-12-05 08:10", Runner(raises=OSError("no systemctl")))
        self.assertIs(f["linux/q73-n13-sat/read-error"]["active"], True)


class SeparateKeys(Base):
    def test_mon_key_silent_on_saturday_when_its_status_does_not_exist(self):
        self.write(self.sat_status, status_doc("FAIL", True, run_at="2026-12-05T09:35:00+08:00"))
        mon = self.run_mon("2026-12-05 10:00")
        sat = self.run_sat("2026-12-05 10:00")
        self.assertEqual(self.active(mon), [])
        self.assertEqual(self.active(sat), ["linux/q73-n13-sat/alert"])
        self.assertTrue(all(k.startswith("linux/q73-n13/") for k in mon))
        self.assertTrue(all(k.startswith("linux/q73-n13-sat/") for k in sat))

    def test_each_check_reads_only_its_own_status(self):
        self.write(self.mon_status, status_doc("FAIL", True))
        self.assertEqual(self.active(self.run_sat("2026-12-04 23:00")), [])


class Config(Base):
    def test_source_without_config_errors(self):
        del self.rules["checks"]["q73N13"]
        with self.assertRaises(n13.Q73N13ConfigError):
            n13.check_mon(Ctx(self.rules, at("2026-12-07 08:10"), Runner()))

    def test_no_source_and_no_config_is_empty(self):
        del self.rules["checks"]["q73N13"]
        del self.rules["sources"]["linux-q73-n13"]
        self.assertEqual(n13.check_mon(Ctx(self.rules, at("2026-12-07 08:10"), Runner())), [])

    def test_fragment_config_shape_is_accepted(self):
        fragment = {"judges": {"linux-q73-n13-sat": dict(self.rules["checks"]["q73N13"]["judges"]["linux-q73-n13-sat"],
                                                         timerSha256="5" * 64, subsetNote="x")}}
        self.rules["checks"]["q73N13"] = fragment
        self.write(self.sat_status, status_doc("PASS", False, run_at="2026-12-05T08:05:00+08:00"))
        self.assertEqual(self.active(self.run_sat("2026-12-05 08:10")), [])


class SuccessorWiring(unittest.TestCase):
    def test_successor_installs_module_and_wires_both_checks(self):
        successor = load("q137_successor_n13", "relay-alert-successor.py")
        text = ("from common import (CST, alerts_dir, append_jsonl,\n"
                "PHASE_LABEL = 1\n"
                "CHECKS = {\n"
                "    \"five-machine-flags\": check_five_machine_flags,\n"
                "}\n")
        out = successor.wire_n13(text)
        self.assertIn("import q73_n13\n", out)
        self.assertIn('    "linux-q73-n13": q73_n13.check_mon,\n', out)
        self.assertIn('    "linux-q73-n13-sat": q73_n13.check_sat,\n', out)
        with self.assertRaises(ValueError):
            successor.wire_n13(out)
        source = (HERE / "relay-alert-successor.py").read_text()
        self.assertIn('("relay-alert-n13.py", "alerts/q73_n13.py")', source)


if __name__ == "__main__":
    unittest.main()
