#!/usr/bin/env python3
"""Red-first tests for the #122 Phase-1 / #137 Mac->Linux transport channel.

Runs on Linux (full) and on the old MBP (Mac-script classes; bash 3.2).
Never touches launchd, ~/.config, real state or credentials: launchctl and
ssh are fakes and every path is under a private temporary directory.
"""
import fcntl
import hashlib
import re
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

    def test_agent_state_mtime_format_refused(self):
        self.refuse(self.entry(mtime=5), "BUNDLE_MTIME_INVALID")
        self.refuse(self.entry(mtime="not-a-time", name="e2"), "BUNDLE_MTIME_INVALID")
        self.refuse(self.entry(mtime="2026-11-30T03:00:00", name="e3"), "BUNDLE_MTIME_INVALID")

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


RULES = {"agent": {"p1Resend": {"firstMinutes": 30, "firstCount": 3, "thenMinutes": 120},
                   "p2DedupeHours": 6}}
NOW = datetime(2026, 11, 30, 4, 0, tzinfo=timezone.utc)


def sent(row, at, resends=0):
    return dict(row, sentAt=iso(at), lastSentAt=iso(at), resendCount=resends)


class Step5VerdictTest(unittest.TestCase):
    """R2-P1-1/P1-2: the Step-5 rule of review answer (a)."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.td.name)
        self.transport = load("q137_transport_step5", "q137-transport.py")
        self.rules = self.root / "rules.json"
        self.rules.write_text(json.dumps(RULES))
        self.run_dir = self.root / "run"
        self.run_dir.mkdir(mode=0o700)
        self.before = agent_state(2)
        for key in self.before["incidents"]:
            self.before["incidents"][key] = sent(self.before["incidents"][key], NOW - timedelta(hours=1))

    def tearDown(self):
        self.td.cleanup()

    def verdict(self, after, rows=(), captured=None, rc=0, now=NOW):
        snap = self.root / "snap.json"
        if snap.exists():
            snap.unlink()
        write_private(snap, {"schema": "Q137_PHASE1_SHADOW_SNAPSHOT_V1",
                             "capturedAt": iso(captured or NOW - timedelta(minutes=1)),
                             "macSenderAbsent": False, "transportReceiptSha256": "e" * 64,
                             "agentState": self.before})
        state = self.run_dir / "agent-state.json"
        if state.exists():
            state.unlink()
        write_private(state, after)
        (self.run_dir / "messages.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        return self.transport.step5_verdict(str(snap), str(self.run_dir), rc, iso(now), str(self.rules))

    def after(self):
        return json.loads(json.dumps(self.before))

    def row(self, kind, keys, mode="dry-run"):
        return {"mode": mode, "kind": kind, "keys": keys}

    def new_incident(self, after, key, like="mac/test/0"):
        after["incidents"][key] = dict(self.before["incidents"][like], key=key, sentAt=None,
                                       lastSentAt=None, firstSeenAt="new")

    def test_identical_pass(self):
        self.assertEqual(self.verdict(self.after()), [])

    def test_new_sibling_with_still_reported_mac_keys_is_a_finding_not_rekey(self):
        after = self.after()
        self.new_incident(after, "mac/test/new")
        findings = self.verdict(after, [self.row("ALERT", ["mac/test/new"])])
        self.assertEqual(findings, [("LINUX_NEW", "ALERT", "mac/test/new")])

    def test_older_recovered_history_row_does_not_mask_rekey(self):
        # R3-P2-1: M was recovered in an earlier episode; this pass M is not
        # reported, closes NOT_REPORTED and is archived; sibling K (unconfirmed,
        # so no message and no held entry) opens under the same (rule, source).
        mkey = "mac/test/1"
        self.before["incidents"][mkey]["absentRuns"] = 1
        self.before["history"].append(dict(self.before["incidents"][mkey], firstSeenAt="old-episode",
                                           status="closed", closeReason="RECOVERED"))
        after = self.after()
        archived = dict(after["incidents"].pop(mkey), status="closed", closeReason="NOT_REPORTED")
        after["history"].append(archived)
        self.new_incident(after, "mac/test/1-linux")
        after["incidents"]["mac/test/1-linux"]["confirmedAt"] = None
        with self.assertRaisesRegex(ValueError, "^STEP5_FAIL:DUPLICATE_INCIDENT_REKEYED:mac/test/1-linux$"):
            self.verdict(after)

    def test_rekey_signature_unreported_sibling_plus_new_key(self):
        after = self.after()
        after["incidents"]["mac/test/0"]["absentRuns"] = 1
        self.new_incident(after, "mac/test/0-linux")
        with self.assertRaisesRegex(ValueError, "STEP5_FAIL:DUPLICATE_INCIDENT_REKEYED:mac/test/0-linux"):
            self.verdict(after)
        removed = self.after()
        del removed["incidents"]["mac/test/1"]
        self.new_incident(removed, "mac/test/1-linux")
        with self.assertRaisesRegex(ValueError, "DUPLICATE_INCIDENT_REKEYED:mac/test/1-linux"):
            self.verdict(removed)
        recovered = self.after()
        del recovered["incidents"]["mac/test/1"]
        recovered["history"].append(dict(self.before["incidents"]["mac/test/1"], closeReason="RECOVERED"))
        self.new_incident(recovered, "mac/test/1-linux")
        self.assertEqual(self.verdict(recovered), [])

    def test_fail_conditions(self):
        with self.assertRaisesRegex(ValueError, "ENGINE_EXIT_NONZERO"):
            self.verdict(self.after(), rc=1)
        with self.assertRaisesRegex(ValueError, "LIVE_SEND_IN_DRY_RUN"):
            self.verdict(self.after(), [self.row("DIGEST", [], mode="live")])
        reopened = self.after()
        reopened["incidents"]["mac/test/1"]["firstSeenAt"] = "later"
        with self.assertRaisesRegex(ValueError, "MAC_INCIDENT_REOPENED:mac/test/1"):
            self.verdict(reopened)
        with self.assertRaisesRegex(ValueError, "MAC_SENT_REALERT:mac/test/0"):
            self.verdict(self.after(), [self.row("ALERT", ["mac/test/0"])])
        with self.assertRaisesRegex(ValueError, "MAC_SENT_REALERT:mac/test/1"):
            self.verdict(self.after(), [self.row("BATCH", ["mac/test/1"])])
        held = self.after()
        held["held"]["mac/test/0"] = {"key": "mac/test/0", "kind": "alert"}
        with self.assertRaisesRegex(ValueError, "MAC_SENT_REALERT:mac/test/0"):
            self.verdict(held)

    def test_resend_cadence(self):
        # P1 sent 1 h ago, resendCount 0 -> 30 min gap is due: finding.
        self.assertEqual(self.verdict(self.after(), [self.row("RESEND", ["mac/test/0"])]),
                         [("DUE_RESEND", "RESEND", "mac/test/0")])
        self.before["incidents"]["mac/test/0"] = sent(self.before["incidents"]["mac/test/0"],
                                                      NOW - timedelta(minutes=10))
        with self.assertRaisesRegex(ValueError, "RESEND_BEFORE_DUE:mac/test/0"):
            self.verdict(self.after(), [self.row("RESEND", ["mac/test/0"])])

    def test_stale_input_is_distinct(self):
        with self.assertRaises(self.transport.Step5Stale):
            self.verdict(self.after(), captured=NOW - timedelta(minutes=6))

    def test_findings_and_quiet_hours_equivalence(self):
        day = self.after()
        self.new_incident(day, "linux/x")
        night = json.loads(json.dumps(day))
        night["held"]["linux/x"] = {"key": "linux/x", "kind": "alert"}
        self.assertEqual(self.verdict(day, [self.row("ALERT", ["linux/x"])]),
                         self.verdict(night))
        self.assertEqual(self.verdict(self.after(), [self.row("RECOVERY", ["mac/test/0"])]),
                         [("MAC_KEY_RECOVERY", "RECOVERY", "mac/test/0")])
        held = self.after()
        held["held"]["mac/test/0"] = {"key": "mac/test/0", "kind": "recovery"}
        self.assertEqual(self.verdict(held), [("MAC_KEY_RECOVERY", "RECOVERY", "mac/test/0")])
        self.before["lastDigestDate"] = "2026-11-29"
        self.assertEqual(self.verdict(self.after(), [self.row("DIGEST", [])]),
                         [("DIGEST_DUE", "DIGEST", "")])

    def test_cli_exit_codes_and_findings_file(self):
        after = self.after()
        self.new_incident(after, "linux/x")
        self.verdict(after, [self.row("ALERT", ["linux/x"])])
        snap = self.root / "snap.json"
        cmd = [sys.executable, "-I", str(ROOT / "q137-transport.py"), "step5-verdict", str(snap),
               str(self.run_dir), "--engine-rc", "0", "--now", iso(NOW), "--rules", str(self.rules)]
        result = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("FINDING LINUX_NEW ALERT linux/x", result.stdout)
        self.assertIn("PASS_WITH_LINUX_FINDINGS:1", result.stdout)
        doc = json.loads((self.run_dir / "FINDINGS.json").read_text())
        self.assertEqual(doc["findings"], [{"class": "LINUX_NEW", "kind": "ALERT", "key": "linux/x"}])
        late = [c if c != iso(NOW) else iso(NOW + timedelta(minutes=10)) for c in cmd]
        self.assertEqual(subprocess.run(late, capture_output=True).returncode, 4)


def runbook_block(tag):
    text = (ROOT / "q122-phase1-runbook.md").read_text()
    for block in re.findall(r"```sh\n(.*?)```", text, re.S):
        if "<<'%s'" % tag in block:
            return block
    raise AssertionError("block not found: " + tag)


@unittest.skipUnless(IS_LINUX, "GNU stat/systemctl syntax")
class Step4BlockTest(unittest.TestCase):
    """R3-P2-2: the literal runbook Step-4 block against a fake systemctl."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self.td.name)
        (self.home / ".config" / "kayla-alerts").mkdir(parents=True)
        (self.home / ".local" / "state").mkdir(parents=True)
        self.ready = self.home / ".config" / "kayla-alerts" / "RUNNER_READY"
        self.ready.write_text("{}\n")
        os.utime(self.ready, (1000000000, 1000000000))
        self.bin = self.home / "bin"
        self.bin.mkdir()
        fake = self.bin / "systemctl"
        # Exit time per unit comes from $FAKE_EXIT_<unit-with-underscores> ("" = never ran).
        fake.write_text("""#!/bin/bash
args="$*"
case "$args" in
  *is-enabled*) echo disabled; exit 1 ;;
  *is-active*) echo inactive; exit 3 ;;
  *"-p Result"*) echo success ;;
  *"-p ExecMainStatus"*) echo 0 ;;
  *ExecMainExitTimestamp*)
    unit=${3%.service}; var=FAKE_EXIT_${unit//-/_}; v=${!var}
    if test -n "$v"; then echo "@$v"; else echo; fi ;;
  *) exit 9 ;;
esac
""")
        fake.chmod(0o755)

    def tearDown(self):
        self.td.cleanup()

    def run_block(self, cycle, checks, probe):
        block = runbook_block("Q122_STEP4")
        env = dict(os.environ, HOME=str(self.home), PATH=str(self.bin) + ":/usr/bin:/bin",
                   RUN1="r1", CYCLE=str(cycle), FAKE_EXIT_kayla_alert_checks=checks,
                   FAKE_EXIT_kayla_five_machine_probe=probe)
        return subprocess.run(["/bin/bash", "-c", block], env=env, capture_output=True, text=True,
                              stdin=subprocess.DEVNULL)

    def test_never_run_and_pre_ready_exits_refused(self):
        self.assertNotEqual(self.run_block(1, "", "").returncode, 0)
        result = self.run_block(1, "999999999", "1000000100")
        self.assertIn("Q122_EXIT_NOT_AFTER_READY:kayla-alert-checks", result.stderr)
        self.assertNotIn("CYCLE1_OK", result.stdout)
        result = self.run_block(1, "1000000000", "1000000100")  # same second is not after
        self.assertIn("Q122_EXIT_NOT_AFTER_READY", result.stderr)

    def test_cycle2_without_cycle1_record_refused(self):
        result = self.run_block(2, "1000000400", "1000000800")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("CYCLE2_OK", result.stdout)

    def test_two_distinct_cycles_after_ready(self):
        ok = self.run_block(1, "1000000100", "1000000200")
        self.assertIn("Q122_STEP4_CYCLE1_OK", ok.stdout, ok.stderr)
        same = self.run_block(2, "1000000100", "1000000900")
        self.assertIn("Q122_SECOND_CYCLE_NOT_DISTINCT:kayla-alert-checks", same.stderr)
        ok2 = self.run_block(2, "1000000400", "1000000800")
        self.assertIn("Q122_STEP4_CYCLE2_OK", ok2.stdout, ok2.stderr)


