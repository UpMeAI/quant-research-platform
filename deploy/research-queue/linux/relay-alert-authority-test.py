#!/usr/bin/env python3
"""Red-first acceptance for q137-authority-enforce (canonical sender gate).

Rule (plan-coord): the canonical agent egresses only when
q137_guard.validated_context() passes (valid authority AND config/current is
the config of its mode). Otherwise exactly ONE fixed P1 notice
Q137_AUTHORITY_MISMATCH per episode, nothing else, and the unit fails loudly.
"""
import configparser
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import tempfile
import unittest
from datetime import datetime, timezone
from unittest import mock


ROOT = pathlib.Path(__file__).resolve().parent


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


def write600(path, text):
    path = pathlib.Path(path)
    path.write_text(text)
    path.chmod(0o600)


class Fixture:
    """A q137 release/config/marker/authority tree the real guard accepts."""

    def __init__(self, root, mode="NO_EGRESS", current="dry"):
        self.root = root = pathlib.Path(root)
        self.release = root / "releases" / "release-q137-x"
        self.release.mkdir(parents=True)
        write600(self.release / "MANIFEST.json", '{"manifest":1}\n')
        self.dry = root / "config" / "releases" / "dry"
        self.live = root / "config" / "releases" / "live"
        for path, value in ((self.dry, True), (self.live, False)):
            path.mkdir(parents=True)
            (path / "rules.json").write_text(json.dumps({"dry": value}) + "\n")
        (root / "current").symlink_to(self.release)
        self.config_current = root / "config" / "current"
        self.point(current)
        self.ka = root / "ka"
        self.ka.mkdir()
        write600(self.ka / "RUNNER_READY", json.dumps({"schema": "KAYLA_ALERT_RUNNER_READY_V1",
                                                       "release": str(self.release), "config": str(self.dry)}))
        self.env = self.ka / "q137-alert-release.env"
        write600(self.env, "SAFE=1\n")
        self.marker = self.ka / "Q137_RELEASE_READY"
        write600(self.marker, json.dumps({
            "schema": "Q137_RELEASE_READY_V1", "manifestSha256": sha(self.release / "MANIFEST.json"),
            "dryRunConfigSha256": sha(self.dry / "rules.json"),
            "liveConfigSha256": sha(self.live / "rules.json"), "envSha256": sha(self.env)}))
        self.authority = self.ka / "SENDER_AUTHORITY"
        self.set_mode(mode)

    def point(self, which):
        link = self.config_current
        tmp = link.with_name(".current-new")
        tmp.symlink_to(self.dry if which == "dry" else self.live)
        os.replace(tmp, link)

    def set_mode(self, mode):
        if self.authority.exists():
            self.authority.chmod(0o600)
        write600(self.authority, json.dumps({
            "schema": "Q137_SENDER_AUTHORITY_V1", "macSenders": 0, "linuxSenders": 1,
            "agentTimerEnabled": True, "mode": mode,
            "finalStateSha256": "a" * 64, "senderReadbackSha256": "b" * 64}))

    def environ(self):
        return {
            "Q137_ALERT_CURRENT": str(self.root / "current"),
            "Q137_ALERT_CONFIG_CURRENT": str(self.config_current),
            "Q137_ALERT_EXPECTED_RELEASE": str(self.release),
            "Q137_ALERT_EXPECTED_DRY_CONFIG": str(self.dry),
            "Q137_ALERT_EXPECTED_LIVE_CONFIG": str(self.live),
            "Q137_ALERT_RUNNER_READY": str(self.ka / "RUNNER_READY"),
            "Q137_ALERT_RELEASE_READY": str(self.marker),
            "Q137_ALERT_SENDER_AUTHORITY": str(self.authority),
            "Q137_ALERT_EXPECTED_MANIFEST_SHA256": sha(self.release / "MANIFEST.json"),
            "Q137_ALERT_EXPECTED_DRY_CONFIG_SHA256": sha(self.dry / "rules.json"),
            "Q137_ALERT_EXPECTED_LIVE_CONFIG_SHA256": sha(self.live / "rules.json"),
            "Q137_ALERT_ENV_FILE": str(self.env),
            "Q137_ALERT_AGENT_TIMER_UNIT": "kayla-alert-agent.timer",
            "Q137_ALERT_MANIFEST_FILE": str(self.root / "current" / "MANIFEST.json"),
            "Q137_ALERT_CONFIG_FILE": str(self.config_current / "rules.json"),
        }


