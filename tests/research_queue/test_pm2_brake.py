"""HK pm2 brake fix (runbook review 11-30 P0-1 / P1-1; ruling HK_AQ_PM2_BRAKE_RULING_20261129 1be51c54; ops-coord 11-29 C1/C2 + brake rule).

- pause-tick on HK runs as root against the research-queue install manifest; every other command keeps the manifest identity.
- The PM2_RESTART brake reads only rq-pm2-snap snapshot files; queue code never runs pm2.
- The snapshot writer never starts a pm2 daemon and never writes anything secret.
A stub `pm2` on PATH records every call; nothing real is touched.
"""
import datetime as dt, json, os, pathlib, re, socket, stat, subprocess, sys, tempfile, time, unittest
from helpers import *  # noqa

AI_HK = ROOT / "deploy" / "research-queue-ai" / "hk"
WRITER = AI_HK / "rq-pm2-snap.py"
SECRET_SK = "sk-" + "Zq9" * 12
SECRET_DB = "postgres://trader:hunter2pw@10.0.0.5:5432/live"
STUB = """#!/bin/sh
d=$(dirname "$0")
echo "PM2_HOME=$PM2_HOME $*" >> "$d/calls"
case "$(cat "$d/mode" 2>/dev/null)" in
  ok) echo "[PM2] banner line"; cat "$d/jlist.json";;
  fail) echo "EROFS: read-only file system, open '$PM2_HOME/x'" >&2; exit 1;;
  banner) echo "[PM2] Spawning PM2 daemon with pm2_home=$PM2_HOME";;
  *) echo "[]";;
esac
"""


def make_stub(d):
    d = pathlib.Path(d)
    d.mkdir(parents=True, exist_ok=True)
    (d / "pm2").write_text(STUB)
    (d / "pm2").chmod(0o755)
    return d


def proc(name, status="online", up_min=600, restarts=0, autorestart=True, cron=None, pm_id=0, extra_env=None):
    env = {"status": status, "pm_uptime": int((time.time() - up_min * 60) * 1000), "restart_time": restarts, "unstable_restarts": 0,
           "autorestart": autorestart, "DEEPSEEK_API_KEY": SECRET_SK, "DATABASE_URL": SECRET_DB, "pm_exec_path": "/srv/app/" + name + ".js",
           "env": {"OPENAI_KEY": SECRET_SK, "DB": SECRET_DB}, "args": ["--db", SECRET_DB]}
    if cron:
        env["cron_restart"] = cron
    env.update(extra_env or {})
    return {"name": name, "pm_id": pm_id, "pid": 4242, "monit": {"memory": 1, "cpu": 0}, "pm2_env": env}


