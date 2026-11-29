#!/usr/bin/env python3
"""Red-first tests for the #122 Phase-2 prerequisites (findings 3, 4, 5, 6, 7 and
the recovery-count confirmation for findings 1-3 of the 11-29 Phase-1 verdict).

Linux only.  Engine classes use the installed V13 engine in a private temp state
(no egress: --dry-run, private paths).  Nothing touches launchd, ~/.config, real
state or credentials.
"""
import base64
import hashlib
import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from datetime import datetime, timedelta, timezone

ROOT = pathlib.Path(__file__).resolve().parent
IS_LINUX = sys.platform.startswith("linux")
V13_ALERTS = pathlib.Path("/opt/kayla-ops/current/alerts")
V13_RULES = pathlib.Path("/opt/kayla-ops/config/current/rules.json")
V13_PROBE = pathlib.Path("/opt/kayla-ops/current/five-machine/probe.py")
BUDGET = ROOT / "RESOURCE_BUDGET_V1.json"
BUDGET_SHA = "619b3d9d30203d23dbdfb12111a9629b4c1e11cc0130214a208b9e5cbe702981"
MARKER = "KNOWN:OWNER_DEFERRED_REMOTE_LOGIN"
BASH = os.environ.get("Q137_TEST_BASH", "/bin/bash")