class AuthorityGuardMatrixTest(unittest.TestCase):
    """The rule the gate enforces: validated_context() on the real guard."""

    def run_check(self, fixture, timer=True, environ=None):
        gate = load("q137_gate_matrix", "relay-alert-sender-gate.py")
        guard = load("q137_guard_matrix", "relay-alert-guard.py")
        with mock.patch.dict(os.environ, environ or fixture.environ()), \
                mock.patch.object(guard, "agent_timer_enabled", return_value=timer):
            return gate.check(guard)

    def test_matrix(self):
        cases = [
            ("NO_EGRESS + dry config sends", "NO_EGRESS", "dry", None, True, None),
            ("NO_EGRESS + live config refused", "NO_EGRESS", "live", None, False, "CURRENT_CONFIG_IDENTITY_MISMATCH"),
            ("LIVE + live config sends", "LIVE", "live", None, True, None),
            ("LIVE + dry config refused", "LIVE", "dry", None, False, "CURRENT_CONFIG_IDENTITY_MISMATCH"),
            ("authority missing refused", "NO_EGRESS", "dry", "no-authority", False, "sender-authority"),
            ("retired authority (Mac restored) refused", "NO_EGRESS", "dry", "retired", False, "sender-authority"),
            ("unknown mode refused", "UNKNOWN", "dry", None, False, "SENDER_AUTHORITY_INVALID"),
            ("tampered dry config refused", "NO_EGRESS", "dry", "tamper-config", False, "CONFIG_CONTENT_MISMATCH"),
            ("tampered env refused", "NO_EGRESS", "dry", "tamper-env", False, "ENV_IDENTITY_MISMATCH"),
            ("agent timer not enabled refused", "NO_EGRESS", "dry", "no-timer", False, "AGENT_TIMER_NOT_ENABLED"),
        ]
        for name, mode, current, change, ok, needle in cases:
            with self.subTest(name), tempfile.TemporaryDirectory() as td:
                fixture = Fixture(td, mode, current)
                pinned = fixture.environ()  # pins are taken before any tampering
                if change == "no-authority":
                    fixture.authority.rename(fixture.ka / "authority.aside")
                elif change == "retired":
                    fixture.authority.rename(fixture.ka / "SENDER_AUTHORITY.retired-ab")
                elif change == "tamper-config":
                    (fixture.dry / "rules.json").write_text('{"dry":"x"}\n')
                elif change == "tamper-env":
                    write600(fixture.env, "SAFE=2\n")
                passed, code = self.run_check(fixture, timer=(change != "no-timer"), environ=pinned)
                self.assertEqual(passed, ok, code)
                if needle:
                    self.assertIn(needle, code)


