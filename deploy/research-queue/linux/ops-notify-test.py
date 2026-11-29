#!/usr/bin/env python3
"""ops-notify@.service acceptance (fixture-only, no network, no systemd needed).

Contract: ops-notify@.service is a thin template over the canonical
relay-alert@ trigger.  It adds no sender, no credential and no network path.
"""
import importlib.util
import re
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
DEPLOY = HERE.parent.parent
REPO = DEPLOY.parent
NOTIFY = HERE / "ops-notify@.service"
RELAY = HERE / "relay-alert@.service"


def parse_unit(path):
    """Minimal systemd unit parser: {section: [(key, value), ...]}."""
    sections, current = {}, None
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith(("#", ";")):
            continue
        if line.startswith("[") and line.endswith("]"):
            current = sections.setdefault(line[1:-1], [])
            continue
        key, sep, value = line.partition("=")
        if not sep or current is None:
            raise ValueError("UNIT_SYNTAX:%s:%s" % (path.name, raw))
        current.append((key.strip(), value.strip()))
    return sections


def values(unit, section, key):
    return [v for k, v in unit.get(section, []) if k == key]


def all_service_units():
    skip = {"node_modules", ".git"}
    return sorted(p for p in REPO.rglob("*.service")
                  if not skip & set(p.relative_to(REPO).parts))


class UnitSyntax(unittest.TestCase):
    def test_unit_exists_and_parses(self):
        self.assertTrue(NOTIFY.is_file(), "ops-notify@.service missing")
        unit = parse_unit(NOTIFY)
        self.assertEqual(set(unit), {"Unit", "Service"})
        self.assertEqual(values(unit, "Service", "Type"), ["oneshot"])
        self.assertEqual(len(values(unit, "Service", "ExecStart")), 1)
        self.assertTrue(values(unit, "Unit", "Description"))

    def test_thin_over_canonical_trigger_one_sender(self):
        unit, relay = parse_unit(NOTIFY), parse_unit(RELAY)
        # same canonical command and env as relay-alert@ (one sender)
        self.assertEqual(values(unit, "Service", "ExecStart"), values(relay, "Service", "ExecStart"))
        self.assertEqual(values(unit, "Service", "EnvironmentFile"),
                         values(relay, "Service", "EnvironmentFile"))
        self.assertIn("q137_dispatch.py", values(unit, "Service", "ExecStart")[0])
        text = "\n".join(l for l in NOTIFY.read_text(encoding="utf-8").splitlines()
                         if not l.lstrip().startswith("#"))
        for forbidden in ("Feishu", "feishu", "curl", "smtp", "webhook", "http://",
                          "https://", "kayla-alert-agent", "||"):
            self.assertNotIn(forbidden, text, forbidden)

    def test_fail_loud_no_silent_skip(self):
        unit = parse_unit(NOTIFY)
        self.assertFalse([k for k, _ in unit["Unit"] if k.startswith("Condition") or k.startswith("Assert")])
        for key in ("ExecStart", "EnvironmentFile"):
            for v in values(unit, "Service", key):
                self.assertFalse(v.startswith(("-", "@", ":", "+", "!")), "%s=%s" % (key, v))
        for key in ("ExecStartPre", "ExecStartPost", "ExecCondition", "SuccessExitStatus"):
            self.assertFalse(values(unit, "Service", key), key)

    def test_no_new_authority_or_network(self):
        unit = parse_unit(NOTIFY)
        self.assertEqual(values(unit, "Service", "RestrictAddressFamilies"), ["AF_UNIX"])
        self.assertEqual(values(unit, "Service", "NoNewPrivileges"), ["true"])
        self.assertEqual(values(unit, "Service", "ProtectSystem"), ["strict"])
        self.assertEqual(values(unit, "Service", "PrivateTmp"), ["true"])
        self.assertFalse(values(unit, "Service", "Environment"))
        self.assertEqual(values(unit, "Service", "EnvironmentFile"),
                         ["%E/kayla-alerts/q137-alert-release.env"])  # the one canonical env, no secrets of its own
        self.assertFalse(values(unit, "Install", "WantedBy"))

    def test_no_self_loop(self):
        unit = parse_unit(NOTIFY)
        self.assertFalse(values(unit, "Unit", "OnFailure"))
        self.assertFalse(values(unit, "Unit", "Requires"))

    def test_relay_alert_template_is_unchanged_contract(self):
        relay = parse_unit(RELAY)
        self.assertIn("q137_dispatch.py", values(relay, "Service", "ExecStart")[0])