def load(name, filename, base=ROOT):
    spec = importlib.util.spec_from_file_location(name, base / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def iso(when):
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


def private_dir(parent):
    return pathlib.Path(tempfile.mkdtemp(dir=parent))


def machines_down():
    return {name: {"data": None, "error": "x"} for name in ("mac", "linux", "oldmbp", "hk")}


class TempCase(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.td.name)
        os.chmod(self.root, 0o700)

    def tearDown(self):
        self.td.cleanup()


# ---------------------------------------------------------------- finding 4
@unittest.skipUnless(V13_PROBE.is_file(), "installed V13 probe required")
class BudgetFileTest(TempCase):
    def probe(self):
        return load("v13_probe_for_budget", "probe.py", V13_PROBE.parent)

    def test_reviewed_copy_is_the_exact_file_the_probe_pins(self):
        self.assertTrue(BUDGET.is_file(), "RESOURCE_BUDGET_V1.json is not shipped in the deploy dir")
        self.assertEqual(hashlib.sha256(BUDGET.read_bytes()).hexdigest(), BUDGET_SHA)
        self.assertEqual(self.probe().BUDGET_SHA256, BUDGET_SHA)

    def test_probe_accepts_the_reviewed_copy_with_no_budget_flag(self):
        probe = self.probe()
        thresholds, info = probe.load_budget(str(BUDGET), BUDGET_SHA)
        self.assertEqual((info["valid"], info["invalid"]), (True, None))
        self.assertEqual(info["looserIgnored"], [])
        self.assertEqual(info["rowsApplied"] and len(info["rowsApplied"]) > 3, True)
        flags = probe.compute_flags(
            machines_down(), thresholds, info["invalid"])
        self.assertFalse([f for f in flags if f.startswith("BUDGET_FILE_INVALID")])

    def test_root_cause_probe_path_on_the_linux_release_layout(self):
        """The probe looks two levels above its directory: /opt/kayla-ops on Linux."""
        self.assertEqual(self.probe().BUDGET_PATH, "/opt/kayla-ops/RESOURCE_BUDGET_V1.json")

    def test_absent_file_is_still_a_live_alert(self):
        probe = self.probe()
        _, info = probe.load_budget(str(self.root / "absent.json"), BUDGET_SHA)
        self.assertEqual(info["invalid"], "missing")
        flags = probe.compute_flags(
            machines_down(), probe.DEFAULTS, info["invalid"])
        self.assertIn("BUDGET_FILE_INVALID:missing", flags)


class OwnerRootScriptTest(TempCase):
    SCRIPT = ROOT / "q122-phase2-owner-root.sh"

    def layout(self):
        prefix = self.root / "prefix"
        release = prefix / "opt/kayla-ops/releases/release-x"
        (release / "alerts").mkdir(parents=True)
        os.symlink("releases/release-x", prefix / "opt/kayla-ops/current")
        return prefix, release

    def run_script(self, prefix, qrp=ROOT.parent.parent.parent, extra=None):
        env = dict(os.environ, Q122_ROOT_PREFIX=str(prefix), Q122_ALLOW_NONROOT="1",
                   Q122_STATUS_MIRROR="/mirror", **(extra or {}))
        return subprocess.run([BASH, str(self.SCRIPT), str(qrp)], env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=60)

    def test_installs_budget_and_two_links_create_only_and_is_idempotent(self):
        prefix, release = self.layout()
        result = self.run_script(prefix)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Q122_PHASE2_OWNER_ROOT_OK", result.stdout)
        dest = prefix / "opt/kayla-ops/RESOURCE_BUDGET_V1.json"
        self.assertEqual(hashlib.sha256(dest.read_bytes()).hexdigest(), BUDGET_SHA)
        self.assertEqual(os.stat(dest).st_mode & 0o777, 0o444)
        self.assertEqual(os.readlink(release / "tun-probe-status.json"), "/mirror/tun-probe-status.json")
        self.assertEqual(os.readlink(release / "hk-mysql-backup-status.json"), "/mirror/hk-mysql-backup-status.json")
        self.assertFalse((prefix / "Users").exists(), "nothing may be created on the Mac path")
        self.assertEqual(sorted(p.name for p in (prefix / "opt/kayla-ops").iterdir()),
                         ["RESOURCE_BUDGET_V1.json", "current", "releases"])
        again = self.run_script(prefix)
        self.assertEqual(again.returncode, 0, again.stderr)

    def test_alerts_inventory_dir_is_untouched(self):
        prefix, release = self.layout()
        self.assertEqual(self.run_script(prefix).returncode, 0)
        self.assertEqual(list((release / "alerts").iterdir()), [])

    def test_refusals(self):
        prefix, release = self.layout()
        env = dict(os.environ)
        no_seam = subprocess.run([BASH, str(self.SCRIPT), str(ROOT.parent.parent.parent)],
                                 env=dict(env, Q122_ROOT_PREFIX=str(prefix)), capture_output=True,
                                 text=True, stdin=subprocess.DEVNULL)
        self.assertIn("Q122_OWNER_ROOT_REFUSED:NOT_ROOT", no_seam.stderr)
        dest = prefix / "opt/kayla-ops/RESOURCE_BUDGET_V1.json"
        dest.write_text("different")
        self.assertIn("BUDGET_DEST_DIFFERS", self.run_script(prefix).stderr)
        self.assertEqual(dest.read_text(), "different")
        dest.unlink()
        (release / "tun-probe-status.json").write_text("occupied")
        self.assertIn("LINK_PATH_OCCUPIED", self.run_script(prefix).stderr)
        self.assertEqual((release / "tun-probe-status.json").read_text(), "occupied")

    def test_source_with_wrong_sha_is_refused(self):
        prefix, _ = self.layout()
        qrp = self.root / "qrp"
        target = qrp / "deploy/research-queue/linux"
        target.mkdir(parents=True)
        (target / "RESOURCE_BUDGET_V1.json").write_text(BUDGET.read_text() + " ")
        self.assertIn("BUDGET_SOURCE_SHA", self.run_script(prefix, qrp=qrp).stderr)
        self.assertFalse((prefix / "opt/kayla-ops/RESOURCE_BUDGET_V1.json").exists())


# --------------------------------------------------------- findings 6 and 7
NOW = datetime(2026, 11, 30, 4, 0, tzinfo=timezone.utc)


def tun_doc(at):
    return {"at": iso(at), "state": "OK", "since": "2026-11-03T11:09:06Z", "raw": "OK"}


def hk_doc(at):
    return {"at": iso(at), "day": "2026-11-30", "status": "OK", "file": "x", "bytes": 1, "tables": 75}


def projection_doc(generated, fx=True):
    inputs = [{"seriesId": "USDCNH_FXCM", "freshness": "FRESH"}] if fx else [{"seriesId": "OTHER"}]
    return {"schemaVersion": "CYCLE_READINGS_PROJECTION_V1", "generatedAt": iso(generated), "inputs": inputs}


def envelope(files, pushed=NOW):
    return json.dumps({"schema": "Q137_MAC_STATUS_PUSH_V1", "pushedAt": iso(pushed), "files": {
        name: {"sha256": hashlib.sha256(raw).hexdigest(), "b64": base64.b64encode(raw).decode()}
        for name, raw in files.items()}}).encode()


def raw(doc):
    return (json.dumps(doc, sort_keys=True) + "\n").encode()


class StatusReceiveTest(TempCase):
    PROJ_NAME = "CYCLE_READINGS_PROJECTION_2026-11-30.json"

    def setUp(self):
        super().setUp()
        self.transport = load("q137_transport_status", "q137-transport.py")
        self.mirror = self.root / "mirror"

    def files(self, at=NOW, proj=True):
        out = {"tun-probe-status.json": raw(tun_doc(at)), "hk-mysql-backup-status.json": raw(hk_doc(at))}
        if proj:
            out[self.PROJ_NAME] = raw(projection_doc(at))
        return out

    def receive(self, files, now=NOW, pushed=None):
        return self.transport.receive_status(envelope(files, pushed or now), str(self.mirror), now)

    def test_installs_all_members_0600_in_a_0700_mirror(self):
        result = self.receive(self.files())
        self.assertEqual(result, "STATUS_RECEIVED %s=INSTALLED hk-mysql-backup-status.json=INSTALLED "
                          "tun-probe-status.json=INSTALLED" % self.PROJ_NAME)
        self.assertEqual(os.stat(self.mirror).st_mode & 0o777, 0o700)
        for rel in ("tun-probe-status.json", "hk-mysql-backup-status.json", "cycle-readings/" + self.PROJ_NAME):
            self.assertEqual(os.stat(self.mirror / rel).st_mode & 0o777, 0o600, rel)
        self.assertEqual(sorted(os.listdir(self.mirror)),
                         ["cycle-readings", "hk-mysql-backup-status.json", "tun-probe-status.json"])

    def test_repeat_is_unchanged_and_newer_replaces_atomically(self):
        self.receive(self.files())
        self.assertIn("tun-probe-status.json=UNCHANGED", self.receive(self.files()))
        later = NOW + timedelta(minutes=5)
        result = self.receive(self.files(at=later, proj=False), now=later)
        self.assertEqual(result, "STATUS_RECEIVED hk-mysql-backup-status.json=INSTALLED tun-probe-status.json=INSTALLED")
        self.assertEqual(json.loads((self.mirror / "tun-probe-status.json").read_text())["at"], iso(later))
        self.assertEqual([n for n in os.listdir(self.mirror) if n.startswith(".")], [])

    def test_older_than_mirror_refused_and_mirror_kept(self):
        later = NOW + timedelta(minutes=5)
        self.receive(self.files(at=later, proj=False), now=later)
        with self.assertRaisesRegex(ValueError, "^STATUS_OLDER_THAN_MIRROR:"):
            self.receive(self.files(at=NOW, proj=False), now=later)
        self.assertEqual(json.loads((self.mirror / "tun-probe-status.json").read_text())["at"], iso(later))

    def test_any_invalid_member_installs_nothing(self):
        bad = self.files()
        bad["tun-probe-status.json"] = raw({"at": iso(NOW)})  # no state
        with self.assertRaisesRegex(ValueError, "STATUS_DOC_INVALID"):
            self.receive(bad)
        self.assertFalse(self.mirror.exists() and any(self.mirror.iterdir()))

    def test_refusals(self):
        good = self.files()
        cases = {
            "STATUS_NAME_REFUSED": {"evil.json": raw({"a": 1})},
            "STATUS_TIME_INVALID": {"tun-probe-status.json": raw(tun_doc(NOW + timedelta(hours=1)))},
            "STATUS_DOC_INVALID": {"hk-mysql-backup-status.json": raw([1])},
        }
        for code, members in cases.items():
            with self.assertRaisesRegex(ValueError, code):
                self.receive(members)
        env = json.loads(envelope(good))
        env["files"]["tun-probe-status.json"]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "STATUS_SHA_MISMATCH"):
            self.transport.receive_status(json.dumps(env).encode(), str(self.mirror), NOW)
        env = json.loads(envelope(good))
        env["files"]["tun-probe-status.json"]["b64"] = "!!!"
        with self.assertRaisesRegex(ValueError, "STATUS_MEMBER_INVALID"):
            self.transport.receive_status(json.dumps(env).encode(), str(self.mirror), NOW)
        with self.assertRaisesRegex(ValueError, "STATUS_ENVELOPE_TIME_INVALID|STATUS_ENVELOPE_STALE"):
            self.receive(good, pushed=NOW - timedelta(minutes=10))
        with self.assertRaisesRegex(ValueError, "STATUS_ENVELOPE_INVALID"):
            self.transport.receive_status(json.dumps({"schema": "x"}).encode(), str(self.mirror), NOW)
        with self.assertRaisesRegex(ValueError, "STATUS_ENVELOPE_DUPLICATE_KEY"):
            self.transport.receive_status(b'{"schema":"a","schema":"b"}', str(self.mirror), NOW)

    def test_symlink_in_mirror_refused(self):
        self.mirror.mkdir(mode=0o700)
        (self.root / "elsewhere").write_text("x")
        os.symlink(self.root / "elsewhere", self.mirror / "tun-probe-status.json")
        with self.assertRaisesRegex(ValueError, "STATUS_MIRROR_MEMBER_INVALID"):
            self.receive(self.files(proj=False))
        self.assertEqual((self.root / "elsewhere").read_text(), "x")

    def test_cli_stdin_and_exit_codes(self):
        cmd = [sys.executable, "-I", str(ROOT / "q137-transport.py"), "receive-status", str(self.mirror)]
        now = datetime.now(timezone.utc)
        ok = subprocess.run(cmd, input=envelope(self.files(at=now), pushed=now), capture_output=True)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertIn(b"STATUS_RECEIVED", ok.stdout)
        bad = subprocess.run(cmd, input=b"{}", capture_output=True)
        self.assertEqual(bad.returncode, 1)
        self.assertIn(b"STATUS_ENVELOPE_INVALID", bad.stderr)