class SenderGateTest(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.td.name)
        self.home = self.root / "alerts"
        self.home.mkdir()
        (self.home / "MODE").write_text("live\n")
        self.state = self.root / "state"
        self.state.mkdir()
        self.env = mock.patch.dict(os.environ, {"ALERTS_HOME": str(self.home), "ALERTS_STATE": str(self.state)})
        self.env.start()
        self.gate = load("q137_gate_unit", "relay-alert-sender-gate.py")
        self.sent, self.execs = [], []

    def tearDown(self):
        self.env.stop()
        self.td.cleanup()

    def guard(self, error=None):
        class Guard:
            def validated_context(self_inner):
                if error:
                    exc = ValueError(error)
                    exc.q137_step = "current-config-identity"
                    raise exc
                return object()
        return Guard()

    def send(self, ok=True):
        def _send(text):
            self.sent.append(text)
            return {"ok": ok, "transport": "direct" if ok else None, "error": None if ok else "HTTP_500"}
        return _send

    def run_gate(self, error=None, ok=True):
        return self.gate.main(["run"], execv=lambda *a: self.execs.append(a), send=self.send(ok),
                              guard=self.guard(error))

    def rows(self):
        path = self.state / "messages.jsonl"
        return [json.loads(x) for x in path.read_text().splitlines()] if path.exists() else []

    def test_pass_execs_the_canonical_agent_and_sends_nothing(self):
        self.assertEqual(self.run_gate(), 0)
        self.assertEqual(len(self.execs), 1)
        exe, args = self.execs[0]
        self.assertEqual(args[1:], ["-I", str(self.home / "agent.py"), "run"])
        self.assertEqual(self.sent, [])
        self.assertEqual(self.rows(), [])

    def test_mismatch_sends_exactly_one_notice_and_nothing_else(self):
        self.assertEqual(self.run_gate("CURRENT_CONFIG_IDENTITY_MISMATCH"), 78)
        self.assertEqual(self.execs, [])
        self.assertEqual(len(self.sent), 1)
        self.assertIn("Q137_AUTHORITY_MISMATCH", self.sent[0])
        self.assertIn("current-config-identity:CURRENT_CONFIG_IDENTITY_MISMATCH", self.sent[0])
        rows = self.rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["kind"], rows[0]["level"], rows[0]["keys"], rows[0]["mode"], rows[0]["ok"]),
                         ("AUTHORITY", "P1", ["q137/authority-mismatch"], "live", True))
        marker = self.state / "q137-authority-mismatch.json"
        self.assertEqual(oct(marker.stat().st_mode & 0o777), "0o600")
        # The same episode, more agent cycles: no further sends, still refused loudly.
        for _ in range(3):
            self.assertEqual(self.run_gate("CURRENT_CONFIG_IDENTITY_MISMATCH"), 78)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(len(self.rows()), 1)
        self.assertEqual(self.execs, [])
        self.assertFalse((self.state / "heartbeat.json").exists())

    def test_failed_delivery_retries_until_one_notice_is_delivered(self):
        self.assertEqual(self.run_gate("X", ok=False), 78)
        self.assertFalse((self.state / "q137-authority-mismatch.json").exists())
        self.assertEqual(self.run_gate("X", ok=True), 78)
        self.assertEqual(self.run_gate("X", ok=True), 78)
        self.assertEqual(len(self.sent), 2)
        self.assertEqual([r["ok"] for r in self.rows()], [False, True])

    def test_recovery_runs_the_agent_and_a_new_episode_notifies_again(self):
        self.assertEqual(self.run_gate("CURRENT_CONFIG_IDENTITY_MISMATCH"), 78)
        self.assertEqual(self.run_gate(), 0)
        self.assertEqual(len(self.execs), 1)
        self.assertFalse((self.state / "q137-authority-mismatch.json").exists())
        resolved = sorted(self.state.glob("q137-authority-mismatch.resolved-*.json"))
        self.assertEqual(len(resolved), 1)
        self.assertEqual(json.loads(resolved[0].read_text())["schema"], "Q137_AUTHORITY_MISMATCH_V1")
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.run_gate("sender-authority"), 78)
        self.assertEqual(len(self.sent), 2)

    def test_dry_run_mode_never_sends(self):
        (self.home / "MODE").write_text("dry-run\n")
        self.assertEqual(self.run_gate("X"), 78)
        self.assertEqual(self.sent, [])
        self.assertEqual(self.rows()[0]["mode"], "dry-run")

    def test_transport_exception_is_a_failed_delivery_not_a_crash(self):
        def boom(text):
            raise OSError("down")
        self.assertEqual(self.gate.main(["run"], execv=lambda *a: None, send=boom,
                                        guard=self.guard("X")), 78)
        self.assertEqual(self.rows()[0]["ok"], False)


