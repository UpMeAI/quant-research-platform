#!/usr/bin/env python3
"""Red-first tests for the #122 Phase-1 / #137 Mac->Linux transport channel.

Runs on Linux (full) and on the old MBP (Mac-script classes; bash 3.2).
Never touches launchd, ~/.config, real state or credentials: launchctl and
ssh are fakes and every path is under a private temporary directory.
"""
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone, timedelta


ROOT = pathlib.Path(__file__).resolve().parent
MAC_SCRIPT = ROOT.parent / "mac" / "q137-mac-snapshot.sh"
LABEL = "com.kaylame.coordinator.alert-agent"
BASH = os.environ.get("Q137_TEST_BASH", "/bin/bash")
IS_LINUX = sys.platform.startswith("linux")


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def iso(when):
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


def agent_state(incidents=1):
    rows = {}
    for index in range(incidents):
        key = "mac/test/%d" % index
        rows[key] = {"key": key, "rule": "r", "level": "P1", "source": "s",
                     "firstSeenAt": "x", "firstObsAt": "x", "lastObsAt": "x", "streak": 1,
                     "confirmedAt": "x", "sentAt": None, "lastSentAt": None, "resendCount": 0,
                     "status": "open", "absentRuns": 0, "notes": []}
    return {"schema": "ALERT_AGENT_STATE_V1", "incidents": rows, "held": {}, "history": [],
            "lastAlertAt": {}, "knownFailures": {}, "runs": 3, "sourceAt": {},
            "lastRunAt": "x"}


class Fixture:
    """Private Mac-like tree: alert state dir, fake launchctl and fake ssh."""

    def __init__(self, root):
        self.root = pathlib.Path(root)
        self.state = self.root / "mac-state"
        self.state.mkdir(mode=0o700)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.listing = self.root / "launchctl.out"
        self.inbox = self.root / "linux-inbox"
        self.write_state(agent_state())
        (self.state / "agent.lock").write_bytes(b"")
        self.set_listing("-\t0\t" + LABEL)
        launchctl = self.bin / "launchctl"
        launchctl.write_text('#!/bin/sh\ntest "$1" = list || exit 9\n'
                             'cat "$Q137_FAKE_LISTING"\nexit "${Q137_FAKE_RC:-0}"\n')
        launchctl.chmod(0o755)
        ssh = self.bin / "ssh"
        # Drop ssh options and the destination, run the remote command locally.
        ssh.write_text('#!/bin/sh\nwhile test $# -gt 1; do case "$1" in\n'
                       '  -n) shift ;;\n  -o|-i) shift 2 ;;\n  *) shift; break ;;\nesac; done\n'
                       'exec /bin/sh -c "$1"\n')
        ssh.chmod(0o755)

    def write_state(self, doc, raw=None):
        path = self.state / "agent-state.json"
        if path.exists():
            path.unlink()
        path.write_bytes(raw if raw is not None else (json.dumps(doc, indent=1) + "\n").encode())
        path.chmod(0o600)

    def set_listing(self, *rows):
        self.listing.write_text("PID\tStatus\tLabel\n" + "".join(r + "\n" for r in rows) +
                                "-\t0\tcom.apple.other\n")

    def env(self, rc=0):
        env = dict(os.environ)
        env.update({
            "Q137_LAUNCHCTL": str(self.bin / "launchctl"), "Q137_SSH": str(self.bin / "ssh"),
            "Q137_PYTHON": sys.executable, "Q137_MAC_ALERT_STATE": str(self.state),
            "Q137_LINUX_INBOX": str(self.inbox), "Q137_LINUX_RECEIVER": str(ROOT / "q137-transport.py"),
            "Q137_LINUX_TARGET": "kayla@test.invalid", "Q137_LINUX_KEY": str(self.root / "nokey"),
            "Q137_FAKE_LISTING": str(self.listing), "Q137_FAKE_RC": str(rc),
            "PATH": os.path.dirname(sys.executable) + os.pathsep + env.get("PATH", ""),
            "TMPDIR": str(self.root),
        })
        return env

    def run(self, *args, rc=0):
        return subprocess.run([BASH, str(MAC_SCRIPT), *args], env=self.env(rc),
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)