def snap(processes, state="OK", owner="root", age_s=10, now=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    return {"schema": "RQ_PM2_SNAPSHOT_V1", "owner": owner, "pm2Home": "/x", "takenAt": (now - dt.timedelta(seconds=age_s)).isoformat(timespec="seconds"),
            "daemonPid": 7, "state": state, "reason": None, "processes": processes, "writerSha256": "0" * 64}


def row(name, status="online", up_min=600, restarts=0, autorestart=True, cron=False, pm_id=0):
    return {"name": name, "pm_id": pm_id, "status": status, "pm_uptime": int((time.time() - up_min * 60) * 1000), "restart_time": restarts,
            "unstable_restarts": 0, "autorestart": autorestart, "cron": cron}


class WriterNeverSpawns(unittest.TestCase):
    """rq-pm2-snap.py: pm2 is called only for a live daemon of this home and uid; the output is a secret-free projection."""
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="pm2w"))
        self.home = self.tmp / "h"
        self.home.mkdir()
        self.stub = make_stub(self.tmp / "bin")
        self.out = self.tmp / "out.json"
        self.kids = []

    def tearDown(self):
        for k in self.kids:
            k.kill()
            k.wait()

    def daemon(self, title=None):
        k = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)", title or "PM2 v6.0.13: God Daemon (%s)" % self.home])
        self.kids.append(k)
        (self.home / "pm2.pid").write_text(str(k.pid))
        return k

    def sock(self):
        s = socket.socket(socket.AF_UNIX)
        s.bind(str(self.home / "rpc.sock"))
        self.addCleanup(s.close)

    def run_writer(self, mode="ok", procs=None):
        (self.stub / "mode").write_text(mode)
        (self.stub / "jlist.json").write_text(json.dumps(procs if procs is not None else [proc("app")]))
        r = subprocess.run([sys.executable, "-I", str(WRITER), "root", "--pm2-home", str(self.home), "--out", str(self.out)],
                           capture_output=True, text=True, env={"PATH": "%s:/usr/bin:/bin" % self.stub, "HOME": str(self.tmp)})
        doc = json.loads(self.out.read_text()) if self.out.exists() else None
        return r, doc

    def calls(self):
        p = self.stub / "calls"
        return p.read_text().splitlines() if p.exists() else []

    def test_dead_pid_with_stale_socket_never_invokes_pm2(self):
        k = subprocess.Popen([sys.executable, "-c", "pass"])
        k.wait()
        (self.home / "pm2.pid").write_text(str(k.pid))
        self.sock()  # the socket survives a crashed daemon
        r, doc = self.run_writer()
        self.assertEqual(self.calls(), [], "pm2 was invoked for a dead daemon")
        self.assertEqual((doc["state"], doc["reason"]), ("DAEMON_ABSENT", "PID_DEAD"), r.stderr)
        self.assertEqual(r.returncode, 0)

    def test_absent_pid_file_wrong_cmdline_or_no_socket_never_invokes_pm2(self):
        self.sock()
        r, doc = self.run_writer()
        self.assertEqual((doc["state"], doc["reason"]), ("DAEMON_ABSENT", "PID_FILE_ABSENT"))
        self.daemon(title="node something-else")
        r, doc = self.run_writer()
        self.assertEqual((doc["state"], doc["reason"]), ("DAEMON_ABSENT", "PID_NOT_PM2_OF_THIS_HOME"))
        self.daemon(title="PM2 v6.0.13: God Daemon (/some/other/.pm2)")
        r, doc = self.run_writer()
        self.assertEqual(doc["reason"], "PID_NOT_PM2_OF_THIS_HOME")
        (self.home / "rpc.sock").unlink()
        self.daemon()
        r, doc = self.run_writer()
        self.assertEqual((doc["state"], doc["reason"]), ("DAEMON_ABSENT", "RPC_SOCK_ABSENT"))
        self.assertEqual(self.calls(), [])

    def test_daemon_of_another_uid_is_not_queried(self):
        me = os.geteuid()
        for p in pathlib.Path("/proc").iterdir():
            if p.name.isdigit() and int(p.name) > 1:
                try:
                    if p.stat().st_uid != me:
                        other = int(p.name)
                        break
                except OSError:
                    continue
        else:
            self.skipTest("no process of another uid visible")
        self.sock()
        (self.home / "pm2.pid").write_text(str(other))
        r, doc = self.run_writer()
        self.assertEqual(doc["state"], "DAEMON_ABSENT")
        self.assertIn(doc["reason"], ("DAEMON_NOT_OURS", "PID_NOT_PM2_OF_THIS_HOME", "PID_DEAD"))
        self.assertEqual(self.calls(), [])

    def test_live_daemon_projection_has_no_secret_and_only_allowed_fields(self):
        self.daemon()
        self.sock()
        procs = [proc("trader", restarts=3, pm_id=0), proc("job", status="stopped", autorestart=False, cron="*/5 * * * *", pm_id=1)]
        r, doc = self.run_writer(procs=procs)
        self.assertEqual(doc["state"], "OK", r.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertIn("PM2_HOME=%s jlist" % self.home, self.calls()[0])
        text = self.out.read_text()
        for bad in (SECRET_SK, SECRET_DB, "hunter2", "*/5", "/srv/app", "DEEPSEEK", "DATABASE_URL", "pm2_env", "--db"):
            self.assertNotIn(bad, text)
        self.assertEqual(set(doc), {"schema", "owner", "pm2Home", "takenAt", "daemonPid", "state", "reason", "processes", "writerSha256"})
        self.assertEqual([set(p) for p in doc["processes"]], [{"name", "pm_id", "status", "pm_uptime", "restart_time", "unstable_restarts", "autorestart", "cron"}] * 2)
        self.assertEqual([(p["name"], p["status"], p["restart_time"], p["autorestart"], p["cron"]) for p in doc["processes"]],
                         [("trader", "online", 3, True, False), ("job", "stopped", 0, False, True)])
        self.assertEqual(stat.S_IMODE(self.out.stat().st_mode), 0o644)

    def test_pm2_client_failure_writes_error_and_brake_reads_unknown(self):
        self.daemon()
        self.sock()
        for mode in ("fail", "banner"):
            r, doc = self.run_writer(mode=mode)
            self.assertEqual(doc["state"], "ERROR", mode)
            self.assertEqual(r.returncode, 2, mode)  # not a silent success: systemd records the failed run
            self.assertIn("state=ERROR", r.stderr)
            self.assertEqual(doc["processes"], [])
            self.assertIsNone(pause.pm2_brake([self.out], {}, core.now_cst())[0])


class BrakeReadsSnapshot(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="pm2b"))

    def put(self, doc, name="root.json"):
        p = self.tmp / name
        p.write_text(doc if isinstance(doc, str) else json.dumps(doc))
        return p

    def brake(self, rows, seen=None, **kw):
        return pause.pm2_brake([self.put(snap(rows, **kw))], {} if seen is None else seen, core.now_cst())

    def test_missing_stale_absent_error_malformed_are_unknown(self):
        ok = self.put(snap([row("a")]), "ok.json")
        cases = {"missing": self.tmp / "nope.json", "stale": self.put(snap([row("a")], age_s=181), "stale.json"),
                 "future": self.put(snap([row("a")], age_s=-120), "future.json"),
                 "absent": self.put(snap([], state="DAEMON_ABSENT"), "absent.json"), "error": self.put(snap([], state="ERROR"), "error.json"),
                 "malformed": self.put("{not json", "bad.json"), "schema": self.put(dict(snap([]), schema="X"), "schema.json"),
                 "no_taken": self.put({k: v for k, v in snap([]).items() if k != "takenAt"}, "nt.json")}
        for name, p in cases.items():
            self.assertIsNone(pause.pm2_brake([ok, p], {}, core.now_cst())[0], name)
        self.assertIs(pause.pm2_brake([ok], {}, core.now_cst())[0], False)

    def test_unknown_closes_claims_through_procsensors(self):
        cfg = type("C", (), {"pm2_snapshot_paths": [str(self.tmp / "nope.json")]})()
        b = pause.evaluate_brakes("HK", pause.ProcSensors(cfg), {}, core.now_cst())
        self.assertEqual(b["PM2_RESTART"], "UNKNOWN")
        r = {"io_class": "NONE", "weight_class": "W0"}
        self.assertEqual(pause.pause_reason("HK", r, at(12, 0), [], {"PM2_RESTART": "UNKNOWN"}, claim=True), "BRAKE:PM2_RESTART")

    def test_jobs_and_stopped_daemons_do_not_trip(self):
        for rows, what in (([row("j", "stopped", autorestart=False, cron=True)], "stopped cron job"),
                           ([row("j", "online", up_min=1, autorestart=False, cron=True)], "just-ran cron job"),
                           ([row("j", "stopped", up_min=1, autorestart=False, cron=True)], "just-finished cron job"),
                           ([row("d", "stopped", up_min=1, autorestart=True)], "stopped daemon")):
            self.assertEqual(self.brake(rows)[0], False, what)

    def test_daemon_trips_on_status_uptime_and_restart(self):
        for st in ("errored", "launching", "stopping", "waiting restart", "one-launch-status"):
            v, why = self.brake([row("d", st)])
            self.assertIs(v, True, st)
        v, why = self.brake([row("d", "online", up_min=5)])
        self.assertEqual((v, why), (True, ["root:d:UPTIME_UNDER_10MIN"]))
        seen = {}
        self.assertIs(self.brake([row("d", restarts=7)], seen)[0], False)  # first tick: no previous restart_time, rule not applied
        v, why = self.brake([row("d", restarts=8)], seen)
        self.assertEqual((v, why), (True, ["root:d:RESTART_TIME_ROSE"]))
        self.assertIs(self.brake([row("d", restarts=8)], seen)[0], False)
        self.assertIs(self.brake([row("j", "stopped", restarts=9, autorestart=False, cron=True)], {"root/0/j": {"restart_time": 3, "autorestart": False, "cron": True}})[0], False)

    def test_unparseable_status_trips_even_for_a_job(self):
        for bad in (None, "", 5):
            r = row("j", autorestart=False, cron=True)
            r["status"] = bad
            self.assertIs(self.brake([r])[0], True, repr(bad))
        r = row("d")
        del r["status"]
        self.assertIs(self.brake([r])[0], True)
        self.assertIs(self.brake(["junk"])[0], True)

    def test_reshaping_a_daemon_into_a_job_trips_once(self):
        seen = {}
        self.assertIs(self.brake([row("d", "stopped")], seen)[0], False)
        v, why = self.brake([row("d", "stopped", autorestart=False, cron=True)], seen)
        self.assertIs(v, True)
        self.assertIn("root:d:AUTORESTART_FLIPPED_OFF", why)
        self.assertIn("root:d:CRON_FLIPPED_ON", why)
        self.assertIs(self.brake([row("d", "stopped", autorestart=False, cron=True)], seen)[0], False)  # once
        seen = {}
        self.brake([row("d", "stopped", autorestart=False, cron=False)], seen)
        self.assertEqual(self.brake([row("d", "stopped", autorestart=False, cron=True)], seen), (True, ["root:d:CRON_FLIPPED_ON"]))

    def test_daemon_reappearing_as_job_with_new_pm_id_trips(self):
        # PR195 review P2-2: pm2 delete + start --cron --no-autorestart gives a new pm_id; the name history still catches it
        seen = {}
        self.assertIs(self.brake([row("d", "online", pm_id=3)], seen)[0], False)
        v, why = self.brake([row("d", "stopped", autorestart=False, cron=True, pm_id=9)], seen)
        self.assertEqual((v, why), (True, ["root:d:RESHAPED_TO_JOB"]))
        self.assertIs(self.brake([row("d", "stopped", autorestart=False, cron=True, pm_id=9)], seen)[0], False)  # once
        seen = {}
        self.brake([row("j", "stopped", autorestart=False, cron=True, pm_id=4)], seen)
        self.assertIs(self.brake([row("j", "stopped", autorestart=False, cron=True, pm_id=5)], seen)[0], False)  # a job stays a job
        seen = {}
        self.brake([row("d", "online", pm_id=3)], seen)
        self.assertIs(pause.pm2_brake([self.put(snap([row("d", "stopped", autorestart=False, cron=True, pm_id=9)], owner="admin"))], seen, core.now_cst())[0], False)  # other owner

    def test_current_hk_picture_is_clear(self):
        """HK 2026-11-29 22:3x CST: /root/.pm2 15 online (old), 27 stopped cron jobs (6 just ran), 1 stopped daemon; /home/admin/.pm2 empty."""
        rows = [row("d%d" % i, "online", up_min=3000, restarts=i, pm_id=i) for i in range(15)]
        rows += [row("j%d" % i, "stopped", up_min=(1 if i < 6 else 300), autorestart=False, cron=True, pm_id=100 + i) for i in range(27)]
        rows += [row("crypto-momentum-pullback-paper", "stopped", up_min=9000, autorestart=True, pm_id=200)]
        paths = [self.put(snap(rows), "root.json"), self.put(snap([], owner="admin"), "admin.json")]
        seen = {}
        self.assertEqual(pause.pm2_brake(paths, seen, core.now_cst()), (False, []))
        self.assertEqual(pause.pm2_brake(paths, seen, core.now_cst()), (False, []))  # second tick with a baseline


