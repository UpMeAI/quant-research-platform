import hashlib
import importlib.util
import json
import unittest
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("base_pause_tests", ROOT / "tests" / "pause_recheck" / "test_pause_recheck.py")
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)
pause_recheck = base.pause_recheck
FIXTURE = ROOT / "deploy" / "research-lane" / "pause-recheck" / "manual-pause" / "ie-shadow-e1.json"

RULING_BYTES = b"synthetic ruling placeholder\n"
RULING_SHA = hashlib.sha256(RULING_BYTES).hexdigest()


def entry(**over):
    value = {
        "schema": "MANUAL_PAUSE_V1",
        "row_id": "demo-row",
        "ruling_path": "DEMO_RULING.md",
        "ruling_sha256": RULING_SHA,
        "reasons": ["reason one"],
        "trigger": {"kind": "LABEL_OR_READINESS", "condition": "demo condition"},
        "paused_at": "2026-11-30T12:00:00+08:00",
    }
    value.update(over)
    return value


class ManualWorld(base.World):
    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.manual = self.research / "pause" / "manual"
        self.rulings = self.research / "pause" / "rulings"

    def put(self, name, value, raw=False):
        self.manual.mkdir(parents=True, exist_ok=True)
        (self.manual / name).write_text(value if raw else json.dumps(value))

    def put_ruling(self, name="DEMO_RULING.md", data=RULING_BYTES):
        self.rulings.mkdir(parents=True, exist_ok=True)
        (self.rulings / name).write_bytes(data)

    def rows(self):
        return {r.get("row_id") or r["candidate_id"]: r for r in self.pause_list()["rows"]}


class ManualPauseTests(unittest.TestCase):
    def test_valid_manual_pause_is_listed_with_trigger_and_never_resumes(self):
        w = ManualWorld(results=False)
        w.put_ruling(); w.put("demo.json", entry())
        runner = base.FakeRunner()
        out = w.supervisor(runner).tick()
        row = w.rows()["demo-row"]
        self.assertEqual(row["source"], "MANUAL")
        self.assertEqual(row["month_state"], "MANUAL_PAUSE_STANDING")
        self.assertEqual(row["trigger"], entry()["trigger"])
        self.assertEqual(row["reasons"], ["reason one"])
        self.assertEqual(row["next_action"], "RESUME_REQUIRES_RULING")
        self.assertEqual(row["ruling_sha256"], RULING_SHA)
        self.assertEqual(runner.calls, [])
        self.assertEqual(w.pause_list()["list_state"], "ROWS")
        self.assertEqual(out["state"], "DONE_ROWS")
        self.assertEqual(w.alerts(), [])

    def test_manual_rows_sit_next_to_promotion_rows(self):
        w = ManualWorld()
        w.put_ruling(); w.put("demo.json", entry())
        w.add_result("P-1")
        w.supervisor(base.FakeRunner()).tick()
        rows = w.rows()
        self.assertEqual(rows["demo-row"]["source"], "MANUAL")
        self.assertEqual(rows["P-1"]["source"], "PROMOTION_RESULT_V1")

    def test_still_listed_next_month_never_auto_resumed(self):
        w = ManualWorld(results=False)
        w.put_ruling(); w.put("demo.json", entry())
        w.now = datetime(2027, 1, 4, 22, 0, tzinfo=base.CST)
        w.supervisor(base.FakeRunner()).tick()
        p = json.loads((w.state / "2027-01" / "PAUSE_LIST_V1.json").read_text())
        self.assertEqual(p["rows"][0]["month_state"], "MANUAL_PAUSE_STANDING")
        self.assertNotIn("REOPEN", json.dumps(p))

    def test_sha_mismatch_is_invalid(self):
        w = ManualWorld(results=False)
        w.put_ruling(data=b"changed\n"); w.put("demo.json", entry())
        w.supervisor().tick()
        self.assertEqual(w.rows()["demo-row"]["month_state"], "INPUT_INVALID:RULING_SHA_MISMATCH")
        self.assertTrue(any("demo-row" in a["key"] for a in w.alerts()))

    def test_absent_ruling_is_unreadable_not_pass(self):
        w = ManualWorld(results=False)
        w.put("demo.json", entry())
        w.supervisor().tick()
        row = w.rows()["demo-row"]
        self.assertEqual(row["month_state"], "RULING_FILE_UNREADABLE")
        self.assertEqual(row["source"], "MANUAL")
        self.assertTrue(any("RULING_FILE_UNREADABLE" in a["key"] for a in w.alerts()))

    def test_refused_files_are_reported_never_skipped(self):
        w = ManualWorld(results=False)
        w.put_ruling()
        bad = {
            "unknown": entry(extra=1),
            "nosha": {k: v for k, v in entry().items() if k != "ruling_sha256"},
            "shortsha": entry(ruling_sha256="abc"),
            "upper": entry(ruling_sha256=RULING_SHA.upper()),
            "noreasons": entry(reasons=[]),
            "blankreason": entry(reasons=["ok", " "]),
            "badtrigger": entry(trigger={"kind": "X"}),
            "triggerextra": entry(trigger={"kind": "X", "condition": "y", "z": 1}),
            "badtime": entry(paused_at="yesterday"),
            "naivetime": entry(paused_at="2026-11-30T12:00:00"),
            "badschema": entry(schema="OTHER"),
            "abspath": entry(ruling_path="/etc/hosts"),
            "dotdot": entry(ruling_path="../x.md"),
            "badid": entry(row_id="a b"),
        }
        for name, value in bad.items():
            w.put(f"{name}.json", value)
        w.put("broken.json", "{not json", raw=True)
        w.put("list.json", "[]", raw=True)
        w.supervisor().tick()
        rows = w.pause_list()["rows"]
        self.assertEqual(len(rows), len(bad) + 2)
        for r in rows:
            self.assertEqual(r["source"], "MANUAL")
            self.assertTrue(r["month_state"].startswith("INPUT_INVALID:MANUAL_"), r)
        self.assertEqual(len(w.alerts()), len(bad) + 2)

    def test_duplicate_row_id_is_invalid(self):
        w = ManualWorld(results=False)
        w.put_ruling(); w.put("a.json", entry()); w.put("b.json", entry())
        w.supervisor().tick()
        states = [r["month_state"] for r in w.pause_list()["rows"]]
        self.assertEqual(states, ["INPUT_INVALID:MANUAL_DUPLICATE_ROW_ID"] * 2)

    def test_ruling_path_is_relative_to_rulings_dir(self):
        self.assertIsNone(pause_recheck.manual_pause_error(entry()))
        self.assertEqual(pause_recheck.manual_pause_error(entry(ruling_path="a/../../b")), "MANUAL_RULING_PATH_INVALID")

    def test_install_example_fixture_is_valid_and_public_safe(self):
        value = json.loads(FIXTURE.read_text())
        self.assertIsNone(pause_recheck.manual_pause_error(value))
        self.assertEqual(value["row_id"], "ie-shadow-e1")
        self.assertEqual(value["ruling_path"], "IE_STUDY_RULING_20261130_NOTE_1.md")
        self.assertEqual(value["paused_at"], "2026-11-30T12:11:53+08:00")
        self.assertEqual(value["ruling_sha256"], "e288f079af391192ba1529eb3be7736b28fabaaf5c2ae3bfece3ce6236b0c11e")
        self.assertEqual(value["reasons"], ["recorder never scheduled", "locked v5 closed 11-17", "E-1 0 eligible W42-W49"])
        self.assertEqual(value["trigger"]["kind"], "LABEL_OR_READINESS")


if __name__ == "__main__":
    unittest.main()