class MacScriptTest(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.td.name)

    def tearDown(self):
        self.td.cleanup()

    def test_observe_writes_exact_consumer_schema_0600(self):
        out = self.fx.root / "obs.json"
        result = self.fx.run("observe", str(out))
        self.assertEqual(result.returncode, 0, result.stderr)
        doc = json.loads(out.read_text())
        self.assertEqual(set(doc), {"schema", "observedAt", "macSenders", "stdoutSha256"})
        self.assertEqual(doc["schema"], "Q137_MAC_SENDER_OBSERVATION_V1")
        self.assertEqual(doc["macSenders"], 1)
        self.assertEqual(doc["stdoutSha256"], hashlib.sha256(self.fx.listing.read_bytes()).hexdigest())
        self.assertEqual(os.stat(out).st_mode & 0o777, 0o600)
        self.assertIn("Q137_MAC_REFUSED:OBSERVATION_EXISTS", self.fx.run("observe", str(out)).stderr)

    def test_observe_counts_zero_and_fails_closed_on_launchctl_error(self):
        self.fx.set_listing()
        out = self.fx.root / "zero.json"
        self.assertEqual(self.fx.run("observe", str(out)).returncode, 0)
        self.assertEqual(json.loads(out.read_text())["macSenders"], 0)
        bad = self.fx.root / "bad.json"
        self.assertNotEqual(self.fx.run("observe", str(bad), rc=1).returncode, 0)
        self.assertFalse(bad.exists())

    def test_snapshot_refuses_in_flight_pid(self):
        self.fx.set_listing("4242\t0\t" + LABEL)
        out = self.fx.root / "bundle"
        result = self.fx.run("snapshot", str(out), "rehearsal")
        self.assertIn("Q137_MAC_REFUSED:AGENT_IN_FLIGHT", result.stderr)
        self.assertFalse(out.exists())

    def test_snapshot_refuses_held_agent_lock(self):
        out = self.fx.root / "bundle"
        with open(self.fx.state / "agent.lock", "rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.fx.run("snapshot", str(out), "rehearsal")
        self.assertIn("Q137_MAC_REFUSED:AGENT_IN_FLIGHT", result.stderr)
        self.assertFalse((out / "bundle.json").exists())

    def test_rehearsal_bundle_has_manifest_and_refuses_overwrite(self):
        out = self.fx.root / "bundle"
        result = self.fx.run("snapshot", str(out), "rehearsal")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(os.listdir(out)), ["SHA256SUMS", "agent-state.json", "bundle.json"])
        self.assertEqual((out / "agent-state.json").read_bytes(),
                         (self.fx.state / "agent-state.json").read_bytes())
        for line in (out / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ")
            self.assertEqual(hashlib.sha256((out / name).read_bytes()).hexdigest(), digest)
        bundle = json.loads((out / "bundle.json").read_text())
        self.assertEqual(bundle["phase"], "PHASE1_REHEARSAL")
        self.assertIsNone(bundle["macBootoutReadbackSha256"])
        self.assertEqual(os.stat(out).st_mode & 0o777, 0o700)
        self.assertIn("Q137_MAC_REFUSED:BUNDLE_EXISTS",
                      self.fx.run("snapshot", str(out), "rehearsal").stderr)

    def test_final_refuses_loaded_sender_and_state_written_after_bootout(self):
        obs = self.fx.root / "obs.json"
        self.fx.run("observe", str(obs))
        out = self.fx.root / "final"
        self.assertIn("MAC_SENDER_STILL_LOADED",
                      self.fx.run("snapshot", str(out), "final", str(obs)).stderr)
        self.fx.set_listing()
        obs0 = self.fx.root / "obs0.json"
        self.fx.run("observe", str(obs0))
        future = datetime.now(timezone.utc).timestamp() + 5
        os.utime(self.fx.state / "agent-state.json", (future, future))
        self.assertIn("MAC_STATE_CHANGED_AFTER_BOOTOUT",
                      self.fx.run("snapshot", str(out), "final", str(obs0)).stderr)

    def test_final_refuses_nonzero_observation(self):
        obs = self.fx.root / "obs.json"
        self.fx.run("observe", str(obs))  # macSenders=1
        self.fx.set_listing()
        self.assertIn("OBSERVATION_NOT_ZERO_SENDERS",
                      self.fx.run("snapshot", str(self.fx.root / "f"), "final", str(obs)).stderr)

    def test_final_refuses_stale_observation_on_mac(self):
        self.fx.set_listing()
        obs = self.fx.root / "old.json"
        obs.write_text(json.dumps({
            "schema": "Q137_MAC_SENDER_OBSERVATION_V1", "macSenders": 0, "stdoutSha256": "a" * 64,
            "observedAt": iso(datetime.now(timezone.utc) - timedelta(minutes=6))}) + "\n")
        obs.chmod(0o600)
        result = self.fx.run("snapshot", str(self.fx.root / "f"), "final", str(obs))
        self.assertIn("Q137_MAC_REFUSED:OBSERVATION_STALE", result.stderr)
        self.assertFalse((self.fx.root / "f" / "bundle.json").exists())

    def test_push_refuses_tampered_bundle_locally(self):
        out = self.fx.root / "bundle"
        self.fx.run("snapshot", str(out), "rehearsal")
        (out / "agent-state.json").chmod(0o600)
        with open(out / "agent-state.json", "ab") as handle:
            handle.write(b" ")
        self.assertIn("BUNDLE_SHA_MISMATCH", self.fx.run("push", str(out)).stderr)
        self.assertFalse(self.fx.inbox.exists())


class EndToEndTest(unittest.TestCase):
    """Mac script -> fake ssh -> real receiver -> real final-reconcile."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.td.name)
        self.transport = load("q137_transport_e2e", "q137-transport.py")
        self.tools = load("q137_tools_e2e", "relay-alert-runtime-tools.py")

    def tearDown(self):
        self.td.cleanup()

    def test_rehearsal_push_shadow_reconcile_and_replay_refusal(self):
        out = self.fx.root / "b1"
        self.assertEqual(self.fx.run("snapshot", str(out), "rehearsal").returncode, 0)
        result = self.fx.run("push", str(out))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("RECEIVED_PHASE1_REHEARSAL incidents=1", result.stdout)
        entry = self.fx.inbox / "b1"
        self.assertEqual(os.stat(entry).st_mode & 0o777, 0o700)
        for name in os.listdir(entry):
            self.assertEqual(os.stat(entry / name).st_mode & 0o777, 0o600)
        snap = entry / "PHASE1_SHADOW_SNAPSHOT.json"
        self.assertFalse((entry / "FINAL_STATE_SNAPSHOT.json").exists())
        with self.assertRaisesRegex(ValueError, "FINAL_SNAPSHOT_INVALID"):
            self.tools.final_reconcile(str(snap), str(self.fx.root / "never"))
        self.assertIn("REMOTE_INBOX_EXISTS", self.fx.run("push", str(out)).stderr)
        if not IS_LINUX:
            return  # renameat2 publish is Linux-only
        shadow = self.fx.root / "shadow"
        self.assertEqual(self.transport.shadow_reconcile(str(snap), str(shadow)),
                         "SHADOW_CREATED incidents=1 open=1")
        state = json.loads((shadow / "agent-state.json").read_text())
        self.assertEqual(state["incidents"], agent_state()["incidents"])
        with self.assertRaisesRegex(ValueError, "SHADOW_ALREADY_RECONCILED"):
            self.transport.shadow_reconcile(str(snap), str(shadow))
        self.assertEqual(json.loads((shadow / "agent-state.json").read_text()), state)

    def test_final_push_feeds_real_final_reconcile(self):
        self.fx.set_listing()
        obs = self.fx.root / "obs0.json"
        self.assertEqual(self.fx.run("observe", str(obs)).returncode, 0)
        out = self.fx.root / "final1"
        result = self.fx.run("snapshot", str(out), "final", str(obs))
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.fx.run("push", str(out))
        self.assertEqual(result.returncode, 0, result.stderr)
        entry = self.fx.inbox / "final1"
        receipt = (entry / "RECEIPT.json").read_bytes()
        snap = json.loads((entry / "FINAL_STATE_SNAPSHOT.json").read_text())
        self.assertEqual(snap["transportReceiptSha256"], hashlib.sha256(receipt).hexdigest())
        self.assertEqual(snap["macBootoutReadbackSha256"], hashlib.sha256(obs.read_bytes()).hexdigest())
        if not IS_LINUX:
            return
        dest = self.fx.root / "kayla-alerts"
        self.assertEqual(self.tools.final_reconcile(str(entry / "FINAL_STATE_SNAPSHOT.json"),
                                                    str(dest)), "CREATED")
        self.assertEqual(json.loads((dest / "agent-state.json").read_text())["incidents"],
                         agent_state()["incidents"])

    def test_observation_push_and_phase2_consumer_refuses_nonzero(self):
        obs = self.fx.root / "obs1.json"
        self.fx.run("observe", str(obs))  # macSenders=1
        result = self.fx.run("push", str(obs))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("RECEIVED_OBSERVATION macSenders=1", result.stdout)
        received = self.fx.inbox / "obs1" / "OBSERVATION.json"
        self.assertEqual(self.transport.verify_observation(str(received), 1),
                         "OBSERVATION_OK macSenders=1")
        with self.assertRaisesRegex(ValueError, "MAC_SENDER_COUNT_UNEXPECTED"):
            self.transport.verify_observation(str(received), 0)
        with self.assertRaisesRegex(ValueError, "MAC_SENDER_OBSERVATION_INVALID"):
            self.tools.sender_readback_create(str(self.fx.root / "rb.json"), str(received),
                                              "kayla-alert-agent.timer")
        self.assertFalse((self.fx.root / "rb.json").exists())


class ReceiverRefusalTest(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.td.name)
        self.transport = load("q137_transport_refusal", "q137-transport.py")

    def tearDown(self):
        self.td.cleanup()

    def entry(self, phase="PHASE1_REHEARSAL", captured=None, state_raw=None, obs=None,
              loaded=None, mtime=None, name="e", readback=None):
        entry = self.root / name
        entry.mkdir(mode=0o700)
        now = datetime.now(timezone.utc)
        raw = state_raw or (json.dumps(agent_state()) + "\n").encode()
        files = {"agent-state.json": raw}
        if phase == "PHASE2_FINAL":
            obs = obs or {"schema": "Q137_MAC_SENDER_OBSERVATION_V1", "observedAt": iso(now),
                          "macSenders": 0, "stdoutSha256": "a" * 64}
            files["mac-sender-observation.json"] = (json.dumps(obs) + "\n").encode()
        bundle = {"schema": "Q137_MAC_STATE_BUNDLE_V1", "phase": phase,
                  "capturedAt": captured or (now + timedelta(seconds=1)).isoformat(),
                  "agentStateSha256": hashlib.sha256(raw).hexdigest(),
                  "agentStateMtime": mtime or iso(now - timedelta(minutes=1)),
                  "launchctlStdoutSha256": "b" * 64,
                  "macSendersLoaded": 1 if loaded is None and phase != "PHASE2_FINAL" else (loaded or 0),
                  "macBootoutReadbackSha256": (hashlib.sha256(files["mac-sender-observation.json"]).hexdigest()
                                               if phase == "PHASE2_FINAL" else None)}
        if readback is not None:
            bundle["macBootoutReadbackSha256"] = readback
        files["bundle.json"] = (json.dumps(bundle) + "\n").encode()
        files["SHA256SUMS"] = "".join(hashlib.sha256(files[n]).hexdigest() + "  " + n + "\n"
                                      for n in sorted(files)).encode()
        for file_name, data in files.items():
            (entry / file_name).write_bytes(data)
            (entry / file_name).chmod(0o600)
        return entry

    def refuse(self, entry, code):
        with self.assertRaisesRegex(ValueError, code):
            self.transport.receive(str(entry))
        self.assertFalse((entry / "RECEIPT.json").exists())

    def test_happy_path_then_duplicate_receive_refused(self):
        entry = self.entry()
        self.assertTrue(self.transport.receive(str(entry)).startswith("RECEIVED_PHASE1_REHEARSAL"))
        with self.assertRaisesRegex(ValueError, "INBOX_ALREADY_RECEIVED"):
            self.transport.receive(str(entry))

    def test_stale_bundle_refused(self):
        self.refuse(self.entry(captured=iso(datetime.now(timezone.utc) - timedelta(minutes=6))),
                    "BUNDLE_STALE")

    def test_sha_mismatch_refused(self):
        entry = self.entry()
        (entry / "agent-state.json").write_bytes(b'{"schema":"ALERT_AGENT_STATE_V1"}\n')
        self.refuse(entry, "BUNDLE_SHA_MISMATCH")

    def test_schema_and_duplicate_json_key_refused(self):
        raw = b'{"schema":"ALERT_AGENT_STATE_V1","schema":"ALERT_AGENT_STATE_V1"}\n'
        self.refuse(self.entry(state_raw=raw), "AGENT_STATE_DUPLICATE_KEY")
        self.refuse(self.entry(state_raw=b'{"schema":"OTHER"}\n', name="e2"), "AGENT_STATE_INVALID")

    def test_symlink_mode_owner_and_extra_member_refused(self):
        entry = self.entry()
        target = self.root / "elsewhere.json"
        target.write_bytes((entry / "agent-state.json").read_bytes())
        (entry / "agent-state.json").unlink()
        (entry / "agent-state.json").symlink_to(target)
        self.refuse(entry, "INBOX_MEMBER_INVALID")
        entry2 = self.entry(name="e2")
        (entry2 / "bundle.json").chmod(0o644)
        self.refuse(entry2, "SOURCE_OWNER_MODE_INVALID")
        entry3 = self.entry(name="e3")
        entry3.chmod(0o755)
        self.refuse(entry3, "INBOX_ENTRY_OWNER_MODE_INVALID")
        entry4 = self.entry(name="e4")
        (entry4 / "extra").write_bytes(b"x"); (entry4 / "extra").chmod(0o600)
        self.refuse(entry4, "INBOX_ENTRY_SET_INVALID")
        link = self.root / "linked"
        link.symlink_to(self.entry(name="e5"))
        self.refuse(link, "INBOX_ENTRY_INVALID")

    def test_final_bundle_refuses_nonzero_or_after_bootout(self):
        now = datetime.now(timezone.utc)
        bad_obs = {"schema": "Q137_MAC_SENDER_OBSERVATION_V1", "observedAt": iso(now),
                   "macSenders": 1, "stdoutSha256": "a" * 64}
        self.refuse(self.entry("PHASE2_FINAL", obs=bad_obs), "FINAL_BUNDLE_SENDER_NOT_ZERO")
        self.refuse(self.entry("PHASE2_FINAL", loaded=1, name="e2"), "FINAL_BUNDLE_SENDER_NOT_ZERO")
        self.refuse(self.entry("PHASE2_FINAL", mtime=iso(now + timedelta(seconds=30)), name="e3"),
                    "MAC_STATE_CHANGED_AFTER_BOOTOUT")
        stale_obs = dict(bad_obs, macSenders=0, observedAt=iso(now - timedelta(minutes=6)))
        self.refuse(self.entry("PHASE2_FINAL", obs=stale_obs, name="e4"), "OBSERVATION_STALE")

    def test_final_bundle_observation_binding_refused(self):
        self.refuse(self.entry("PHASE2_FINAL", readback="c" * 64), "FINAL_BUNDLE_READBACK_MISMATCH")

    def test_rehearsal_cannot_claim_sender_absent_in_final_reconcile(self):
        entry = self.entry()
        self.transport.receive(str(entry))
        snap = json.loads((entry / "PHASE1_SHADOW_SNAPSHOT.json").read_text())
        self.assertIs(snap["macSenderAbsent"], False)
        self.assertNotIn("capturedAfterBootout", snap)


def write_private(path, doc):
    path.write_text(json.dumps(doc) + "\n")
    path.chmod(0o600)


class DedupeCheckTest(unittest.TestCase):
    """P1-2: replaying Mac state through the engine must not re-key or re-send."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.td.name)
        self.transport = load("q137_transport_dedupe", "q137-transport.py")
        self.before = self.root / "before.json"
        write_private(self.before, agent_state(2))
        self.run_dir = self.root / "run"
        self.run_dir.mkdir(mode=0o700)

    def tearDown(self):
        self.td.cleanup()

    def check(self, after, rows=()):
        write_private(self.run_dir / "agent-state.json", after)
        if rows:
            (self.run_dir / "messages.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        return self.transport.dedupe_check(str(self.before), str(self.run_dir))

    def test_identical_state_and_no_messages_passes(self):
        self.assertEqual(self.check(agent_state(2)), "NO_DUPLICATE macOpen=2 afterOpen=2 messages=0")

    def test_rekeyed_mac_incident_refused(self):
        after = agent_state(2)
        row = dict(after["incidents"]["mac/test/0"], key="mac/test/0-linux")
        after["incidents"]["mac/test/0-linux"] = row
        with self.assertRaisesRegex(ValueError, "DUPLICATE_INCIDENT_REKEYED:mac/test/0-linux"):
            self.check(after)

    def test_reopened_mac_incident_refused(self):
        after = agent_state(2)
        after["incidents"]["mac/test/1"]["firstSeenAt"] = "later"
        with self.assertRaisesRegex(ValueError, "MAC_INCIDENT_REOPENED:mac/test/1"):
            self.check(after)

    def test_any_would_send_message_refused(self):
        dry = {"mode": "dry-run", "kind": "ALERT", "keys": ["mac/test/0"]}
        with self.assertRaisesRegex(ValueError, "MAC_INCIDENT_WOULD_RESEND"):
            self.check(agent_state(2), [dry])
        with self.assertRaisesRegex(ValueError, "DRY_RUN_WOULD_SEND"):
            self.check(agent_state(2), [dict(dry, keys=["linux/new"])])
        with self.assertRaisesRegex(ValueError, "LIVE_SEND_IN_DRY_RUN"):
            self.check(agent_state(2), [dict(dry, mode="live")])


V13_AGENT = pathlib.Path("/opt/kayla-ops/current/alerts/agent.py")
V13_RULES = pathlib.Path("/opt/kayla-ops/config/current/rules.json")


@unittest.skipUnless(IS_LINUX and V13_AGENT.is_file() and os.path.exists("/usr/bin/systemd-run"),
                     "installed V13 engine and user systemd required")
class RealEngineDedupeTest(unittest.TestCase):
    """Runs the installed V13 Engine in --dry-run inside a transient user unit
    with RestrictAddressFamilies=AF_UNIX (no egress), on private temp state."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.td.name)
        self.transport = load("q137_transport_engine", "q137-transport.py")

    def tearDown(self):
        self.td.cleanup()

    def engine(self, state_dir):
        env = ["-E", "ALERTS_HOME=%s" % V13_AGENT.parent, "-E", "ALERTS_RULES_FILE=%s" % V13_RULES,
               "-E", "ALERTS_STATE=%s" % state_dir]
        result = subprocess.run(
            ["/usr/bin/systemd-run", "--user", "--quiet", "--wait", "--pipe", "--collect",
             "-p", "RestrictAddressFamilies=AF_UNIX", *env,
             "/usr/bin/python3", "-I", str(V13_AGENT), "run", "--dry-run"],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)

    def fresh(self, name, state):
        path = self.root / name
        path.mkdir(mode=0o700)
        write_private(path / "agent-state.json", state)
        return path

    def test_engine_replay_of_reconciled_state_has_no_duplicate(self):
        seed = self.root / "seed"
        seed.mkdir(mode=0o700)
        self.engine(seed)  # first run opens incidents (stale sources) and dry-sends
        state = json.loads((seed / "agent-state.json").read_text())
        self.assertTrue(any(i["status"] == "open" for i in state["incidents"].values()))
        before = self.root / "before.json"
        write_private(before, state)
        replay = self.fresh("replay", state)
        self.engine(replay)
        self.assertTrue(self.transport.dedupe_check(str(before), str(replay)).startswith("NO_DUPLICATE"))

    def test_engine_detects_rekeyed_incident(self):
        seed = self.root / "seed"
        seed.mkdir(mode=0o700)
        self.engine(seed)
        state = json.loads((seed / "agent-state.json").read_text())
        key = sorted(k for k, i in state["incidents"].items() if i["status"] == "open")[0]
        aliased = dict(state["incidents"].pop(key), key=key + "-mac-alias")
        state["incidents"][key + "-mac-alias"] = aliased
        before = self.root / "before.json"
        write_private(before, state)
        replay = self.fresh("replay", state)
        self.engine(replay)
        with self.assertRaisesRegex(ValueError, "DUPLICATE_INCIDENT_REKEYED|DRY_RUN_WOULD_SEND"):
            self.transport.dedupe_check(str(before), str(replay))


if __name__ == "__main__":
    unittest.main()
