"""F11 addendum (plan-coord 11-29 23:26): rows derived from a round show that round's PROMPT_DEFECT_*.json disclosure; an
unreadable disclosure file shows WAITING_DISCLOSURE and is never dropped. The F1 fixture is the byte-exact real file
(sha256 06e6841f... on Linux /srv/research-lane/rf1116-mining/post-round/MR-CN_A-2026-11-a6cb823f86/)."""
import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "services" / "master-table"))
sys.path.insert(0, str(HERE))

from mtl import disclosure  # noqa: E402

ROUND = "MR-CN_A-2026-11-a6cb823f86"
FIXTURE_ROOT = HERE / "fixtures" / "post_round"
F1_SHA = "06e6841f1768d9279931a6a311550776a2c23f99c2f1176bca5b318a853185bc"


def copy_root(td):
    target = Path(td) / "post-round"
    shutil.copytree(FIXTURE_ROOT, target)
    return target


class LookupTests(unittest.TestCase):
    def test_fixture_is_the_real_file(self):
        raw = (FIXTURE_ROOT / ROUND / "PROMPT_DEFECT_F1.json").read_bytes()
        self.assertEqual(F1_SHA, hashlib.sha256(raw).hexdigest())

    def test_real_f1_disclosure_is_shown_with_its_sha(self):
        value = disclosure.field(FIXTURE_ROOT, [ROUND])
        self.assertEqual("ROUND_DISCLOSURE_V1", value["schema"])
        self.assertEqual("OK", value["state"])
        rnd = value["rounds"][0]
        self.assertEqual(ROUND, rnd["round_id"])
        row = rnd["disclosures"][0]
        self.assertEqual("PROMPT_DEFECT_F1", row["disclosure_id"])
        self.assertEqual("LLM_PROMPT_READINGS_RENDERED_UNDEFINED", row["defect"])
        self.assertEqual(F1_SHA, row["sha256"])
        self.assertEqual("PROMPT_DEFECT_F1.json", row["file"])
        self.assertEqual("UNCHANGED: candidates stay eligible for scoring; the gates score the formulas themselves",
                         row["candidate_eligibility"])
        self.assertEqual("every row derived from this round", row["travels_with"])
        self.assertEqual([], rnd["unreadable"])

    def test_unreadable_file_is_waiting_disclosure_and_not_dropped(self):
        cases = {
            "garbage": b"{not json",
            "empty": b"",
            "array": b"[]",
            "no_id": json.dumps({"round_id": ROUND}).encode(),
            "other_round": json.dumps({"disclosure_id": "PROMPT_DEFECT_F1", "round_id": "MR-OTHER"}).encode(),
            "non_utf8": b"\xff\xfe\x00",
        }
        for name, body in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as td:
                root = copy_root(td)
                (root / ROUND / "PROMPT_DEFECT_F1.json").chmod(0o644)
                (root / ROUND / "PROMPT_DEFECT_F1.json").write_bytes(body)
                value = disclosure.field(root, [ROUND])
                self.assertEqual("WAITING_DISCLOSURE", value["state"])
                rnd = value["rounds"][0]
                self.assertEqual("WAITING_DISCLOSURE", rnd["state"])
                self.assertEqual(["PROMPT_DEFECT_F1.json"], [item["file"] for item in rnd["unreadable"]])
                self.assertTrue(rnd["unreadable"][0]["reason"])

    def test_directory_and_symlink_named_like_a_disclosure_are_unreadable(self):
        with tempfile.TemporaryDirectory() as td:
            root = copy_root(td)
            (root / ROUND / "PROMPT_DEFECT_F2.json").mkdir()
            target = Path(td) / "elsewhere.json"
            target.write_text("{}")
            os.symlink(target, root / ROUND / "PROMPT_DEFECT_F3.json")
            value = disclosure.field(root, [ROUND])
            rnd = value["rounds"][0]
            self.assertEqual("WAITING_DISCLOSURE", value["state"])
            self.assertEqual(["PROMPT_DEFECT_F2.json", "PROMPT_DEFECT_F3.json"],
                             sorted(item["file"] for item in rnd["unreadable"]))
            self.assertEqual(["PROMPT_DEFECT_F1"], [d["disclosure_id"] for d in rnd["disclosures"]],
                             "the readable one is still shown next to the unreadable ones")

    def test_unreadable_by_permission(self):
        if os.geteuid() == 0:
            self.skipTest("root reads everything")
        with tempfile.TemporaryDirectory() as td:
            root = copy_root(td)
            path = root / ROUND / "PROMPT_DEFECT_F1.json"
            path.chmod(0)
            try:
                self.assertEqual("WAITING_DISCLOSURE", disclosure.field(root, [ROUND])["state"])
            finally:
                path.chmod(0o644)

    def test_no_file_is_not_applicable_and_absent_root_is_missing(self):
        with tempfile.TemporaryDirectory() as td:
            root = copy_root(td)
            (root / "MR-CN_A-2026-11-other").mkdir()
            none = disclosure.field(root, ["MR-CN_A-2026-11-other"])
            self.assertEqual(("NOT_APPLICABLE", "NO_DISCLOSURE_FILE"), (none["state"], none["reason"]))
            absent = disclosure.field(root, ["MR-CN_A-2026-11-never-seen"])
            self.assertEqual("NOT_APPLICABLE", absent["state"])
            gone = disclosure.field(Path(td) / "no-such-root", [ROUND])
            self.assertEqual(("MISSING", "POST_ROUND_ROOT_ABSENT"), (gone["state"], gone["reason"]))

    def test_round_id_that_could_leave_the_root_is_refused_not_followed(self):
        with tempfile.TemporaryDirectory() as td:
            root = copy_root(td)
            value = disclosure.field(root, ["../post-round/" + ROUND])
            self.assertEqual("WAITING_DISCLOSURE", value["state"])
            self.assertEqual("ROUND_ID_INVALID", value["rounds"][0]["reason"])

    def test_waiting_outranks_ok_across_rounds(self):
        with tempfile.TemporaryDirectory() as td:
            root = copy_root(td)
            other = root / "MR-CN_A-2026-11-x"
            other.mkdir()
            (other / "PROMPT_DEFECT_F9.json").write_text("{")
            value = disclosure.field(root, [ROUND, "MR-CN_A-2026-11-x"])
            self.assertEqual("WAITING_DISCLOSURE", value["state"])
            self.assertEqual([ROUND, "MR-CN_A-2026-11-x"], [r["round_id"] for r in value["rounds"]])
            self.assertEqual("OK", value["rounds"][0]["state"])