class QueueCodeNeverRunsPm2(unittest.TestCase):
    def test_static_no_pm2_exec_in_code_run_by_queue_users(self):
        files = sorted((ROOT / "services/research-queue/rq").glob("*.py")) + sorted((ROOT / "services/research-queue-agent").glob("*.js"))
        files += sorted((ROOT / "services/rq-deepseek-gateway").glob("*.py")) + sorted(AI_HK.glob("*.sh")) + sorted((ROOT / "deploy/research-queue/hk").iterdir())
        files += [AI_HK / n for n in ("rq-agent.service", "rq-deepseek-gateway.service")]
        lit = re.compile(r"""["'](?:[^"'\s]*/)?pm2["']""")
        word = re.compile(r"(?:^|[\s;&|`(=])(?:[\w./-]*/)?pm2(?:\s|$)")
        for f in files:
            for n, line in enumerate(f.read_text().splitlines(), 1):
                code = line.split("#", 1)[0] if f.suffix in (".py", ".sh", ".service", ".timer", ".conf", "") else line.split("//", 1)[0]
                if f.name == "pause.py" and line.startswith("NEVER_TOUCH = ("):
                    continue  # the documented never-touch list, not an exec
                self.assertNotIn("jlist", code, "%s:%d" % (f, n))
                self.assertIsNone(lit.search(code), "%s:%d %s" % (f, n, line))
                if f.suffix not in (".py", ".js"):
                    self.assertIsNone(word.search(code), "%s:%d %s" % (f, n, line))
        self.assertIn('"pm2"', (ROOT / "services/research-queue/rq/pause.py").read_text().split("NEVER_TOUCH = (", 1)[1].split(")", 1)[0])

    def test_hk_brakes_and_pause_tick_do_not_call_a_stub_pm2(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="pm2n"))
        stub = make_stub(tmp / "bin")
        old = os.environ["PATH"]
        os.environ["PATH"] = "%s:%s" % (stub, old)
        try:
            cfg = config.Config(host="HK", root=tmp / "q", pm2_snapshot_paths=[str(tmp / "nope.json")])
            pause.evaluate_brakes("HK", pause.ProcSensors(cfg), {}, core.now_cst())
            p = tmp / "rq.json"
            p.write_text(json.dumps({"host": "HK", "root": str(tmp / "q"), "pm2_snapshot_paths": [str(tmp / "nope.json")]}))
            env = dict(os.environ, PYTHONPATH=str(ROOT / "services/research-queue"))
            r = subprocess.run([sys.executable, "-m", "rq", "--config", str(p), "pause-tick"], capture_output=True, text=True, env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(json.loads(r.stdout)["brakes"]["PM2_RESTART"], "UNKNOWN")
        finally:
            os.environ["PATH"] = old
        self.assertFalse((stub / "calls").exists(), "queue code invoked pm2")


class PauseTickRunsAsRootOnHK(unittest.TestCase):
    """P0-1: the HK install manifest is research-queue's; the root pause-tick must pass, nothing else may run as root."""
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="pm2e"))

    def cfg(self, host):
        p = self.tmp / ("%s.json" % host)
        c = {"host": host, "root": str(self.tmp / host), "pm2_snapshot_paths": [str(self.tmp / "nope.json")]}
        p.write_text(json.dumps(c))
        m = self.rq(p, "env-manifest", "research-queue", "/var/lib/research-queue")
        self.assertEqual(m.returncode, 0, m.stderr)
        man = json.loads(m.stdout)
        self.assertEqual((man["user"], man["home"]), ("research-queue", "/var/lib/research-queue"))
        (self.tmp / ("%s-manifest.json" % host)).write_text(m.stdout)
        c["install_manifest"] = str(self.tmp / ("%s-manifest.json" % host))
        p.write_text(json.dumps(c))
        return p

    def rq(self, p, cmd, user, home, *extra):
        env = {"PATH": "/usr/bin:/bin", "PYTHONPATH": str(ROOT / "services/research-queue"), "LOGNAME": user, "USER": user, "HOME": home}
        return subprocess.run([sys.executable, "-m", "rq", "--config", str(p), cmd] + list(extra), capture_output=True, text=True, env=env)

    def test_hk_pause_tick_as_root_passes_the_research_queue_manifest(self):
        p = self.cfg("HK")
        r = self.rq(p, "pause-tick", "root", "/root")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("ENV_MISMATCH", r.stderr)

    def test_other_commands_as_root_are_still_refused(self):
        p = self.cfg("HK")
        for cmd, extra in (("producer-tick", ()), ("consumer-run", ("--once",)), ("heavy-run", ("0" * 64, "--dry"))):
            r = self.rq(p, cmd, "root", "/root", *extra)
            self.assertEqual(r.returncode, 78, "%s %s" % (cmd, r.stderr))
            self.assertIn("user: manifest 'research-queue' != actual 'root'", r.stderr)
        r = self.rq(p, "pause-tick", "research-queue", "/var/lib/research-queue")  # HK pause is root only
        self.assertEqual(r.returncode, 78, r.stderr)
        self.assertEqual(self.rq(p, "pause-tick", "root", "/var/lib/research-queue").returncode, 78)  # home is checked too

    def test_linux_pause_tick_keeps_the_manifest_identity(self):
        # evaluated in-process: a LINUX pause-tick CLI run would talk to the test host's docker
        cfg = config.Config(host="LINUX", root=self.tmp / "L")
        m = config.build_manifest(cfg)
        self.assertEqual(config.verify_environment(m, cfg, command="pause-tick"), [])
        rooted = dict(m, user="root", home="/root")
        if (m["user"], m["home"]) != ("root", "/root"):
            self.assertTrue(any(e.startswith("user:") for e in config.verify_environment(rooted, cfg, command="pause-tick")))
        hk = config.Config(host="HK", root=self.tmp / "H")
        self.assertEqual(config.verify_environment(rooted, hk, command="producer-tick") == [], (m["user"], m["home"]) == ("root", "/root"))