class StatusFreshTest(TempCase):
    """The Phase-2 gate reads through the exact paths the installed rules resolve."""

    def setUp(self):
        super().setUp()
        self.transport = load("q137_transport_fresh", "q137-transport.py")
        self.mirror = self.root / "mirror"
        self.release = self.root / "release"
        self.release.mkdir()
        self.proj_link = self.root / "ashare_v6"

    def install(self, tun_at=NOW, hk_at=NOW, proj_at=NOW, fx=True):
        files = {"tun-probe-status.json": raw(tun_doc(tun_at)), "hk-mysql-backup-status.json": raw(hk_doc(hk_at)),
                 "CYCLE_READINGS_PROJECTION_2026-11-30.json": raw(projection_doc(proj_at, fx))}
        self.transport.receive_status(envelope(files), str(self.mirror), NOW)
        for name in ("tun-probe-status.json", "hk-mysql-backup-status.json"):
            if not (self.release / name).is_symlink():
                os.symlink(self.mirror / name, self.release / name)
        if not self.proj_link.is_symlink():
            os.symlink(self.mirror / "cycle-readings", self.proj_link)

    def fresh(self, now=NOW):
        return self.transport.status_fresh(str(self.release / "tun-probe-status.json"),
                                           str(self.release / "hk-mysql-backup-status.json"),
                                           str(self.proj_link), now)

    def test_fresh_through_symlinks(self):
        self.install()
        self.assertEqual(self.fresh(NOW + timedelta(minutes=4)),
                         "STATUS_FRESH tun-probe=age_s:240 hk-mysql-backup=age_s:240 cycle-readings=age_s:240")

    def test_each_input_goes_stale_distinctly(self):
        self.install(tun_at=NOW - timedelta(minutes=21), hk_at=NOW, proj_at=NOW)
        with self.assertRaisesRegex(ValueError, "^STATUS_NOT_FRESH:tun-probe:"):
            self.fresh()
        self.td.cleanup(); self.setUp()
        self.install(hk_at=NOW - timedelta(hours=28))
        with self.assertRaisesRegex(ValueError, "^STATUS_NOT_FRESH:hk-mysql-backup:"):
            self.fresh()
        self.td.cleanup(); self.setUp()
        self.install(proj_at=NOW - timedelta(hours=49))
        with self.assertRaisesRegex(ValueError, "^STATUS_NOT_FRESH:cycle-readings:age_s="):
            self.fresh()

    def test_missing_unreadable_and_no_fx_are_not_fresh(self):
        with self.assertRaisesRegex(ValueError, "STATUS_UNREADABLE"):
            self.fresh()
        self.install(fx=False)
        with self.assertRaisesRegex(ValueError, "USDCNH_INPUT_MISSING"):
            self.fresh()
        empty = self.root / "empty"
        empty.mkdir()
        with self.assertRaisesRegex(ValueError, "RAW_PROJECTION_MISSING"):
            self.transport.status_fresh(str(self.release / "tun-probe-status.json"),
                                        str(self.release / "hk-mysql-backup-status.json"), str(empty), NOW)

    def test_the_default_paths_are_the_installed_rule_paths(self):
        """Pinned to rules.json so the gate cannot pass on a path the rules never read."""
        t = self.transport
        self.assertEqual((t.RULE_TUN, t.RULE_HK, t.RULE_PROJECTION_DIR, t.TUN_MAX_MINUTES, t.HK_MAX_HOURS),
                         ("/opt/kayla-ops/current/tun-probe-status.json",
                          "/opt/kayla-ops/current/hk-mysql-backup-status.json",
                          "/home/kayla/.local/state/q137-mac-status/cycle-readings", 20, 27))
        if V13_RULES.is_file():
            rules = json.loads(V13_RULES.read_text())
            self.assertEqual(rules["sources"]["tun-probe"]["path"], "../tun-probe-status.json")
            self.assertEqual(rules["sources"]["tun-probe"]["staleMinutes"], t.TUN_MAX_MINUTES)
            self.assertEqual(rules["sources"]["hk-mysql-backup"]["path"], "../hk-mysql-backup-status.json")
            self.assertEqual(rules["sources"]["hk-mysql-backup"]["maxAgeHours"], t.HK_MAX_HOURS)


