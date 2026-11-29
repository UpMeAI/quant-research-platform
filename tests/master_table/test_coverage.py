"""F11 (RULING_LOOP_1130, sha 3b1d44af): every review loss finding maps to master-table rows or is NO_COVER; byte-identical rerun.
Findings are the real F22 (US_CORE) and F07 (QUICK_SHOT) findings and one F12 of the real HK REVIEW_LOOP_WEEK_2026-W47.json
(trimmed copy; its findings carry findingId, triggerId, market, ledgerId). The cover declarations come from a versioned map
(REVIEW_COVERAGE_MAP_V1); the generator never invents a cover."""
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "services" / "master-table"))
sys.path.insert(0, str(HERE))

from mtl import coverage  # noqa: E402
from mtl.errors import MtlError  # noqa: E402

WEEK = HERE / "fixtures" / "review" / "REVIEW_LOOP_WEEK_2026-W47.trimmed.json"
ROWS = {"U08", "U10", "C11", "A01"}


def write(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    return path


def cov_map(rows):
    return {"schema": "REVIEW_COVERAGE_MAP_V1", "rows": rows}


class CoverageTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.td, True)
        self.map = Path(self.td) / "map.json"

    def build(self, rows=None, week=WEEK, map_path="default"):
        if rows is not None:
            write(self.map, cov_map(rows))
        path = self.map if map_path == "default" else map_path
        return coverage.build(week, path, ROWS)

    def by_id(self, doc):
        return {f["findingId"]: f for f in doc["findings"]}

    def test_loss_finding_lists_covering_rows_and_uncovered_is_no_cover(self):
        doc = self.build({"U08": {"ledgerIds": ["US_CORE_9000USD_3X_GATEOBS"], "triggerIds": ["F22", "F06"]},
                          "U10": {"ledgerIds": ["US_CORE_9000USD_3X_GATEOBS"], "triggerIds": ["F22"]},
                          "C11": {"ledgerIds": ["C17_V2_4000USDT"], "triggerIds": ["F07"]}})
        self.assertEqual("REVIEW_COVERAGE_V1", doc["schema"])
        self.assertEqual("OK", doc["state"])
        got = self.by_id(doc)
        self.assertEqual(["RLF-2026W47-14", "RLF-2026W47-16"], sorted(got), "F12 is a data finding, not a loss cause")
        self.assertEqual(("COVERED", ["U08", "U10"]), (got["RLF-2026W47-14"]["state"], got["RLF-2026W47-14"]["rows"]))
        qs = got["RLF-2026W47-16"]
        self.assertEqual(("NO_COVER", []), (qs["state"], qs["rows"]), "C11 covers C17, not QUICK_SHOT_V3_1000USDT")
        self.assertEqual({"COVERED": 1, "NO_COVER": 1, "UNKNOWN": 0, "lossFindings": 2, "nonLossFindings": 1}, doc["counts"])
        self.assertEqual(["F22", "F07"], [got[k]["triggerId"] for k in ("RLF-2026W47-14", "RLF-2026W47-16")])
        self.assertEqual("2026-W47", doc["source"]["weekId"])

    def test_trigger_must_match_not_only_the_strategy(self):
        doc = self.build({"U08": {"ledgerIds": ["US_CORE_9000USD_3X_GATEOBS"], "triggerIds": ["F06"]}})
        self.assertEqual("NO_COVER", self.by_id(doc)["RLF-2026W47-14"]["state"])

    def test_missing_map_is_unknown_not_no_cover(self):
        doc = self.build(map_path=Path(self.td) / "nope.json")
        self.assertEqual(("MISSING", "COVERAGE_MAP_ABSENT"), (doc["state"], doc["reason"]))
        self.assertEqual({"UNKNOWN"}, {f["state"] for f in doc["findings"]})
        self.assertEqual({"COVERAGE_MAP_ABSENT"}, {f["reason"] for f in doc["findings"]})

    def test_unreadable_week_is_reported_not_raised(self):
        bad = Path(self.td) / "week.json"
        bad.write_text("{")
        doc = self.build({}, week=bad)
        self.assertEqual(("UNREADABLE", "COVERAGE_WEEK_UNREADABLE"), (doc["state"], doc["reason"]))
        self.assertEqual([], doc["findings"])

    def test_map_naming_an_unknown_row_or_bad_schema_is_refused(self):
        with self.assertRaises(MtlError) as ctx:
            self.build({"NOPE": {"ledgerIds": ["X"], "triggerIds": ["F22"]}})
        self.assertEqual("COVERAGE_MAP_UNKNOWN_ROW:NOPE", ctx.exception.code)
        write(self.map, {"schema": "OTHER", "rows": {}})
        with self.assertRaises(MtlError) as ctx:
            coverage.build(WEEK, self.map, ROWS)
        self.assertEqual("COVERAGE_MAP_INVALID", ctx.exception.code)

    def test_finding_without_a_ledger_is_unknown(self):
        week = json.loads(WEEK.read_text())
        week["findings"][0].pop("ledgerId")
        path = write(Path(self.td) / "w.json", week)
        doc = self.build({"U08": {"ledgerIds": ["US_CORE_9000USD_3X_GATEOBS"], "triggerIds": ["F22"]}}, week=path)
        self.assertEqual(("UNKNOWN", "FINDING_LEDGER_MISSING"),
                         (self.by_id(doc)["RLF-2026W47-14"]["state"], self.by_id(doc)["RLF-2026W47-14"]["reason"]))

    def test_rerun_is_byte_identical_and_order_independent(self):
        rows = {"U10": {"ledgerIds": ["US_CORE_9000USD_3X_GATEOBS"], "triggerIds": ["F22"]},
                "U08": {"triggerIds": ["F22"], "ledgerIds": ["US_CORE_9000USD_3X_GATEOBS"]}}
        a = coverage.serialize(self.build(rows))
        b = coverage.serialize(self.build(dict(reversed(list(rows.items())))))
        self.assertEqual(a, b)
        self.assertNotIn(b"generatedAt", a)

    def test_loss_trigger_set_is_the_frozen_list(self):
        self.assertEqual(("F04", "F05", "F06", "F07", "F10", "F13", "F16", "F18", "F22"), coverage.LOSS_CAUSE_TRIGGERS)