V13_AGENT = pathlib.Path("/opt/kayla-ops/current/alerts/agent.py")
V13_RULES = pathlib.Path("/opt/kayla-ops/config/current/rules.json")


@unittest.skipUnless(IS_LINUX and V13_AGENT.is_file() and os.path.exists("/usr/bin/systemd-run"),
                     "installed V13 engine and user systemd required")
class RealEngineStep5Test(unittest.TestCase):
    """Installed V13 Engine, --dry-run, transient user unit with
    RestrictAddressFamilies=AF_UNIX (no egress), private temp state, fixed
    ALERTS_NOW for a deterministic day/night verdict."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.td.name)
        self.transport = load("q137_transport_engine", "q137-transport.py")

    def tearDown(self):
        self.td.cleanup()

    def engine(self, state_dir, now):
        env = ["-E", "ALERTS_HOME=%s" % V13_AGENT.parent, "-E", "ALERTS_RULES_FILE=%s" % V13_RULES,
               "-E", "ALERTS_STATE=%s" % state_dir, "-E", "ALERTS_NOW=%s" % iso(now)]
        result = subprocess.run(
            ["/usr/bin/systemd-run", "--user", "--quiet", "--wait", "--pipe", "--collect",
             "-p", "RestrictAddressFamilies=AF_UNIX", *env,
             "/usr/bin/python3", "-I", str(V13_AGENT), "run", "--dry-run"],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
        return result.returncode

    def replay(self, state, now, name):
        snap = self.root / (name + "-snap.json")
        write_private(snap, {"schema": "Q137_PHASE1_SHADOW_SNAPSHOT_V1",
                             "capturedAt": iso(now - timedelta(minutes=1)), "macSenderAbsent": False,
                             "transportReceiptSha256": "e" * 64, "agentState": state})
        run = self.root / name
        run.mkdir(mode=0o700)
        write_private(run / "agent-state.json", state)
        rc = self.engine(run, now)
        return self.transport.step5_verdict(str(snap), str(run), rc, iso(now), str(V13_RULES.resolve()))

    def seed(self, now, name):
        seed = self.root / name
        seed.mkdir(mode=0o700)
        self.assertEqual(self.engine(seed, now), 0)
        state = json.loads((seed / "agent-state.json").read_text())
        self.assertTrue(any(i["status"] == "open" for i in state["incidents"].values()))
        return state

    def test_replay_verdict_is_pass_by_day_and_by_night(self):
        verdicts = []
        for name, at in (("day", datetime(2026, 11, 30, 4, 0, tzinfo=timezone.utc)),
                         ("night", datetime(2026, 11, 30, 16, 30, tzinfo=timezone.utc))):
            state = self.seed(at, name + "-seed")
            verdicts.append(self.replay(state, at + timedelta(minutes=5), name))
        self.assertEqual(verdicts, [[], []])

    def test_engine_rekey_is_refused_with_rekey_code_only(self):
        at = datetime(2026, 11, 30, 4, 0, tzinfo=timezone.utc)
        state = self.seed(at, "seed")
        key = sorted(k for k, i in state["incidents"].items() if i["status"] == "open")[0]
        state["incidents"][key + "-mac-alias"] = dict(state["incidents"].pop(key), key=key + "-mac-alias")
        with self.assertRaisesRegex(ValueError, "^STEP5_FAIL:DUPLICATE_INCIDENT_REKEYED:" + re.escape(key) + "$"):
            self.replay(state, at + timedelta(minutes=5), "rekey")


HK_RAW_OK = (
    "2026-11-30T03:59:00Z\n"
    "/opt/linux-gate/allowlist.phase1-rut1-ts-alert.v1.137-7a.json 444 root:root\n"
    "fbc7ba4b9f3277972f018c1d7ff133cd1284a0d07ffbf35d8441e93d55a7d0d5  "
    "/opt/linux-gate/allowlist.phase1-rut1-ts-alert.v1.137-7a.json\n"
    '{"version":"phase1-rut1-ts-alert-v1.137-7a","mode":"enforce","routes":['
    '{"id":"R-17A-FACT-PACK-WRITE","enabled":false,"sha256":"1"},'
    '{"id":"R-17B-QUEUE-OUTBOX-READ","enabled":false,"sha256":"2"},'
    '{"id":"R-17-TS-SHADOW-S-STATUS","enabled":true,'
    '"sha256":"22cac311bb4a51f21ca36a0b46e7f649a8d494376a096a28800e2c3fd052c3bc"}]}\n')


class HK7AReadbackTest(unittest.TestCase):
    """R2-P2-2: Q122_HK7A_READBACK_V1 producer and exact Step-3 gate."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.td.name)
        self.transport = load("q137_transport_hk7a", "q137-transport.py")
        self.now = datetime(2026, 11, 30, 4, 0, tzinfo=timezone.utc)

    def tearDown(self):
        self.td.cleanup()

    def build(self, raw, name="r"):
        raw_path = self.root / (name + ".raw")
        raw_path.write_text(raw); raw_path.chmod(0o600)
        out = self.root / (name + ".json")
        self.transport.hk7a_build(str(raw_path), str(out))
        return out, raw_path

    def test_exact_7a_passes_and_freshness_comes_from_content(self):
        out, raw = self.build(HK_RAW_OK)
        self.assertEqual(self.transport.verify_hk7a(str(out), str(raw), self.now), "Q122_HK_EXACT_7A")
        with self.assertRaisesRegex(ValueError, "Q122_HK_NOT_EXACT_7A:observedAt"):
            self.transport.verify_hk7a(str(out), str(raw), self.now + timedelta(hours=2))
        with self.assertRaisesRegex(ValueError, "Q122_HK_NOT_EXACT_7A:observedAt"):
            self.transport.verify_hk7a(str(out), str(raw), self.now - timedelta(minutes=5))

    def test_any_field_drift_refused(self):
        for name, bad in (("sha", HK_RAW_OK.replace("fbc7ba4b", "00000000")),
                          ("r17a", HK_RAW_OK.replace('WRITE","enabled":false', 'WRITE","enabled":true')),
                          ("mode", HK_RAW_OK.replace('"enforce"', '"audit"')),
                          ("verb", HK_RAW_OK.replace("22cac311", "22cac312"))):
            out, raw = self.build(bad, name)
            with self.assertRaisesRegex(ValueError, "Q122_HK_NOT_EXACT_7A"):
                self.transport.verify_hk7a(str(out), str(raw), self.now)

    def test_tampered_document_or_raw_refused(self):
        out, raw = self.build(HK_RAW_OK)
        doc = json.loads(out.read_text())
        doc["observedAt"] = "2026-11-30T03:59:30Z"
        out.unlink(); write_private(out, doc)
        with self.assertRaisesRegex(ValueError, "Q122_HK_NOT_EXACT_7A:RAW_MISMATCH"):
            self.transport.verify_hk7a(str(out), str(raw), self.now)
        out2, raw2 = self.build(HK_RAW_OK, "r2")
        raw2.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "SOURCE_OWNER_MODE_INVALID"):
            self.transport.verify_hk7a(str(out2), str(raw2), self.now)

    def test_producer_runs_one_read_only_command(self):
        (self.root / "fx").mkdir()
        fx = Fixture(self.root / "fx")
        hk = fx.bin / "hk-ssh"
        log = self.root / "hk-cmd.log"
        hk.write_text('#!/bin/sh\nfor a; do last=$a; done\nprintf %%s "$last" > %s\ncat %s\n'
                      % (log, self.root / "canned.raw"))
        hk.chmod(0o755)
        (self.root / "canned.raw").write_text(HK_RAW_OK)
        env = dict(fx.env(), Q137_SSH=str(hk))
        out = self.root / "hk-out"
        result = subprocess.run([BASH, str(ROOT.parent / "mac" / "q122-hk7a-readback.sh"), str(out)],
                                env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(log.read_text(), self.transport.HK7A_COMMAND)
        doc = json.loads((out / "HK7A_READBACK.json").read_text())
        self.assertEqual(doc["observedAt"], "2026-11-30T03:59:00Z")
        self.assertEqual(os.stat(out / "HK7A_READBACK.json").st_mode & 0o777, 0o600)
        self.assertEqual(os.stat(out / "HK7A_READBACK.raw").st_mode & 0o777, 0o600)
        again = subprocess.run([BASH, str(ROOT.parent / "mac" / "q122-hk7a-readback.sh"), str(out)],
                               env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True)
        self.assertIn("Q122_HK7A_REFUSED:OUT_EXISTS", again.stderr)


if __name__ == "__main__":
    unittest.main()