class MacPushStatusTest(TempCase):
    """Mac script -> fake ssh -> real receiver."""
    MAC = ROOT.parent / "mac" / "q137-mac-snapshot.sh"

    def setUp(self):
        super().setUp()
        self.src = self.root / "ops"
        self.proj = self.root / "proj"
        self.mirror = self.root / "mirror"
        for d in (self.src, self.proj):
            d.mkdir(mode=0o700)
        bindir = self.root / "bin"
        bindir.mkdir()
        ssh = bindir / "ssh"
        ssh.write_text('#!/bin/sh\nwhile test $# -gt 1; do case "$1" in\n  -n) shift ;;\n'
                       '  -o|-i) shift 2 ;;\n  *) shift; break ;;\nesac; done\nexec /bin/sh -c "$1"\n')
        ssh.chmod(0o755)
        self.env = dict(os.environ, Q137_SSH=str(ssh), Q137_PYTHON=sys.executable,
                        Q137_MAC_STATUS_DIR=str(self.src), Q137_MAC_PROJECTION_DIR=str(self.proj),
                        Q137_LINUX_RECEIVER=str(ROOT / "q137-transport.py"), Q137_LINUX_STATUS_MIRROR=str(self.mirror),
                        Q137_LINUX_TARGET="kayla@test.invalid", Q137_LINUX_KEY=str(self.root / "nokey"),
                        TMPDIR=str(self.root))
        self.now = datetime.now(timezone.utc)
        self.write("tun-probe-status.json", tun_doc(self.now))
        self.write("hk-mysql-backup-status.json", hk_doc(self.now))

    def write(self, name, doc, where=None):
        path = (where or self.src) / name
        if path.exists():
            path.unlink()
        path.write_bytes(raw(doc))
        path.chmod(0o600)

    def run_push(self, mode):
        return subprocess.run([BASH, str(self.MAC), "push-status", mode], env=self.env,
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)

    def test_fast_pushes_tun_and_hk_only(self):
        result = self.run_push("fast")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("STATUS_RECEIVED hk-mysql-backup-status.json=INSTALLED tun-probe-status.json=INSTALLED", result.stdout)
        self.assertIn("Q137_MAC_STATUS_PUSHED mode=fast", result.stdout)
        self.assertFalse((self.mirror / "cycle-readings").exists())

    def test_all_adds_the_newest_projection_only(self):
        self.write("CYCLE_READINGS_PROJECTION_2026-11-28.json", projection_doc(self.now - timedelta(days=2)), self.proj)
        self.write("CYCLE_READINGS_PROJECTION_2026-11-29.json", projection_doc(self.now - timedelta(hours=1)), self.proj)
        (self.proj / "STOCK_VALUE_RESEARCH_2026-11-29.json").write_text("{}")
        result = self.run_push("all")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(os.listdir(self.mirror / "cycle-readings"), ["CYCLE_READINGS_PROJECTION_2026-11-29.json"])
        self.assertIn("=UNCHANGED", self.run_push("all").stdout)

    def test_missing_or_unsafe_source_refuses_the_whole_push(self):
        (self.src / "hk-mysql-backup-status.json").unlink()
        result = self.run_push("fast")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Q137_MAC_REFUSED:STATUS_SOURCE_MISSING:hk-mysql-backup-status.json", result.stderr)
        self.assertFalse(self.mirror.exists())
        self.write("hk-mysql-backup-status.json", hk_doc(self.now))
        self.assertIn("PROJECTION_MISSING", self.run_push("all").stderr)
        (self.src / "tun-probe-status.json").unlink()
        os.symlink(self.src / "hk-mysql-backup-status.json", self.src / "tun-probe-status.json")
        self.assertIn("STATUS_SOURCE_MISSING:tun-probe-status.json", self.run_push("fast").stderr)

    def test_receiver_refusal_is_reported_and_usage_errors(self):
        self.write("tun-probe-status.json", tun_doc(self.now - timedelta(minutes=30)))
        self.assertEqual(self.run_push("fast").returncode, 0)  # stale content is still accepted as a record
        self.write("tun-probe-status.json", tun_doc(self.now - timedelta(minutes=40)))
        result = self.run_push("fast")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("STATUS_OLDER_THAN_MIRROR", result.stderr)
        self.assertIn("Q137_MAC_REFUSED:REMOTE_STATUS_REFUSED", result.stderr)
        self.assertIn("USAGE", self.run_push("bogus").stderr)

    def test_plist_templates_use_interval_only(self):
        for mode, interval in (("fast", 300), ("all", 3600)):
            text = (ROOT.parent / "mac" / ("com.upmeai.q137-status-push-%s.plist.template" % mode)).read_text()
            self.assertIn("<string>push-status</string>", text)
            self.assertIn("<string>%s</string>" % mode, text)
            self.assertIn("<integer>%d</integer>" % interval, text)
            self.assertNotIn("StartCalendarInterval", text)