class LossTriggerSetFollowUpTests(unittest.TestCase):
    """Plan-coord 11-30: the loss set adds F10 (swaps net negative), F16 (role trails its benchmark with a deeper drawdown) and
    F18 (experiment beyond its own loss or stop line); F01 (the review verdict) stays out. Shapes: real W47 findings; F10 and F18
    did not fire in W47, so the test copies the real F16 finding with the trigger id changed."""
    FIXTURE = HERE / "fixtures" / "review" / "REVIEW_LOOP_WEEK_2026-W47.triggers.json"

    def setUp(self):
        self.td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.td, True)

    def week_with_f10_f18(self):
        week = json.loads(self.FIXTURE.read_text())
        f16 = next(f for f in week["findings"] if f["triggerId"] == "F16")
        for number, trigger in ((90, "F10"), (91, "F18")):
            copy = dict(f16, triggerId=trigger, findingId=f"RLF-2026W47-{number}")
            week["findings"].append(copy)
        path = Path(self.td) / "week.json"
        path.write_text(json.dumps(week, ensure_ascii=False), encoding="utf-8")
        return path

    def test_the_frozen_list_is_the_nine(self):
        self.assertEqual(("F04", "F05", "F06", "F07", "F10", "F13", "F16", "F18", "F22"), coverage.LOSS_CAUSE_TRIGGERS)
        self.assertNotIn("F01", coverage.LOSS_CAUSE_TRIGGERS)

    def test_real_w47_f16_is_a_loss_finding_and_f01_is_not(self):
        doc = coverage.build(self.FIXTURE, Path(self.td) / "none.json", ROWS)
        triggers = sorted(f["triggerId"] for f in doc["findings"])
        self.assertEqual(["F07", "F16", "F22"], triggers)
        self.assertEqual({"lossFindings": 3, "nonLossFindings": 2}, {k: doc["counts"][k] for k in ("lossFindings", "nonLossFindings")})
        self.assertNotIn("F01", triggers)

    def test_f10_and_f18_findings_are_joined_and_can_be_covered(self):
        week = self.week_with_f10_f18()
        mp = Path(self.td) / "map.json"
        ledger = next(f for f in json.loads(week.read_text())["findings"] if f["triggerId"] == "F16")["ledgerId"]
        write(mp, cov_map({"U10": {"ledgerIds": [ledger], "triggerIds": ["F10", "F18"]}}))
        doc = coverage.build(week, mp, ROWS)
        got = {f["triggerId"]: f for f in doc["findings"]}
        self.assertEqual(("COVERED", ["U10"]), (got["F10"]["state"], got["F10"]["rows"]))
        self.assertEqual(("COVERED", ["U10"]), (got["F18"]["state"], got["F18"]["rows"]))
        self.assertEqual("NO_COVER", got["F16"]["state"], "U10 does not declare F16")
        self.assertEqual(5, doc["counts"]["lossFindings"])


if __name__ == "__main__":
    unittest.main()