class SnapshotUnits(unittest.TestCase):
    def unit(self, rel):
        out, cur = {}, None
        for line in (AI_HK / rel).read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("["):
                cur = line
                continue
            k, _, v = line.partition("=")
            out.setdefault((cur, k), []).append(v)
        return out

    def test_template_hardening(self):
        u = self.unit("rq-pm2-snap@.service")
        exp = {"Type": "oneshot", "User": "%i", "ProtectSystem": "strict", "ProtectHome": "read-only", "PrivateNetwork": "yes",
               "IPAddressDeny": "any", "NoNewPrivileges": "yes", "RuntimeDirectory": "rq-pm2-%i", "RuntimeDirectoryMode": "0755",
               "RuntimeDirectoryPreserve": "yes", "ReadWritePaths": "-/run/rq-pm2-%i", "CapabilityBoundingSet": "", "RestrictAddressFamilies": "AF_UNIX",
               "ExecStart": "/usr/bin/python3 -I /opt/research-queue/current/deploy/research-queue-ai/hk/rq-pm2-snap.py %i"}
        for k, v in exp.items():
            self.assertEqual(u[("[Service]", k)], [v], k)
        self.assertNotIn(("[Service]", "KillMode"), u)  # default control-group: nothing outlives the oneshot
        t = self.unit("rq-pm2-snap@.timer")
        self.assertEqual((t[("[Timer]", "OnCalendar")], t[("[Timer]", "AccuracySec")]), (["*-*-* *:*:30"], ["5s"]))
        d = self.unit("rq-pm2-snap@admin.service.d/10-root-owned-daemon.conf")
        # PR195 review P2-1: the minimum is group search on /home/admin (0750 admin:admin); no capability, the template's empty set stands
        self.assertEqual(d, {("[Service]", "User"): ["root"], ("[Service]", "SupplementaryGroups"): ["admin"]})
        self.assertIn("pid 3489605", (AI_HK / "rq-pm2-snap@admin.service.d/10-root-owned-daemon.conf").read_text())

    def test_template_protects_api_filesystems(self):
        # PR195 review P1-2: as uid 0, ProtectSystem=strict alone leaves /proc/sys, /sys (cgroupfs) and /dev writable
        u = self.unit("rq-pm2-snap@.service")
        for k in ("ProtectKernelTunables", "ProtectControlGroups", "PrivateDevices"):
            self.assertEqual(u.get(("[Service]", k)), ["yes"], k)

    def test_pause_unit_stays_root_and_reads_no_pm2_home(self):
        s = (ROOT / "deploy/research-queue/hk/rq-pause.service").read_text()
        self.assertNotRegex(s, r"(?m)^User=")
        self.assertIn("ProtectHome=yes", s)

    def test_deploy_sha_table_lists_the_new_files(self):
        import hashlib
        doc = (ROOT / "deploy/research-queue/DEPLOY.md").read_text()
        for rel in ("rq-pm2-snap.py", "rq-pm2-snap@.service", "rq-pm2-snap@.timer", "rq-pm2-snap@admin.service.d/10-root-owned-daemon.conf"):
            self.assertIn(hashlib.sha256((AI_HK / rel).read_bytes()).hexdigest(), doc, rel)


if __name__ == "__main__":
    unittest.main()
