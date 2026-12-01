"""HR-27 kill tests (w-r-b G4 fix): one direct test per MUTATION_INVARIANTS guard that test_heavy did not pin down.

tools/rq-heavy-mutation-check.js runs this module next to test_heavy; each test here fails under exactly the named mutation.
"""
import datetime as dt
import json
import unittest

from helpers import *  # noqa
from rq import heavy, heavy_accept  # noqa: E402


class Recorder:
    def __init__(self):
        self.calls = []

    def __call__(self, argv):
        self.calls.append(list(argv))
        return 0, ""


class HeavyMutationKills(Base):
    def test_unknown_is_false_when_a_precondition_raises(self):
        # UNKNOWN_IS_FALSE: a precondition whose evaluation raises (unparseable time) is false, never true.
        bad = self.root / "bad.json"
        bad.write_text('{"at":"not-a-time"}')
        good = self.root / "good.json"
        good.write_text('{"at":"2026-11-24T09:00:00+08:00"}')
        cases = [
            {"kind": "NOT_BEFORE", "at": "not-a-time"},
            {"kind": "JSON_TIME_AFTER", "path": str(bad), "field": "at", "other_path": str(good), "other_field": "at"},
        ]
        for pc in cases:
            ok, rows = heavy.check_preconditions({"preconditions": [pc]}, self.conn, self.t0)
            self.assertFalse(ok, pc["kind"])
            self.assertEqual([r["pass"] for r in rows], [False], pc["kind"])

    def test_v2_gates_in_the_result_document(self):
        # V2_GATES: result_document (the completion authority path) lets only Q01 be report-only; a Q02 FAIL refuses.
        rows = {"H01": "PASS", "Q01": "FAIL", "Q02": "FAIL"}
        doc = heavy_accept.result_document("T-V2", rows, {"Q01": "FAIL_DIFFERENCES", "Q02": "FAIL_DIFFERENCES"}, {})
        self.assertEqual((doc["result"], doc["reason"]), ("DONE_REFUSED", "HEAVY_REFUSED:Q02"))
        rows["Q02"] = "PASS"
        doc = heavy_accept.result_document("T-V2", rows, {"Q01": "FAIL_DIFFERENCES", "Q02": "PASS"}, {})
        self.assertEqual(doc["result"], "DONE_ACCEPTED")

    def test_db_probe_required_when_report_is_missing(self):
        # DB_PROBE_REQUIRED: no probe report (or a non-dict one) is DB_NOT_READ_ONLY unless db mode is NONE.
        for report in (None, [], "ok"):
            self.assertEqual(heavy.validate_db_probe(report, {"mode": "READ_ONLY"}), "DB_NOT_READ_ONLY", repr(report))
            self.assertEqual(heavy.validate_db_probe(report, "READ_ONLY"), "DB_NOT_READ_ONLY", repr(report))
        self.assertIsNone(heavy.validate_db_probe(None, {"mode": "NONE"}))

    def test_cooperative_task_gets_pause_file_and_is_never_frozen(self):
        # COOPERATIVE_NOT_FROZEN: in a pause window a RUNNING COOPERATIVE_FILE task gets a PAUSE file, stays RUNNING and is not frozen.
        t = tpl("T-HR-COOP")
        r = self.admit(registry([t]), req(t))
        tid = r.task_id
        adm = json.loads(self.row(tid)["admission_json"] or "{}")
        adm.setdefault("derived", {})["heavy"] = {"pause_mode": "COOPERATIVE_FILE", "stop_lead_s": 0}
        self.conn.execute("update task set state='RUNNING', attempt_no=1, admission_json=? where task_id=?", (json.dumps(adm), tid))
        self.conn.commit()
        attempt = self.cfg.runs_dir / tid / "attempt-1"
        attempt.mkdir(parents=True)
        now = at(10, 0)  # Tuesday 10:00 CST: inside the 09:15-15:30 Linux window
        self.assertIsNotNone(pause.pause_reason(self.cfg.host, self.row(tid), now, [], {}))
        rec = Recorder()
        res = pause.tick(self.conn, self.cfg, now, pause.Pauser(rec, "LINUX"), None, [], self.cfg.state_dir / "pause-state.json")
        self.assertTrue((attempt / "PAUSE").exists())
        self.assertEqual(res["paused"], [tid])
        self.assertEqual(self.state(tid), "RUNNING")
        self.assertEqual([c for c in rec.calls if "freeze" in c or "pause" in c], [])
        events = [e[0] for e in self.conn.execute("select to_state from event where task_id=? order by seq", (tid,))]
        self.assertNotIn("PAUSED", events)


if __name__ == "__main__":
    unittest.main()
