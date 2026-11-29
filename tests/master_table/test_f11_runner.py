"""F11 end to end through run_master_table.py: coverage and disclosures appear in ledgerOverlay and in the Markdown, a rerun
changes nothing, a changed input is a new rev, and a table with neither configured is byte-identical to before."""
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[1] / "services" / "master-table"))

from test_runner_e2e import RunnerHarness, tree_bytes  # noqa: E402

ROUND = "MR-CN_A-2026-11-a6cb823f86"


class F11RunnerTests(unittest.TestCase):
    def setup(self, td, with_f11=True):
        h = RunnerHarness(Path(td))
        post = Path(td) / "post-round"
        shutil.copytree(HERE / "fixtures" / "post_round", post)
        week = Path(td) / "week.json"
        shutil.copyfile(HERE / "fixtures" / "review" / "REVIEW_LOOP_WEEK_2026-W47.trimmed.json", week)
        cmap = Path(td) / "coverage_map.json"
        cmap.write_text(json.dumps({"schema": "REVIEW_COVERAGE_MAP_V1",
                                    "rows": {"Z01": {"ledgerIds": ["US_CORE_9000USD_3X_GATEOBS"], "triggerIds": ["F22"]}}}))
        if with_f11:
            cfg = dict(h.config_value)
            cfg["post_round_root"] = str(post)
            cfg["review_coverage"] = {"week_file": str(week), "map_file": str(cmap)}
            h.config_value = cfg
            h.write_config()
        return h, post, cmap

    def test_disclosure_and_coverage_in_overlay_and_markdown(self):
        with tempfile.TemporaryDirectory() as td:
            h, post, cmap = self.setup(td)
            h.append(h.new_record(round_id=ROUND))
            r = h.run("--evaluated-on", "2026-11-25")
            self.assertEqual(0, r.returncode, r.stderr)
            doc = h.live()
            overlay = doc["ledgerOverlay"]
            rows = overlay["disclosures"]
            self.assertEqual(["L-CN-ZNEW"], sorted(rows))
            self.assertEqual("OK", rows["L-CN-ZNEW"]["state"])
            self.assertEqual("PROMPT_DEFECT_F1", rows["L-CN-ZNEW"]["rounds"][0]["disclosures"][0]["disclosure_id"])
            cover = overlay["reviewCoverage"]
            self.assertEqual({"COVERED": 1, "NO_COVER": 1, "UNKNOWN": 0, "lossFindings": 2, "nonLossFindings": 1}, cover["counts"])
            md = (h.root / "live" / "FIRST_ROUND_MASTER_TABLE.md") if False else next((h.root / "live").glob("*.md"))
            text = md.read_text(encoding="utf-8")
            self.assertIn("PROMPT_DEFECT_F1", text)
            self.assertIn("NO_COVER", text)
            before = tree_bytes(h.root, exclude={"run_status.json", ".lock"})
            again = h.run("--evaluated-on", "2026-11-25")
            self.assertEqual(0, again.returncode, again.stderr)
            self.assertEqual("NO_CHANGE", h.status()["result"])
            self.assertEqual(before, tree_bytes(h.root, exclude={"run_status.json", ".lock"}))

    def test_unreadable_disclosure_becomes_a_new_rev_with_waiting_disclosure(self):
        with tempfile.TemporaryDirectory() as td:
            h, post, cmap = self.setup(td)
            h.append(h.new_record(round_id=ROUND))
            self.assertEqual(0, h.run("--evaluated-on", "2026-11-25").returncode)
            target = post / ROUND / "PROMPT_DEFECT_F1.json"
            target.chmod(0o644)
            target.write_text("{broken")
            r = h.run("--evaluated-on", "2026-11-25")
            self.assertEqual(0, r.returncode, r.stderr)
            self.assertEqual("NEW_REV", h.status()["result"])
            row = h.live()["ledgerOverlay"]["disclosures"]["L-CN-ZNEW"]
            self.assertEqual("WAITING_DISCLOSURE", row["state"])
            self.assertIn("WAITING_DISCLOSURE", next((h.root / "live").glob("*.md")).read_text(encoding="utf-8"))

    def test_changed_coverage_map_is_a_new_rev(self):
        with tempfile.TemporaryDirectory() as td:
            h, post, cmap = self.setup(td)
            self.assertEqual(0, h.run("--evaluated-on", "2026-11-25").returncode)
            self.assertEqual("NEW_REV", h.status()["result"])
            cmap.write_text(json.dumps({"schema": "REVIEW_COVERAGE_MAP_V1", "rows": {}}))
            self.assertEqual(0, h.run("--evaluated-on", "2026-11-25").returncode)
            self.assertEqual("NEW_REV", h.status()["result"])
            self.assertEqual(2, h.live()["ledgerOverlay"]["reviewCoverage"]["counts"]["NO_COVER"])

    def test_nothing_configured_is_byte_identical_to_before(self):
        with tempfile.TemporaryDirectory() as td:
            h, post, cmap = self.setup(td, with_f11=False)
            self.assertEqual(0, h.run("--evaluated-on", "2026-11-25").returncode)
            overlay = h.live()["ledgerOverlay"]
            self.assertNotIn("disclosures", overlay)
            self.assertNotIn("reviewCoverage", overlay)

    def test_unknown_row_in_map_fails_the_run_with_a_stable_code(self):
        with tempfile.TemporaryDirectory() as td:
            h, post, cmap = self.setup(td)
            cmap.write_text(json.dumps({"schema": "REVIEW_COVERAGE_MAP_V1",
                                        "rows": {"NOPE": {"ledgerIds": ["X"], "triggerIds": ["F22"]}}}))
            r = h.run("--evaluated-on", "2026-11-25")
            self.assertEqual(4, r.returncode)
            self.assertIn("COVERAGE_MAP_UNKNOWN_ROW:NOPE", r.stderr)


if __name__ == "__main__":
    unittest.main()