# ------------------------------------------------- engine-backed (findings 1-3, 5)
def engine_ready():
    return IS_LINUX and (V13_ALERTS / "agent.py").is_file() and V13_RULES.is_file() and \
        os.path.exists("/usr/bin/systemd-run")


def run_engine(alerts_home, rules, state, now):
    env = ["-E", "ALERTS_HOME=%s" % alerts_home, "-E", "ALERTS_RULES_FILE=%s" % rules,
           "-E", "ALERTS_STATE=%s" % state, "-E", "ALERTS_NOW=%s" % iso(now)]
    result = subprocess.run(
        ["/usr/bin/systemd-run", "--user", "--quiet", "--wait", "--pipe", "--collect",
         "-p", "RestrictAddressFamilies=AF_UNIX", *env,
         "/usr/bin/python3", "-I", str(pathlib.Path(alerts_home) / "agent.py"), "run", "--dry-run"],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
    return result


def rows(state):
    path = pathlib.Path(state) / "messages.jsonl"
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()] if path.exists() else []


def rows_for(state, key):
    return [r for r in rows(state) if key in r["keys"]]


def check_file(state, name, now, findings):
    d = pathlib.Path(state) / "checks"
    d.mkdir(exist_ok=True)
    (d / (name + ".json")).write_text(json.dumps({
        "schema": "ALERT_CHECK_V1", "check": name, "at": iso(now), "ok": True, "error": None,
        "findings": findings, "durationMs": 1}))


