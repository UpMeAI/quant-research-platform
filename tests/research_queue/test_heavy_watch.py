"""w-r-b F1/F2 (review 2250acd1): in-run supervision and the pre-driver read-only probe, through heavy.run().

FREEZE_1 (554d137e) §4.2 step 4: the supervisor's read-only probe runs BEFORE the driver; any failure is
INVALID_RO_PROBE (class D, exit 65, BLOCKED_DETERMINISTIC, never retried) and the driver is never called.
§4.2 step 6: while the driver runs, every 30 s a disk read (below 150 GiB -> touch PAUSE, never kill) and a
container check (a DB container without the read-only PGOPTIONS -> docker stop by exact name -> INVALID).
The driver wait itself is finite.  All services are local fakes: no docker, no database, no subprocess.
"""
import inspect
import json
import os
import unittest
from unittest import mock

from helpers import *  # noqa
from rq import heavy, producer, status  # noqa: E402
import test_heavy as th

GIB = 2 ** 30
PREFIX = "rq-task-T-WATCH-"
RO_ENV = "PGOPTIONS=-c default_transaction_read_only=on"
PROBE_OK = {"role": "ashare", "source": "ROLE_DEFAULT", "defaultTransactionReadOnly": "on",
            "transactionReadOnly": True, "writeAttemptSqlstate": "25006"}
WAIVER = {"reason": "NOTE_2 frozen waiver", "pinRecordSha256": "c" * 64}
# Ruling on #245 item (2) as re-ruled: the probe argv stays spec.db.probe.argv; validate_db_probe also accepts
# W23_RO_PROBE_V1.  The fixture is a byte copy of the real 11-24 W23 record (Linux q0 evidence, read-only):
# /srv/research-lane/v6q0/io/q0-runs/p2lx-w23-a1/DB_RO_MODE.json
W23_FIXTURE = ROOT / "tests/research_queue/fixtures/w23-db-ro-mode-p2lx-w23-a1-20261124.json"
W23_FIXTURE_SHA = "1fdd8e042f73d9e9a2dc0597efbc29bb549c953cb11c13aa96f391911279ad57"
# Real negative control: byte copy of q0-w23ro-reh-b.out (tree with readOnly:false, exit 1, pass false) from the
# 11-23 rehearsal evidence w23ro-probe-rehearsal-20261123 (SHA256SUMS 29cebac6).
W23_REH_B = ROOT / "tests/research_queue/fixtures/w23ro-probe-rehearsal-20261123-reh-b.out"
W23_REH_B_SHA = "e3f8c6553cbdcf796c2d57555195be92ac08b9cd52cd0ca46868f2174cb489e8"


class WatchServices(th.LifecycleServices):
    """Driver that stays running for `polls` polls, with scripted df readings and container listings."""
    def __init__(self, attempt, now_epoch, *, exit_code=0, reason="DONE", polls=0, df=None,
                 containers=None, probe=PROBE_OK, exited_probes=0):
        super().__init__(attempt, now_epoch, exit_code=exit_code, reason=reason)
        self.polls_left = polls
        self.df = list(df or [])
        self.containers = list(containers or [])
        self.probe = probe
        self.exited_probes = exited_probes
        self.sleeps = []
        self.stopped = []
        self.killed = []
        self.pause_seen_at_kill = None

    def available_bytes(self, _path):
        return self.df.pop(0) if self.df else 200 * GIB

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now_epoch_value += seconds

    def ro_probe(self, *_args):
        self.events.append(("ro-probe", None))
        if isinstance(self.probe, Exception):
            raise self.probe
        return self.probe

    def count_exited_probe_containers(self):
        if isinstance(self.exited_probes, Exception):
            raise self.exited_probes
        return self.exited_probes

    def start_driver(self, argv, env, cwd):
        self.events.append(("driver", tuple(argv)))
        self.driver_env = dict(env)
        return {"running": True}

    def poll_driver(self, handle):
        if self.polls_left > 0:
            self.polls_left -= 1
            return None
        if handle["running"]:
            handle["running"] = False
            (self.attempt / "driver-result.json").write_bytes(self.driver_bytes)
        return self.exit_code

    def kill_driver(self, handle):
        self.killed.append(True)
        self.pause_seen_at_kill = (self.attempt / "PAUSE").exists()
        handle["running"] = False

    def inspect_containers(self, _prefix):
        self.events.append(("inspect", None))
        return self.containers.pop(0) if self.containers else []

    def stop_container(self, name):
        self.stopped.append(name)