class RowsTests(unittest.TestCase):
    def test_every_row_derived_from_the_round_carries_it_and_others_do_not(self):
        records = {"ashare_sealed_verdicts": [
            {"result_id": "r1", "round_id": ROUND},
            {"result_id": "r2", "round_id": ROUND},
            {"result_id": "r3"},
        ]}
        projected = {"A01": {"records": ["r1"]}, "A02": {"records": ["r3"]}, "A03": {"records": []}}
        new_rows = [{"id": "L-x", "ledgerFed": {"records": ["r2"]}}]
        got = disclosure.for_rows(projected, new_rows, records, FIXTURE_ROOT)
        self.assertEqual(["A01", "L-x"], sorted(got))
        self.assertEqual("OK", got["A01"]["state"])
        self.assertEqual(got["A01"], got["L-x"])

    def test_two_rounds_on_one_row_and_a_missing_disclosure_dir(self):
        records = {"l": [{"result_id": "r1", "round_id": ROUND}, {"result_id": "r2", "round_id": "MR-CN_A-2026-11-zzz"}]}
        got = disclosure.for_rows({"A01": {"records": ["r1", "r2"]}}, [], records, FIXTURE_ROOT)
        self.assertEqual(["MR-CN_A-2026-11-a6cb823f86", "MR-CN_A-2026-11-zzz"], [r["round_id"] for r in got["A01"]["rounds"]])
        self.assertEqual("OK", got["A01"]["state"], "a round without a file does not hide the one that has it")

    def test_blank_or_non_string_round_id_is_not_a_round(self):
        records = {"l": [{"result_id": "r1", "round_id": ""}, {"result_id": "r2", "round_id": 7}]}
        self.assertEqual({}, disclosure.for_rows({"A01": {"records": ["r1", "r2"]}}, [], records, FIXTURE_ROOT))


if __name__ == "__main__":
    unittest.main()