def incident(key, rule, source, sent_at, status="open", **extra):
    row = {"key": key, "rule": rule, "level": "P2", "source": source, "firstSeenAt": "2026-11-24T05:55:42Z",
           "firstObsAt": "2026-11-24T05:55:42Z", "lastObsAt": "2026-11-29T15:33:44Z", "streak": 1491,
           "confirmedAt": "2026-11-24T05:59:59Z", "sentAt": sent_at, "lastSentAt": sent_at,
           "resendCount": 1 if sent_at else 0, "status": status, "absentRuns": 0, "notes": [],
           "title": "x", "reason": "UNREADABLE", "detail": None, "dryRun": False, "immediate": False,
           "once": False, "swapKind": None, "knownItems": None}
    row.update(extra)
    return row


def base_state(incidents=None, history=None):
    return {"schema": "ALERT_AGENT_STATE_V1", "incidents": incidents or {}, "held": {}, "history": history or [],
            "lastAlertAt": {}, "knownFailures": {}, "runs": 3, "sourceAt": {}, "lastRunAt": "2026-11-29T15:33:44Z",
            "lastDigestDate": "2026-11-30"}


@unittest.skipUnless(engine_ready(), "installed V13 engine required")
class RecoveryCountTest(TempCase):
    """Findings 1-3: Linux sends at most one recovery, and only if the Mac never sent one."""
    KEY = "five-machine/probe-silence"
    AT = datetime(2026, 11, 30, 4, 0, tzinfo=timezone.utc)  # 12:00 CST, not quiet

    def healthy(self, state, at):
        check_file(state, "five-machine-flags", at, [
            {"key": self.KEY, "rule": "five-machine-silence", "active": False, "title": "五机探针正常更新"}])

    def seed(self, name, state_doc):
        state = self.root / name
        state.mkdir(mode=0o700)
        (state / "agent-state.json").write_text(json.dumps(state_doc))
        return state

    def recoveries(self, state):
        return [r for r in rows(state) if r["kind"] == "RECOVERY" and self.KEY in r["keys"]]

    def final_state(self, state):
        return json.loads((state / "agent-state.json").read_text())

    def test_mac_sent_alert_never_recovered_gets_exactly_one_recovery(self):
        doc = base_state({self.KEY: incident(self.KEY, "five-machine-silence", "five-machine-flags", "2026-11-24T05:59:59Z")})
        state = self.seed("a", doc)
        for minutes in (0, 5, 10):
            at = self.AT + timedelta(minutes=minutes)
            self.healthy(state, at)
            self.assertEqual(run_engine(V13_ALERTS, V13_RULES, state, at).returncode, 0)
        self.assertEqual(len(self.recoveries(state)), 1)
        self.assertEqual([r for r in rows(state) if r["kind"] in ("ALERT", "RESEND", "BATCH") and self.KEY in r["keys"]], [])
        final = self.final_state(state)
        self.assertNotIn(self.KEY, final["incidents"])
        self.assertTrue(any(h.get("key") == self.KEY and h.get("recoveryNotifiedAt") for h in final["history"]))

    def test_mac_already_sent_its_recovery_means_zero_linux_recoveries(self):
        archived = incident(self.KEY, "five-machine-silence", "five-machine-flags", "2026-11-24T05:59:59Z",
                            status="closing", closeReason="RECOVERED", closedAt="2026-11-30T03:00:00Z",
                            recoveryNotifiedAt="2026-11-30T03:00:05Z", archivedAt="2026-11-30T03:00:05Z")
        state = self.seed("b", base_state({}, [archived]))
        for minutes in (0, 5):
            at = self.AT + timedelta(minutes=minutes)
            self.healthy(state, at)
            self.assertEqual(run_engine(V13_ALERTS, V13_RULES, state, at).returncode, 0)
        self.assertEqual(rows_for(state, self.KEY), [])

    def test_unsent_incident_recovers_silently_and_never_creates_an_alert(self):
        doc = base_state({self.KEY: incident(self.KEY, "five-machine-silence", "five-machine-flags", None)})
        state = self.seed("c", doc)
        self.healthy(state, self.AT)
        self.assertEqual(run_engine(V13_ALERTS, V13_RULES, state, self.AT).returncode, 0)
        self.assertEqual(rows_for(state, self.KEY), [])
        self.assertNotIn(self.KEY, self.final_state(state)["incidents"])


