import hashlib
import importlib.util
import json
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("prompt_defect_disclosure", ROOT / "services/rf1116-post-round/prompt_defect_disclosure.py")
pdd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pdd)
RID = "MR-CN_A-2026-11-a6cb823f86"


class DisclosureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.out, self.post = self.tmp / "out", self.tmp / "post"
        d = self.out / "rounds" / RID
        d.mkdir(parents=True)
        (d / "generate.json").write_text('{"g":1}\n')
        (d / "attempts.jsonl").write_text('{"a":1}\n{"a":2}\n{"a":3}\n')
        (d / "selection.json").write_text('{"selected":[]}\n')
        self.d = d

    def test_create_only_and_round_records_untouched(self):
        before = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.d.iterdir()}
        path = pdd.write(RID, "2026-11-30T01:00:00+0800", "QRP#X@abc", self.out, self.post)
        self.assertEqual(path, self.post / RID / "PROMPT_DEFECT_F1.json")
        doc = json.loads(path.read_text())
        self.assertEqual(doc["disclosure_id"], "PROMPT_DEFECT_F1")
        self.assertEqual(doc["attempt_rows"], 3)
        self.assertEqual(doc["round_record_sha256"]["generate.json"], hashlib.sha256(b'{"g":1}\n').hexdigest())
        self.assertFalse(doc["rescored"] or doc["deleted"] or doc["round_records_changed"] or doc["sandbox_rules_changed"])
        self.assertEqual({p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.d.iterdir()}, before)
        self.assertEqual(sorted(p.name for p in self.d.iterdir()), ["attempts.jsonl", "generate.json", "selection.json"])
        with self.assertRaises(pdd.DisclosureError) as c:
            pdd.write(RID, "2026-11-30T02:00:00+0800", "QRP#X@abc", self.out, self.post)
        self.assertEqual(c.exception.code, "DISCLOSURE_EXISTS")
        self.assertEqual(json.loads(path.read_text())["disclosed_at"], "2026-11-30T01:00:00+0800")

    def test_missing_round_or_file_fails_closed(self):
        with self.assertRaises(pdd.DisclosureError):
            pdd.write("MR-nope", "t", "r", self.out, self.post)
        (self.d / "selection.json").unlink()
        with self.assertRaises(pdd.DisclosureError):
            pdd.write(RID, "t", "r", self.out, self.post)
        self.assertFalse((self.post / RID).exists())


if __name__ == "__main__":
    unittest.main()