class OnFailureWiring(unittest.TestCase):
    """Static: every OnFailure= target in the repo resolves to a defined template."""

    def test_every_onfailure_target_is_defined_in_repo(self):
        defined = {p.name for p in all_service_units()}
        seen = {}
        for path in all_service_units():
            unit = parse_unit(path)
            for target in values(unit, "Unit", "OnFailure"):
                for one in target.split():
                    seen.setdefault(one, []).append(path.name)
                    m = re.fullmatch(r"([a-z0-9-]+@)(%n|%N|[A-Za-z0-9_.:-]+?)(?:\.service)?", one)
                    self.assertTrue(m, "%s: odd OnFailure %s" % (path.name, one))
                    self.assertIn(m.group(1) + ".service", defined,
                                  "%s: OnFailure target template %s@.service undefined"
                                  % (path.name, m.group(1)))
        self.assertIn("ops-notify@%n.service", seen)
        self.assertIn("relay-alert@%n", seen)

    def test_known_consumers_wired_to_ops_notify(self):
        wired = {p.name for p in all_service_units()
                 if "ops-notify@%n.service" in values(parse_unit(p), "Unit", "OnFailure")}
        self.assertTrue({"ops-qrp-research-web.service", "ops-qrp-tunnel.service"} <= wired, wired)

    def test_ops_notify_and_relay_alert_never_chain_back(self):
        for path in (NOTIFY, RELAY):
            self.assertFalse(values(parse_unit(path), "Unit", "OnFailure"), path.name)

    def test_only_notify_template_names_relay_alert(self):
        # the one-sender rule: nothing but relay-alert@ itself + ops-notify@ triggers the dispatcher
        for path in all_service_units():
            if path.name in ("ops-notify@.service", "relay-alert@.service"):
                continue
            for _, cmd in parse_unit(path).get("Service", []):
                self.assertNotIn("q137_dispatch.py", cmd, path.name)


class DryRunMessagePath(unittest.TestCase):
    """OnFailure -> ops-notify@X -> q137_dispatch.py -> alert units.
    Dispatcher and systemctl are fixtures/mocks; sockets are blocked."""

    def load_dispatch(self):
        spec = importlib.util.spec_from_file_location("dispatch_dry", HERE / "relay-alert-dispatch.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    def expand(self, argv, instance):
        return [a.replace("%i", instance) for a in argv]

    def fixture_run(self, tmp, with_dispatcher, failing_unit="ops-qrp-tunnel.service"):
        """Simulate systemd: OnFailure=ops-notify@%n -> run the unit's ExecStart."""
        cur = Path(tmp) / "current"
        (cur / "tools").mkdir(parents=True)
        log = Path(tmp) / "dispatch.log"
        if with_dispatcher:
            (cur / "tools" / "q137_dispatch.py").write_text(
                "import sys\nopen(%r,'a').write('DISPATCH\\n')\n" % str(log))
        # %n of the failing unit -> instance -> OnFailure target name
        wiring = [v for p in all_service_units() if p.name == failing_unit
                  for v in values(parse_unit(p), "Unit", "OnFailure")]
        self.assertEqual(wiring, ["ops-notify@%n.service"])
        argv = values(parse_unit(NOTIFY), "Service", "ExecStart")[0].split()
        argv = [a.replace("${Q137_ALERT_CURRENT}", str(cur)).replace("%i", failing_unit)
                for a in argv]
        argv[0] = sys.executable
        with mock.patch.object(socket.socket, "connect", side_effect=AssertionError("NETWORK_USED")):
            proc = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
        return proc, log

    def test_failing_unit_produces_exactly_one_dispatch_record(self):
        for failing in ("ops-qrp-tunnel.service", "ops-qrp-research-web.service"):
            with tempfile.TemporaryDirectory(prefix="ops-notify-dry-") as tmp:
                proc, log = self.fixture_run(tmp, True, failing)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertEqual(log.read_text().splitlines(), ["DISPATCH"])

    def test_missing_dispatcher_fails_loudly(self):
        with tempfile.TemporaryDirectory(prefix="ops-notify-dry-") as tmp:
            proc, log = self.fixture_run(tmp, False)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn(b"q137_dispatch.py", proc.stderr)  # loud, names the missing file
            self.assertFalse(log.exists())  # and no fallback delivery

    def test_dispatcher_reaches_only_shadow_or_live_alert_units(self):
        relay_exec = values(parse_unit(RELAY), "Service", "ExecStart")[0]
        self.assertIn("q137_dispatch.py", relay_exec)
        dispatch = self.load_dispatch()
        for mode, expect in (
                ("NO_EGRESS", ["kayla-q137-alert-checks.service",
                               "kayla-q137-alert-agent-no-egress.service"]),
                ("LIVE", ["kayla-q137-alert-checks.service", "kayla-alert-agent.service"])):
            calls = []

            def fake_run(cmd, **kw):
                calls.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, b"", b"")

            ctx = mock.Mock(mode=mode)
            with mock.patch.object(dispatch.q137_guard, "validated_context", return_value=ctx), \
                    mock.patch.object(dispatch.subprocess, "run", side_effect=fake_run), \
                    mock.patch.object(socket.socket, "connect",
                                      side_effect=AssertionError("NETWORK_USED")):
                self.assertEqual(dispatch.main(), 0)
            self.assertEqual([c[-1] for c in calls], expect, mode)
            for c in calls:
                self.assertEqual(c[:4], ["/usr/bin/systemctl", "--user", "start", "--wait"])

    def test_failure_of_relay_path_fails_closed_not_silently(self):
        dispatch = self.load_dispatch()
        ctx = mock.Mock(mode="LIVE")
        with mock.patch.object(dispatch.q137_guard, "validated_context", return_value=ctx), \
                mock.patch.object(dispatch.subprocess, "run",
                                  return_value=subprocess.CompletedProcess([], 3, b"", b"")):
            self.assertEqual(dispatch.main(), 3)
        with mock.patch.object(dispatch.q137_guard, "validated_context",
                               side_effect=ValueError("MARKER_INVALID")):
            self.assertEqual(dispatch.main(), 78)


if __name__ == "__main__":
    unittest.main()