@unittest.skipUnless(engine_ready(), "installed V13 engine required")
class KnownOwnerDeferredTest(TempCase):
    KEY = "five-machine/mac/MAC_DOWN"
    DAY1 = datetime(2026, 11, 30, 4, 0, tzinfo=timezone.utc)      # 12:00 CST
    EXPIRED = datetime(2026, 12, 7, 4, 0, tzinfo=timezone.utc)    # 12-07 12:00 CST

    def setUp(self):
        super().setUp()
        self.successor = load("q137_successor_for_known", "relay-alert-successor.py")
        self.known = load("q137_known_module", "relay-alert-known.py")
        self.out = self.root / "succ"
        self.successor.build(V13_ALERTS, V13_RULES, self.out)
        self.rules_path = self.out / "config" / "rules.json"
        self.rules = json.loads(self.rules_path.read_text())

    def down(self):
        return [{"key": self.KEY, "rule": "five-machine-fault", "active": True,
                 "title": "五机探针：mac 故障（MAC_DOWN）", "reason": "MAC_DOWN",
                 "detail": {"flag": "MAC_DOWN", "flagCode": "MAC_DOWN", "class": "故障", "consecutive": 4}}]

    def test_rule_is_p3_digest_only_with_the_recheck_date_in_it(self):
        rule = self.rules["rules"]["five-machine-known-deferred"]
        self.assertEqual((rule["level"], rule["digestOnly"]), ("P3", True))
        self.assertEqual(rule["known"], {"key": self.KEY, "marker": MARKER, "recheckOn": "2026-12-07"})
        base = self.rules["rules"]["five-machine-fault"]
        self.assertEqual(base["level"], "P1")
        for field in ("dryRun", "confirmRuns", "system"):
            self.assertEqual(rule[field], base[field])
        live = json.loads((self.out / "config-live" / "rules.json").read_text())
        self.assertEqual(live["rules"]["five-machine-known-deferred"], rule)  # promotion policy untouched

    def test_checks_and_engine_are_patched_exactly_once(self):
        checks = (self.out / "alerts" / "checks.py").read_text()
        self.assertEqual(checks.count("q137_known.wrap(check_five_machine_flags)"), 1)
        self.assertEqual(checks.count("import q137_known\n"), 1)
        self.assertEqual((self.out / "alerts" / "q137_known.py").read_bytes(), (ROOT / "relay-alert-known.py").read_bytes())
        self.assertEqual((self.out / "alerts" / "agent.py").read_text().count('get("digestOnly")'), 1)

    def test_apply_before_and_after_the_recheck_day(self):
        before = self.known.apply(self.down(), self.rules, self.DAY1)
        self.assertEqual(len(before), 1)
        self.assertEqual((before[0]["key"], before[0]["rule"], before[0]["active"]),
                         (self.KEY, "five-machine-known-deferred", True))
        self.assertTrue(before[0]["title"].startswith(MARKER + "："))
        self.assertIn("2026-12-07", before[0]["title"])
        other = {"key": "five-machine/linux/LINUX_STALL", "rule": "five-machine-fault", "active": True, "title": "t"}
        self.assertEqual(self.known.apply([other], self.rules, self.DAY1), [other])
        edge = datetime(2026, 12, 6, 15, 59, tzinfo=timezone.utc)  # 12-06 23:59 CST
        self.assertEqual(self.known.apply(self.down(), self.rules, edge)[0]["rule"], "five-machine-known-deferred")
        after = self.known.apply(self.down(), self.rules, datetime(2026, 12, 6, 16, 0, tzinfo=timezone.utc))
        self.assertEqual((after[0]["key"], after[0]["rule"]), (self.KEY + "/known-expired-2026-12-07", "five-machine-fault"))
        stale_clear = {"key": self.KEY + "/known-expired-2026-12-07", "rule": "five-machine-fault", "active": False, "title": "c"}
        merged = self.known.apply(self.down() + [stale_clear], self.rules, self.EXPIRED)
        self.assertEqual([(i["key"], i["active"]) for i in merged], [(self.KEY + "/known-expired-2026-12-07", True)])

    def test_malformed_registration_changes_nothing(self):
        broken = json.loads(json.dumps(self.rules))
        broken["rules"]["five-machine-known-deferred"]["known"]["recheckOn"] = "12/07"
        self.assertEqual(self.known.apply(self.down(), broken, self.DAY1), self.down())
        del broken["rules"]["five-machine-known-deferred"]
        self.assertEqual(self.known.apply(self.down(), broken, self.DAY1), self.down())

    def engine(self, state, at, findings):
        check_file(state, "five-machine-flags", at, self.known.apply(findings, self.rules, at))
        result = run_engine(self.out / "alerts", self.rules_path, state, at)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

    def test_digest_shows_it_at_p3_and_nothing_is_sent_on_its_own(self):
        state = self.root / "state"
        state.mkdir(mode=0o700)
        doc = base_state()
        doc["lastDigestDate"] = None
        (state / "agent-state.json").write_text(json.dumps(doc))
        for minutes in (0, 5):
            self.engine(state, self.DAY1 + timedelta(minutes=minutes), self.down())
        sent = rows_for(state, self.KEY)
        self.assertEqual(sent, [], "a digest-only incident must never be sent individually")
        digests = [r for r in rows(state) if r["kind"] == "DIGEST"]
        self.assertTrue(digests)
        text = digests[0]["text"]
        self.assertIn(MARKER, text)
        self.assertIn("[P3][五机状态] " + MARKER, text)
        incident_row = json.loads((state / "agent-state.json").read_text())["incidents"][self.KEY]
        self.assertEqual((incident_row["rule"], incident_row["sentAt"]), ("five-machine-known-deferred", None))

    def test_after_the_recheck_day_it_is_a_p1_alert_again(self):
        state = self.root / "state2"
        state.mkdir(mode=0o700)
        (state / "agent-state.json").write_text(json.dumps(base_state()))
        self.engine(state, self.DAY1, self.down())
        self.engine(state, self.EXPIRED, self.down())
        alerts = [r for r in rows(state) if r["kind"] == "ALERT" and r["keys"] == [self.KEY + "/known-expired-2026-12-07"]]
        self.assertEqual(len(alerts), 1)
        self.assertIn("[P1]", alerts[0]["text"])
        self.assertNotIn(MARKER, alerts[0]["text"])