class RecoveryNoDeleteTest(unittest.TestCase):
    """Recovery = existence check + same-directory rename (AGENT_NO_DELETE_RULE addition 1).

    The gate never unlinks: the episode marker (fsync'd) is renamed, in the same
    directory, onto the gate's own output file q137-authority-mismatch.resolved-<UTC>.json,
    and only after checking that no file exists under that name.
    """
    NOW = datetime(2026, 12, 8, 1, 2, 3, tzinfo=timezone.utc)
    RESOLVED = "q137-authority-mismatch.resolved-20261208T010203Z.json"

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.state = pathlib.Path(self.td.name) / "state"
        self.state.mkdir()
        self.gate = load("q137_gate_recovery", "relay-alert-sender-gate.py")
        self.marker = self.state / "q137-authority-mismatch.json"
        self.marker.write_text('{"schema":"Q137_AUTHORITY_MISMATCH_V1"}\n')

    def tearDown(self):
        self.td.cleanup()

    def test_gate_source_has_no_delete_call(self):
        import ast
        tree = ast.parse((ROOT / "relay-alert-sender-gate.py").read_text())
        attrs = [node.func for node in ast.walk(tree)
                 if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)]
        os_calls = {f.attr for f in attrs if isinstance(f.value, ast.Name) and f.value.id == "os"}
        any_calls = {f.attr for f in attrs}
        for name in ("unlink", "remove", "rmdir", "removedirs", "link", "replace"):
            self.assertNotIn(name, os_calls)
        for name in ("unlink", "rmdir", "rmtree"):
            self.assertNotIn(name, any_calls)

    def test_recovery_renames_without_any_delete(self):
        calls = []
        real_rename, real_fsync = os.rename, os.fsync

        def rename(src, dst, *a, **k):
            calls.append(("rename", str(src), str(dst)))
            return real_rename(src, dst, *a, **k)

        def fsync(fd):
            calls.append(("fsync", fd))
            return real_fsync(fd)

        forbidden = AssertionError("delete call in recovery")
        with mock.patch.object(os, "unlink", side_effect=forbidden), \
                mock.patch.object(os, "remove", side_effect=forbidden), \
                mock.patch.object(os, "link", side_effect=forbidden), \
                mock.patch.object(os, "rename", side_effect=rename), \
                mock.patch.object(os, "fsync", side_effect=fsync):
            self.assertEqual(self.gate.handle_recovery(self.state, now=self.NOW), "RECOVERED")
        renames = [c for c in calls if c[0] == "rename"]
        self.assertEqual(renames, [("rename", str(self.marker), str(self.state / self.RESOLVED))])
        first_rename = calls.index(renames[0])
        self.assertTrue(any(c[0] == "fsync" for c in calls[:first_rename]), calls)  # fsync'd before the rename
        self.assertFalse(self.marker.exists())
        self.assertEqual(json.loads((self.state / self.RESOLVED).read_text())["schema"],
                         "Q137_AUTHORITY_MISMATCH_V1")

    def test_existing_resolved_file_is_never_replaced(self):
        taken = self.state / self.RESOLVED
        taken.write_text("earlier episode\n")
        self.assertEqual(self.gate.handle_recovery(self.state, now=self.NOW), "RECOVERED")
        self.assertEqual(taken.read_text(), "earlier episode\n")
        self.assertFalse(self.marker.exists())
        moved = self.state / "q137-authority-mismatch.resolved-20261208T010203Z-1.json"
        self.assertEqual(json.loads(moved.read_text())["schema"], "Q137_AUTHORITY_MISMATCH_V1")
        self.assertEqual(sorted(p.name for p in self.state.iterdir()),
                         sorted([self.RESOLVED, moved.name]))

    def test_install_doc_names_the_gate_output_files(self):
        doc = (ROOT / "relay-README.ERRATUM_1.md").read_text()
        section = doc.split("## Gate output files", 1)[1]
        for token in ("q137-authority-mismatch.json", "q137-authority-mismatch.resolved-<UTC>.json",
                      "messages.jsonl", "AGENT_NO_DELETE_RULE_20261201.md", "addition 1"):
            self.assertIn(token, section)


