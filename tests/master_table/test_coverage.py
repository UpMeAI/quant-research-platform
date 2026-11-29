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
        self.assertEqual(("F04", "F05", "F06", "F07", "F13", "F22"), coverage.LOSS_CAUSE_TRIGGERS)


if __name__ == "__main__":
    unittest.main()