@unittest.skipUnless(engine_ready(), "installed V13 engine required")
class CycleReadingsMappingTest(TempCase):
    """Finding 6: the successor rules point the raw input at the Linux mirror; the check is unchanged."""
    MIRROR = "/home/kayla/.local/state/q137-mac-status"

    def setUp(self):
        super().setUp()
        self.successor = load("q137_successor_for_mapping", "relay-alert-successor.py")
        self.transport = load("q137_transport_mapping", "q137-transport.py")
        self.out = self.root / "succ"
        self.successor.build(V13_ALERTS, V13_RULES, self.out)
        self.base = json.loads(V13_RULES.read_text())

    def rules(self, name="config"):
        return json.loads((self.out / name / "rules.json").read_text())

    def fx(self, rules, rebase):
        sys.dont_write_bytecode = True
        sys.path.insert(0, str(V13_ALERTS))
        try:
            old = os.environ.get("ALERTS_HOME")
            os.environ["ALERTS_HOME"] = str(V13_ALERTS)
            checks = load("v13_checks_for_mapping", "checks.py", V13_ALERTS)
        finally:
            sys.path.remove(str(V13_ALERTS))
        ctx = types.SimpleNamespace(cfg=rules["checks"], path=lambda p: p.replace(self.MIRROR, str(rebase)))
        return checks.check_cycle_fx(ctx), checks

    def test_mapping_is_linux_only_and_changes_only_that_value(self):
        for name in ("config", "config-live"):
            mapped = self.rules(name)["checks"]
            self.assertEqual(mapped["cycleReadingsFreshness"]["rawProjectionDir"], self.MIRROR + "/cycle-readings")
            self.assertNotIn("/Users", json.dumps(mapped["cycleReadingsFreshness"]))
            self.assertEqual(self.transport.RULE_PROJECTION_DIR, self.MIRROR + "/cycle-readings")
            restored = json.loads(json.dumps(mapped))
            restored["cycleReadingsFreshness"]["rawProjectionDir"] = self.base["checks"]["cycleReadingsFreshness"]["rawProjectionDir"]
            self.assertEqual(restored, self.base["checks"], "only the directory value may change")

    def test_v13_check_reads_the_pushed_projection_fresh_through_the_mapping(self):
        mirror = self.root / "mirror"
        raw_files = {"CYCLE_READINGS_PROJECTION_2026-11-30.json": raw(projection_doc(NOW))}
        self.transport.receive_status(envelope(raw_files), str(mirror), NOW)
        findings, _ = self.fx(self.rules(), mirror)
        row = [f for f in findings if f["key"] == "mac/cycle-readings/input/USDCNH_FXCM"]
        self.assertEqual([(f["active"], f["detail"]["freshness"]) for f in row], [(False, "FRESH")])

    def test_unmapped_base_rules_do_not_see_it(self):
        mirror = self.root / "mirror"
        self.transport.receive_status(envelope({"CYCLE_READINGS_PROJECTION_2026-11-30.json": raw(projection_doc(NOW))}),
                                      str(mirror), NOW)
        with self.assertRaises(Exception) as caught:
            self.fx(self.base, mirror)
        self.assertEqual(getattr(caught.exception, "code", None), "CYCLE_READINGS_RAW_PROJECTION_MISSING")

    def test_mapping_refuses_a_drifted_input(self):
        drifted = json.loads(json.dumps(self.base))
        drifted["checks"]["cycleReadingsFreshness"]["rawProjectionDir"] = "/elsewhere"
        with self.assertRaisesRegex(ValueError, "CYCLE_READINGS_INPUT_DRIFT"):
            self.successor.map_cycle_readings_input(drifted)


if __name__ == "__main__":
    unittest.main()