class WiringTest(unittest.TestCase):
    def test_dropin_replaces_execstart_with_the_gate_and_fails_loudly(self):
        text = (ROOT / "kayla-alert-agent-q137-authority.conf").read_text()
        parser = configparser.ConfigParser(strict=False, interpolation=None)
        parser.optionxform = str
        body = "\n".join(line for line in text.splitlines() if not line.startswith("#"))
        lines = [line.strip() for line in body.splitlines() if line.strip() and not line.startswith("[")]
        self.assertIn("[Service]", body)
        self.assertEqual(lines, [
            "EnvironmentFile=%E/kayla-alerts/q137-alert-release.env",
            "ExecStart=",
            "ExecStart=/usr/bin/python3 -I ${Q137_ALERT_CURRENT}/tools/q137_sender_gate.py run",
        ])
        self.assertNotIn("ExecCondition", text)
        self.assertIsNone(re.search(r"=\s*-", body))

    def test_successor_ships_the_gate_and_the_dropin(self):
        text = (ROOT / "relay-alert-successor.py").read_text()
        self.assertIn('("relay-alert-sender-gate.py", "tools/q137_sender_gate.py")', text)
        self.assertIn('("kayla-alert-agent-q137-authority.conf", '
                      '"systemd/kayla-alert-agent.service.d/q137-authority.conf")', text)

    def test_runbook_12_08_block_order_and_rollback(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        section = text.split("## Sender authority enforcement (12-08 release block)", 1)[1].split("\n## ", 1)[0]
        lines = section.splitlines()
        # Top-level (unindented) commands only; the rollback function body is indented.
        order = [r"^sha256sum -c relay-SHA256SUMS$",
                 r"^systemctl --user stop kayla-alert-agent\.timer$",
                 r"^sudo mv -Tf /opt/kayla-ops/\.q137-current-new /opt/kayla-ops/current$",
                 r'^python3 -I "\$RELEASE/tools/q137_runtime_tools\.py" release-marker-create',
                 r'^python3 -I "\$RELEASE/tools/q137_runtime_tools\.py" sender-authority-promote',
                 r'^install -m 0644 "\$RELEASE/systemd/kayla-alert-agent\.service\.d/q137-authority\.conf"',
                 r"^systemctl --user daemon-reload$",
                 r"^systemctl --user start kayla-alert-agent\.timer$",
                 r"^echo Q137_AUTHORITY_ENFORCED_OK$"]
        positions = []
        for pattern in order:
            hits = [i for i, line in enumerate(lines) if re.match(pattern, line)]
            self.assertEqual(len(hits), 1, pattern)
            positions.append(hits[0])
        self.assertEqual(positions, sorted(positions), dict(zip(order, positions)))
        self.assertIn("--handoff-snapshot", section)
        self.assertIn("q137-authority.conf.aside-", section)
        self.assertIsNone(re.search(r"^\s*test [^;\n]*&&", section, re.M))

    def test_readme_erratum_resolves_no_egress_meaning(self):
        original = " ".join((ROOT / "relay-README.md").read_text().split())
        self.assertIn("while `LIVE` alone may invoke the normal canonical agent service", original)
        erratum = (ROOT / "relay-README.ERRATUM_1.md").read_text()
        for token in ("relay-README.md", "validated_context()", "dry config", "NO_EGRESS",
                      "Q137_AUTHORITY_MISMATCH", "kayla-q137-alert-agent-no-egress.service"):
            self.assertIn(token, erratum)


if __name__ == "__main__":
    unittest.main()