class HeavyWatchAndProbe(Base):
    def write_spec(self, s):
        raw = core.canonical(s).encode()
        p = self.cfg.inbox_dir / "heavy-specs" / (th.h(raw) + ".json")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(raw)
        return th.h(raw)

    def go(self, *, db="NONE", waiver=None, pause=True, dry=False, **kw):
        s = th.spec(self.root, db=db)
        if waiver:
            s["db"]["waiver"] = waiver
        spec_sha = self.write_spec(s)
        task_dir = self.cfg.runs_dir / "T-WATCH"
        attempt = task_dir / "attempt-1"
        attempt.mkdir(parents=True)
        svc = WatchServices(attempt, self.t0.timestamp(), **kw)
        env = {
            "RQ_TASK_ID": "T-WATCH", "RQ_ATTEMPT_DIR": str(attempt), "RQ_RUN_DIR": str(task_dir),
            "RQ_PAUSE_FILE": str(attempt / "PAUSE"), "RQ_GATES_FILE": str(attempt / "GATES"),
            "RQ_CONTAINER_PREFIX": PREFIX, "RQ_RESUME": "0",
        }
        with mock.patch.dict(os.environ, env, clear=False):
            if not pause:
                del os.environ["RQ_PAUSE_FILE"]
            rc = heavy.run(self.cfg, spec_sha, conn=self.conn, services=svc, now=self.t0, dry=dry)
        return rc, svc, task_dir, attempt

    def heavy_alerts(self):
        p = self.cfg.state_dir / "heavy-alerts.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []

    def ledger_rows(self, task_dir):
        return [json.loads(x) for x in (task_dir / "RUN_LEDGER.jsonl").read_text().splitlines()]

    def reset_runs(self, i):
        aside = self.cfg.runs_dir / "T-WATCH"
        if aside.exists():
            aside.rename(self.cfg.runs_dir / ("T-WATCH.aside-%s" % i))

    def error(self, attempt):
        return json.loads((attempt / "error.json").read_text())

    def ledger_stages(self, task_dir):
        return [json.loads(x)["stage"] for x in (task_dir / "RUN_LEDGER.jsonl").read_text().splitlines()]

    def driver_called(self, svc):
        return any(e[0] == "driver" for e in svc.events)

    # ---------- F2: read-only probe before the driver ----------

    def test_f2_hr09_each_probe_failure_is_invalid_ro_probe_and_driver_never_called(self):
        failures = (
            dict(PROBE_OK, defaultTransactionReadOnly="off"),          # SHOW default_transaction_read_only = off
            dict(PROBE_OK, transactionReadOnly=False),                 # SHOW transaction_read_only = off
            dict(PROBE_OK, writeAttemptSqlstate=None),                 # CREATE TEMP TABLE succeeded
            dict(PROBE_OK, writeAttemptSqlstate="42501"),              # failed, but not 25006
            None,                                                      # no report
            OSError("docker run failed"),                              # probe could not run
        )
        for i, probe in enumerate(failures):
            with self.subTest(i=i):
                self.cfg.runs_dir.mkdir(parents=True, exist_ok=True)
                aside = self.cfg.runs_dir / "T-WATCH"
                if aside.exists():
                    aside.rename(self.cfg.runs_dir / ("T-WATCH.aside-%d" % i))
                rc, svc, task_dir, attempt = self.go(db="READ_ONLY", probe=probe)
                self.assertEqual(rc, 65)
                self.assertEqual(self.error(attempt), {"class": "D", "code": "INVALID_RO_PROBE"})
                self.assertFalse(self.driver_called(svc))
                self.assertNotIn(("gate-start", heavy.GATE_INTERVAL_S), svc.events)
                ro = json.loads((attempt / "ro-probe.json").read_text())
                self.assertEqual((ro["schema"], ro["status"]), ("HEAVY_RO_PROBE_V1", "FAIL"))
                self.assertIn("RO_PROBE", self.ledger_stages(task_dir))

    def test_f2_passing_probe_runs_before_gate_writer_and_driver_and_is_the_evidence(self):
        rc, svc, _, attempt = self.go(db="READ_ONLY")
        self.assertEqual(rc, 0)
        kinds = [e[0] for e in svc.events]
        self.assertLess(kinds.index("ro-probe"), kinds.index("gate-start"))
        self.assertLess(kinds.index("gate-start"), kinds.index("driver"))
        ro = json.loads((attempt / "ro-probe.json").read_text())
        self.assertEqual((ro["status"], ro["report"]), ("PASS", PROBE_OK))
        self.assertFalse((attempt / "error.json").exists())

    def test_f2_note2_pinned_waiver_skips_the_probe_and_is_recorded(self):
        rc, svc, _, attempt = self.go(db="READ_ONLY", waiver=WAIVER, probe=AssertionError("waived: no probe"))
        self.assertEqual(rc, 0)
        self.assertNotIn("ro-probe", [e[0] for e in svc.events])
        ro = json.loads((attempt / "ro-probe.json").read_text())
        self.assertEqual(ro["status"], "WAIVED")
        self.assertEqual(ro["report"]["waiver"], WAIVER)

    def test_f2_unpinned_waiver_is_not_a_waiver(self):
        rc, svc, _, attempt = self.go(db="READ_ONLY", waiver={"reason": "x", "pinRecordSha256": "nope"}, probe=None)
        self.assertEqual((rc, self.error(attempt)["code"]), (65, "INVALID_RO_PROBE"))
        self.assertFalse(self.driver_called(svc))

    def test_f2_db_none_does_not_probe(self):
        rc, svc, _, attempt = self.go(db="NONE", probe=AssertionError("NONE must not probe"))
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads((attempt / "ro-probe.json").read_text())["status"], "NOT_APPLICABLE")

    def test_f2_read_only_failure_is_not_a_retryable_external_wait(self):
        self.assertNotIn("DB_NOT_READ_ONLY", producer.EXTERNAL_CODES)
        self.assertNotIn("INVALID_RO_PROBE", producer.EXTERNAL_CODES)

    # ---------- F1: finite driver wait and the 30 s watch ----------

    def test_f1_hr08_floor_trips_on_third_watch_touches_pause_and_never_kills(self):
        # launch read 200 GiB, then watch reads 200, 160, 149.9 (trip on the 3rd watch), driver then exits 3
        df = [200 * GIB, 200 * GIB, 160 * GIB, 150 * GIB - 1, 140 * GIB]
        rc, svc, task_dir, attempt = self.go(exit_code=3, reason="GUARD_DISK_FLOOR", polls=4, df=df)
        self.assertEqual(rc, 3)
        self.assertTrue((attempt / "PAUSE").exists())
        self.assertEqual(svc.killed, [])
        self.assertEqual(svc.sleeps, [heavy.WATCH_INTERVAL_S] * 4)
        self.assertEqual(heavy.WATCH_INTERVAL_S, 30)
        self.assertEqual(self.ledger_stages(task_dir).count("FLOOR_TRIP"), 1)
        watch = [json.loads(x) for x in (attempt / "floor.jsonl").read_text().splitlines()][1:]
        self.assertEqual([w["available_bytes"] for w in watch], df[1:])
        self.assertEqual([w["below_floor"] for w in watch], [False, False, True, True])
        result = json.loads((attempt / "result.json").read_text())
        self.assertEqual(result["outcome"]["result"], "STOPPED_BY_GUARD")

    def test_f1_unknown_df_in_the_watch_is_not_a_pass(self):
        rc, svc, _, attempt = self.go(exit_code=3, reason="GUARD_DISK_FLOOR", polls=1, df=[200 * GIB, None])
        self.assertTrue((attempt / "PAUSE").exists())
        self.assertEqual(svc.killed, [])

    def test_f1_hr10_rw_db_container_is_stopped_by_exact_name_during_the_run_and_is_invalid(self):
        bad = {"name": PREFIX + "lane-3", "network": "container:a6r-postgres", "env": ["DB_HOST=127.0.0.1"]}
        good = {"name": PREFIX + "lane-1", "network": "container:a6r-postgres", "env": [RO_ENV]}
        other = {"name": "rq-task-OTHER-lane-1", "network": "container:a6r-postgres", "env": []}
        rc, svc, task_dir, attempt = self.go(polls=2, containers=[[good], [good, bad, other]])
        self.assertEqual(svc.stopped, [PREFIX + "lane-3"])
        self.assertEqual(svc.killed, [])
        self.assertEqual(rc, 65)
        self.assertEqual(self.error(attempt), {"class": "D", "code": "INVALID_RW_DB_CONTAINER"})
        self.assertIn("CONTAINER_VIOLATION", self.ledger_stages(task_dir))
        cont = json.loads((attempt / "containers.json").read_text())
        self.assertEqual(cont["watchViolations"], [PREFIX + "lane-3"])

    def test_f1_driver_wait_is_finite_pause_then_kill_then_invalid(self):
        self.assertIsInstance(heavy.DRIVER_TIMEOUT_S, int)
        self.assertGreater(heavy.DRIVER_TIMEOUT_S, 0)
        with mock.patch.object(heavy, "DRIVER_TIMEOUT_S", 120), mock.patch.object(heavy, "DRIVER_STOP_GRACE_S", 60):
            rc, svc, task_dir, attempt = self.go(polls=10 ** 6)
        self.assertEqual(rc, 66)
        self.assertEqual(svc.killed, [True])
        self.assertTrue(svc.pause_seen_at_kill)
        self.assertLessEqual(sum(svc.sleeps), 120 + 60 + heavy.WATCH_INTERVAL_S)
        self.assertEqual(self.error(attempt), {"class": "D", "code": "INVALID_DRIVER_TIMEOUT"})
        stages = self.ledger_stages(task_dir)
        self.assertLess(stages.index("DRIVER_TIMEOUT"), stages.index("DRIVER_KILLED"))

    def test_f1_production_driver_call_is_not_an_unbounded_blocking_run(self):
        src = inspect.getsource(heavy.DefaultServices)
        self.assertNotIn("timeout=None", src)
        self.assertFalse(hasattr(heavy.DefaultServices, "run_driver"))
        for name in ("start_driver", "poll_driver", "kill_driver", "inspect_containers", "ro_probe",
                     "count_exited_probe_containers"):
            self.assertTrue(callable(getattr(heavy.DefaultServices, name, None)), name)

    # ---------- plan-coord ruling on #245 ----------

    def test_r1_timeout_constants_are_named_v1_values_with_a_dated_note(self):
        self.assertEqual((heavy.DRIVER_TIMEOUT_S, heavy.DRIVER_STOP_GRACE_S), (72 * 3600, 30 * 60))
        doc = (ROOT / "docs/contracts/RESEARCH_QUEUE_V1.md").read_text()
        self.assertIn("v1 values; revisit from measured run times", doc)
        self.assertIn("2026-12-02", doc)

    def test_r1_timeout_and_kill_each_write_a_ledger_row_and_an_alert(self):
        with mock.patch.object(heavy, "DRIVER_TIMEOUT_S", 120), mock.patch.object(heavy, "DRIVER_STOP_GRACE_S", 60):
            rc, svc, task_dir, attempt = self.go(polls=10 ** 6)
        self.assertEqual(rc, 66)
        stages = self.ledger_stages(task_dir)
        self.assertIn("DRIVER_TIMEOUT", stages)
        self.assertIn("DRIVER_KILLED", stages)
        alerts = self.heavy_alerts()
        self.assertEqual([(a["code"], a["detail"]["stage"]) for a in alerts],
                         [("RQ_HEAVY_DRIVER_TIMEOUT", "TIMEOUT"), ("RQ_HEAVY_DRIVER_TIMEOUT", "KILLED")])
        self.assertEqual({a["task"] for a in alerts}, {"T-WATCH"})
        self.assertEqual({a["priority"] for a in alerts}, {"P1"})
        codes = [a["code"] for a in status._alerts(self.conn, self.cfg, self.t0, {})]
        self.assertIn("RQ_HEAVY_DRIVER_TIMEOUT", codes)

    # ---------- item (2) as re-ruled: W23_RO_PROBE_V1 ----------

    def w23(self):
        raw = W23_FIXTURE.read_bytes()
        self.assertEqual(th.h(raw), W23_FIXTURE_SHA)
        return json.loads(raw)["probe"]

    def test_r2_probe_argv_stays_in_the_spec(self):
        src = inspect.getsource(heavy.DefaultServices.ro_probe)
        self.assertIn('get("probe")', src)
        self.assertFalse(hasattr(heavy.DefaultServices, "ro_probe_plan"))

    def test_r2_real_1124_w23_output_passes(self):
        self.assertIsNone(heavy.validate_db_probe(self.w23(), {"mode": "READ_ONLY"}))
        rc, _, _, attempt = self.go(db="READ_ONLY", probe=self.w23())
        self.assertEqual(rc, 0)
        ro = json.loads((attempt / "ro-probe.json").read_text())
        self.assertEqual((ro["status"], ro["report"]["probe"]), ("PASS", "W23_RO_PROBE_V1"))

    def test_r2_real_rehearsal_pool_off_output_fails(self):
        raw = W23_REH_B.read_bytes()
        self.assertEqual(th.h(raw), W23_REH_B_SHA)
        p = json.loads(raw)
        self.assertEqual((p["probe"], p["pass"], len(p["pools"])), ("W23_RO_PROBE_V1", False, 12))
        self.assertEqual(heavy.validate_db_probe(p, {"mode": "READ_ONLY"}), "DB_NOT_READ_ONLY")
        rc, svc, _, attempt = self.go(db="READ_ONLY", probe=p)
        self.assertEqual((rc, self.error(attempt)["code"]), (65, "INVALID_RO_PROBE"))
        self.assertFalse(self.driver_called(svc))

    def test_r2_w23_with_one_pool_off_or_failed_fails(self):
        for i, (field, value) in enumerate((("transactionReadOnly", "off"), ("pass", False))):
            with self.subTest(field=field):
                p = self.w23()
                p["pools"][3][field] = value
                self.assertEqual(heavy.validate_db_probe(p, {"mode": "READ_ONLY"}), "DB_NOT_READ_ONLY")
                self.reset_runs("off-%d" % i)
                rc, svc, _, attempt = self.go(db="READ_ONLY", probe=p)
                self.assertEqual((rc, self.error(attempt)["code"]), (65, "INVALID_RO_PROBE"))
                self.assertFalse(self.driver_called(svc))

    def test_r2_w23_without_write_evidence_fails(self):
        variants = []
        p = self.w23()
        for pool in p["pools"]:
            pool.pop("writeAttempt")
        variants.append(p)
        p = self.w23()
        p["pools"][0]["writeAttempt"]["sqlstate"] = "42501"
        variants.append(p)
        p = self.w23()
        p["pools"][5]["writeAttempt"]["result"] = "ACCEPTED"
        variants.append(p)
        for i, p in enumerate(variants):
            with self.subTest(i=i):
                self.assertEqual(heavy.validate_db_probe(p, {"mode": "READ_ONLY"}), "DB_NOT_READ_ONLY")
                self.reset_runs("w23-%d" % i)
                rc, svc, _, attempt = self.go(db="READ_ONLY", probe=p)
                self.assertEqual((rc, self.error(attempt)["code"]), (65, "INVALID_RO_PROBE"))
                self.assertFalse(self.driver_called(svc))

    def test_r2_w23_pass_false_or_no_pools_fails(self):
        for patch in ({"pass": False}, {"pools": []}, {"pools": None}):
            p = dict(self.w23(), **patch)
            self.assertEqual(heavy.validate_db_probe(p, {"mode": "READ_ONLY"}), "DB_NOT_READ_ONLY")

    def test_r3_probe_containers_are_labelled_kept_and_counted(self):
        src = inspect.getsource(heavy.DefaultServices.ro_probe)
        self.assertIn("rq.attempt-id=", src)
        self.assertIn("rq.ro-probe=1", src)
        self.assertNotIn("--rm", src)
        count_src = inspect.getsource(heavy.DefaultServices.count_exited_probe_containers)
        self.assertIn("status=exited", count_src)
        self.assertEqual(heavy.RO_PROBE_KEEP_ALERT_N, 50)

    def test_r3_more_than_fifty_exited_probe_containers_alert(self):
        for i, (n, alert) in enumerate(((50, False), (51, True), (OSError("docker ps -a failed"), True))):
            with self.subTest(n=n):
                self.reset_runs("r3-%d" % i)
                before = len(self.heavy_alerts())
                rc, _, _, _ = self.go(db="READ_ONLY", exited_probes=n)
                self.assertEqual(rc, 0)
                new = [a for a in self.heavy_alerts()[before:] if a["code"] == "RQ_RO_PROBE_CONTAINERS"]
                self.assertEqual(bool(new), alert)
        codes = [a["code"] for a in status._alerts(self.conn, self.cfg, self.t0, {})]
        self.assertIn("RQ_RO_PROBE_CONTAINERS", codes)

    def test_r4_live_run_without_pause_file_fails_closed_before_any_child(self):
        rc, svc, _, attempt = self.go(pause=False)
        self.assertEqual((rc, self.error(attempt)), (65, {"class": "D", "code": "INVALID_PAUSE_ENV"}))
        self.assertFalse(self.driver_called(svc))
        self.assertNotIn("gate-start", [e[0] for e in svc.events])

    def test_r4_dry_run_without_pause_file_records_no_pause_file(self):
        rc, _, _, attempt = self.go(pause=False, dry=True)
        self.assertEqual(rc, 0)
        result = json.loads((attempt / "result.json").read_text())
        self.assertEqual((result["status"], result["notes"]), ("DRY_RUN_OK", ["NO_PAUSE_FILE"]))


if __name__ == "__main__":
    unittest.main()
