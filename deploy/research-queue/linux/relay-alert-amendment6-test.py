#!/usr/bin/env python3
"""Red-first acceptance for #137 alert amendment 6."""
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest import mock
from datetime import datetime, timezone


ROOT = pathlib.Path(__file__).resolve().parent


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Amendment6Test(unittest.TestCase):
    def test_disabled_is_not_applicable_before_service_or_status(self):
        projection = load("q137_projection_a6", "relay-alert-projection.py")
        timer = (0, {"LoadState": "loaded", "UnitFileState": "disabled", "ActiveState": "inactive"})
        broken_service = (1, {})
        active, reason, _ = projection.evaluate(
            "relay", broken_service, timer, None, datetime.now(timezone.utc))
        self.assertIsNone(active)
        self.assertEqual(reason, "NOT_APPLICABLE")

    def test_three_rules_are_dry_run_and_cardinality_is_explicit(self):
        successor = load("q137_successor_a6", "relay-alert-successor.py")
        rules = {"sources": {}, "rules": {}}
        successor.add_q137_rules(rules)
        self.assertEqual(set(rules["rules"]), {
            "qrp-relay-runtime", "qrp-trl-registrar-runtime", "qrp-alert-self-audit"})
        self.assertTrue(all(row["dryRun"] is True for row in rules["rules"].values()))
        self.assertTrue(rules["sources"]["qrp-runtime"]["dryRun"])

    def test_guard_requires_release_ready_authority_agent_timer_and_mode(self):
        guard = load("q137_guard_a6", "relay-alert-guard.py")
        good = {
            "release": {"schema": "Q137_RELEASE_READY_V1", "manifestSha256": "a" * 64,
                        "dryRunConfigSha256": "b" * 64,
                        "liveConfigSha256": "e" * 64, "envSha256": "d" * 64},
            "authority": {"schema": "Q137_SENDER_AUTHORITY_V1", "macSenders": 0,
                          "linuxSenders": 1, "agentTimerEnabled": True,
                          "mode": "NO_EGRESS", "finalStateSha256": "c" * 64,
                          "senderReadbackSha256": "f" * 64},
        }
        self.assertEqual(guard.validate_documents(good["release"], good["authority"]), "NO_EGRESS")
        for field, value in (("macSenders", 1), ("linuxSenders", 0),
                             ("agentTimerEnabled", False), ("mode", "UNKNOWN")):
            bad = dict(good["authority"])
            bad[field] = value
            with self.assertRaises(ValueError):
                guard.validate_documents(good["release"], bad)

    def test_trigger_is_scoped_and_guarded(self):
        text = (ROOT / "relay-alert@.service").read_text()
        self.assertIn("relay-alert-guard.py", text)
        self.assertIn("q137_dispatch.py", text)
        self.assertNotIn("kayla-alert-checks.service", text)
        dispatch = load("q137_dispatch_a6", "relay-alert-dispatch.py")
        self.assertEqual(dispatch.services_for_mode("NO_EGRESS"), (
            "kayla-q137-alert-checks.service", "kayla-q137-alert-agent-no-egress.service"))
        self.assertEqual(dispatch.services_for_mode("LIVE"), (
            "kayla-q137-alert-checks.service", "kayla-alert-agent.service"))
        no_egress = (ROOT / "kayla-q137-alert-agent-no-egress.service").read_text()
        self.assertIn("agent.py run --dry-run", no_egress)
        self.assertIn("RestrictAddressFamilies=AF_UNIX", no_egress)

    def test_dispatch_uses_one_immutable_guard_context(self):
        dispatch = load("q137_dispatch_atomic_a6", "relay-alert-dispatch.py")
        context = dispatch.q137_guard.ValidationContext(
            mode="NO_EGRESS", manifest_sha256="a" * 64,
            config_sha256="b" * 64, env_sha256="c" * 64)
        with mock.patch.object(dispatch.q137_guard, "validated_context", return_value=context), \
                mock.patch.object(dispatch.q137_guard, "_read_regular_0600",
                                  side_effect=AssertionError("dispatcher reread mutable marker")), \
                mock.patch.object(dispatch.subprocess, "run") as run:
            run.return_value.returncode = 0
            self.assertEqual(dispatch.main(), 0)
        self.assertEqual([call.args[0][-1] for call in run.call_args_list], [
            "kayla-q137-alert-checks.service", "kayla-q137-alert-agent-no-egress.service"])

    def test_ready_and_q137_release_markers_are_separate(self):
        env = (ROOT / "relay-alert-env.example").read_text()
        self.assertIn("Q137_ALERT_RUNNER_READY=", env)
        self.assertIn("Q137_ALERT_RELEASE_READY=", env)
        self.assertIn("Q137_ALERT_SENDER_AUTHORITY=", env)
        self.assertNotEqual(
            next(x for x in env.splitlines() if x.startswith("Q137_ALERT_RUNNER_READY=")),
            next(x for x in env.splitlines() if x.startswith("Q137_ALERT_RELEASE_READY=")))

    def test_final_reconcile_requires_quiesced_snapshot_and_fresh_destination(self):
        tools = load("q137_runtime_a6", "relay-alert-runtime-tools.py")
        source = {"schema": "Q137_FINAL_STATE_SNAPSHOT_V1",
                  "capturedAt": datetime.now(timezone.utc).isoformat(),
                  "macSenderAbsent": True,
                  "capturedAfterBootout": True, "transportReceiptSha256": "e" * 64,
                  "macBootoutReadbackSha256": "d" * 64,
                  "agentState": tools.empty_agent_state()}
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            src, dst = root / "source.json", root / "published"
            src.write_text(json.dumps(source)); src.chmod(0o600)
            result = tools.final_reconcile(str(src), str(dst))
            self.assertEqual(result, "CREATED")
            with self.assertRaises(ValueError):
                tools.final_reconcile(str(src), str(dst))

    def test_reconciled_state_path_is_the_bound_agent_state(self):
        env = (ROOT / "relay-alert-env.example").read_text()
        state = next(line.split("=", 1)[1] for line in env.splitlines()
                     if line.startswith("ALERTS_STATE="))
        runbook = (ROOT / "relay-alert-runbook.md").read_text()
        no_egress = (ROOT / "kayla-q137-alert-agent-no-egress.service").read_text()
        self.assertIn('"$FINAL_STATE_SNAPSHOT" "$FINAL_STATE"', runbook)
        self.assertIn("StateDirectory=kayla-alerts-q137-no-egress\n", no_egress)
        successor = (ROOT / "relay-alert-successor.py").read_text()
        self.assertIn("Environment=ALERTS_STATE=%h/.local/state/kayla-alerts", successor)

    def test_successor_keeps_canonical_producers_and_sender_on_one_live_state_tree(self):
        successor = (ROOT / "relay-alert-successor.py").read_text()
        runbook = (ROOT / "relay-alert-runbook.md").read_text()
        no_egress = (ROOT / "kayla-q137-alert-agent-no-egress.service").read_text()
        self.assertNotIn("kayla-alerts-v4", successor)
        self.assertNotIn("kayla-alerts-v4", runbook)
        self.assertIn(
            "prepare-no-egress-state %h/.local/state/kayla-alerts ", no_egress)
        self.assertIn(
            "Environment=ALERTS_STATE=%h/.local/state/kayla-alerts-q137-no-egress",
            no_egress)

    def test_no_egress_uses_private_state_and_production_has_no_test_scratch(self):
        no_egress = (ROOT / "kayla-q137-alert-agent-no-egress.service").read_text()
        checks = (ROOT / "kayla-q137-alert-checks.service").read_text()
        self.assertIn(
            "Environment=ALERTS_STATE=%h/.local/state/kayla-alerts-q137-no-egress",
            no_egress)
        self.assertIn("StateDirectory=kayla-alerts-q137-no-egress\n", no_egress)
        self.assertNotIn("ReadWritePaths=", no_egress)
        self.assertNotIn("q73-test", no_egress + checks)

    def test_no_egress_prepares_inside_the_only_writable_state_leaf(self):
        unit = (ROOT / "kayla-q137-alert-agent-no-egress.service").read_text()
        self.assertIn(
            "Environment=ALERTS_STATE=%h/.local/state/kayla-alerts-q137-no-egress/state",
            unit)
        self.assertIn(
            "prepare-no-egress-state %h/.local/state/kayla-alerts "
            "%h/.local/state/kayla-alerts-q137-no-egress/state", unit)
        # R5-1: the StateDirectory alone grants write; no redundant leaf
        # ReadWritePaths= (a non-'-' missing path or a bind-mount point).
        self.assertIn("StateDirectory=kayla-alerts-q137-no-egress\n", unit)
        self.assertNotIn("ReadWritePaths=", unit)

    def test_enabled_inactive_never_run_is_not_applicable_but_failure_still_alerts(self):
        projection = load("q137_projection_unstarted_a6", "relay-alert-projection.py")
        enabled = (0, {"LoadState": "loaded", "UnitFileState": "enabled",
                       "ActiveState": "active"})
        never = (0, {"LoadState": "loaded", "ActiveState": "inactive",
                     "Result": "success", "ExecMainStatus": "0", "InvocationID": ""})
        self.assertEqual(
            projection.evaluate("relay", never, enabled, None, datetime.now(timezone.utc))[:2],
            (None, "NOT_APPLICABLE"))
        inactive = (0, dict(enabled[1], ActiveState="inactive"))
        self.assertEqual(
            projection.evaluate("relay", never, inactive, None, datetime.now(timezone.utc))[:2],
            (None, "NOT_APPLICABLE"))
        failed = (0, dict(never[1], Result="failed", ExecMainStatus="1",
                          InvocationID="failed-invocation"))
        active, reason, _ = projection.evaluate(
            "relay", failed, inactive, None, datetime.now(timezone.utc))
        self.assertTrue(active)
        self.assertIn(reason, ("TIMER_NOT_ACTIVE", "SERVICE_FAILED"))

    def test_workloads_are_not_silently_guarded_by_sender_maintenance(self):
        for name in ("relay-linux.service", "trl-registrar-linux.service"):
            text = (ROOT / name).read_text()
            self.assertIn("q137-alert-release.env", text)
            self.assertIn("q137_guard.py --workload", text)
            self.assertNotIn("SENDER_AUTHORITY", text)
            self.assertIn("OnFailure=relay-alert@%n", text)

    def test_successor_contains_timers_and_dry_and_live_configs(self):
        text = (ROOT / "relay-alert-successor.py").read_text()
        self.assertIn('(\"relay-linux.timer\", \"q137-units/relay-linux.timer\")', text)
        self.assertIn('(\"trl-registrar-linux.timer\", \"q137-units/trl-registrar-linux.timer\")', text)
        self.assertIn('out / "config-live" / "rules.json"', text)
        self.assertIn("promote_q137_rules", text)
        successor = load("q137_successor_promotion_a6", "relay-alert-successor.py")
        rules = {"sources": {"existing": {"dryRun": False}},
                 "rules": {"existing": {"dryRun": False}}}
        successor.add_q137_rules(rules)
        live = successor.promote_q137_rules(rules)
        self.assertTrue(rules["sources"]["qrp-runtime"]["dryRun"])
        self.assertFalse(live["sources"]["qrp-runtime"]["dryRun"])
        self.assertEqual(live["sources"]["existing"], rules["sources"]["existing"])
        self.assertEqual(live["rules"]["existing"], rules["rules"]["existing"])

    def test_runtime_tools_produce_readback_promotion_and_pointer_state(self):
        text = (ROOT / "relay-alert-runtime-tools.py").read_text()
        for command in ("runner-ready-create", "sender-readback-create", "sender-authority-promote",
                        "pointer-state-create", "pointer-target"):
            self.assertIn(command, text)
        runbook = (ROOT / "relay-alert-runbook.md").read_text()
        self.assertIn("sender-readback-create", runbook)
        self.assertIn("sender-authority-promote", runbook)
        self.assertIn("pointer-state-create", runbook)
        self.assertIn("pointer-target", runbook)

    def test_phase2_gates_credentials_and_real_no_incident_transport(self):
        tools = load("q137_transport_gate_a6", "relay-alert-runtime-tools.py")
        with tempfile.TemporaryDirectory() as td:
            env = pathlib.Path(td) / "feishu.env"
            env.write_text(
                "FEISHU_ALERT_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/redacted\n"
                "FEISHU_ALERT_SIGN_SECRET=redacted\n")
            env.chmod(0o600)
            self.assertEqual(tools.credential_gate(env), "CREDENTIALS_PRESENT")
            env.write_text("FEISHU_ALERT_WEBHOOK_URL=x\n")
            with self.assertRaisesRegex(ValueError, "CREDENTIAL_KEYS_INVALID"):
                tools.credential_gate(env)
        text = (ROOT / "relay-alert-runbook.md").read_text()
        preflight = text.split("## Phase 2 credential and transport preflight", 1)[1].split(
            "## Serialized Phase 2 handoff", 1)[0]
        self.assertIn("credential-gate", preflight)
        self.assertIn("transport-health", preflight)
        phase2 = text.split("## Serialized Phase 2 handoff", 1)[1].split(
            "## Scoped no-egress chain", 1)[0]
        self.assertGreater(phase2.index("transport-health"),
                           phase2.index("enable --now kayla-alert-agent.timer"))
        self.assertNotIn("FEISHU_ALERT_WEBHOOK_URL=", text)
        self.assertNotIn("FEISHU_ALERT_SIGN_SECRET=", text)

    def test_runner_ready_has_one_create_only_producer_and_runner_env_keys_are_frozen(self):
        tools = load("q137_runner_ready_a6", "relay-alert-runtime-tools.py")
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            release = root / "release"; config = root / "config"
            release.mkdir(); config.mkdir()
            ready = root / "RUNNER_READY"
            self.assertEqual(tools.runner_ready_create(ready, release, config), "CREATED")
            self.assertEqual(json.loads(ready.read_text()), {
                "schema": "KAYLA_ALERT_RUNNER_READY_V1",
                "release": str(release), "config": str(config)})
            with self.assertRaises(ValueError):
                tools.runner_ready_create(ready, release, config)
        runbook = (ROOT / "relay-alert-runbook.md").read_text()
        for key in ("MAIN_MAC_SSH_TARGET", "MAIN_MAC_SSH_KEY", "QRP_DATA_DIR"):
            self.assertIn(key, runbook)

    def test_no_egress_state_copy_does_not_mutate_live_state(self):
        tools = load("q137_runtime_private_a6", "relay-alert-runtime-tools.py")
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            live = root / "live"
            private = root / "private"
            (live / "checks").mkdir(parents=True)
            (live / "agent-state.json").write_text('{"live":true}\n')
            (live / "checks" / "qrp-runtime.json").write_text('{"ok":true}\n')
            before = (live / "agent-state.json").read_bytes()
            self.assertEqual(tools.prepare_no_egress_state(live, private), "PREPARED")
            (private / "agent-state.json").write_text('{"private":true}\n')
            self.assertEqual((live / "agent-state.json").read_bytes(), before)

    def test_sender_readback_and_live_promotion_are_executable(self):
        tools = load("q137_runtime_promotion_a6", "relay-alert-runtime-tools.py")
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            state = root / "agent-state.json"
            dry = root / "dry.json"
            live = root / "live.json"
            manifest = root / "manifest.json"
            env = root / "env"
            for path, value in ((state, tools.empty_agent_state()), (dry, {"dry": True}),
                                (live, {"dry": False}), (manifest, {"manifest": 1})):
                path.write_text(json.dumps(value) + "\n"); path.chmod(0o600)
            env.write_text("SAFE=1\n"); env.chmod(0o600)
            release = root / "release.json"
            tools.marker_create(release, {
                "schema": "Q137_RELEASE_READY_V1",
                "manifestSha256": tools.sha256_file(manifest),
                "dryRunConfigSha256": tools.sha256_file(dry),
                "liveConfigSha256": tools.sha256_file(live),
                "envSha256": tools.sha256_file(env),
            })
            readback = root / "readback.json"
            mac = root / "mac.json"
            mac.write_text(json.dumps({
                "schema": "Q137_MAC_SENDER_OBSERVATION_V1",
                "observedAt": datetime.now(timezone.utc).isoformat(), "macSenders": 0,
                "stdoutSha256": "a" * 64,
            }) + "\n"); mac.chmod(0o600)
            enabled = mock.Mock(returncode=0, stdout="enabled\n", stderr="")
            active = mock.Mock(returncode=0, stdout="active\n", stderr="")
            with mock.patch.object(tools.subprocess, "run", side_effect=(enabled, active)):
                self.assertEqual(tools.sender_readback_create(
                    readback, mac, "kayla-alert-agent.timer"), "CREATED")
            authority = root / "authority.json"
            tools.marker_create(authority, tools._authority_document("NO_EGRESS", state, readback))
            self.assertEqual(tools.authority_promote(
                authority, state, readback, release, live, "abc123"), "PROMOTED")
            self.assertEqual(json.loads(authority.read_text())["mode"], "LIVE")
            self.assertEqual(tools.authority_rollback(authority, "abc123"), "ROLLED_BACK")
            self.assertEqual(json.loads(authority.read_text())["mode"], "NO_EGRESS")

    # --- q137-ob4d-state-check: promotion after natural agent cycles -------------
    def _handoff_fixture(self, root):
        """Handoff as the runbook does it: final-reconcile from the snapshot, then the
        NO_EGRESS authority hashes the reconciled agent-state.json."""
        tools = load("q137_runtime_ob4d", "relay-alert-runtime-tools.py")
        snapshot = root / "final-snapshot.json"
        snapshot.write_text(json.dumps({
            "schema": "Q137_FINAL_STATE_SNAPSHOT_V1",
            "capturedAt": datetime.now(timezone.utc).isoformat(),
            "macSenderAbsent": True, "capturedAfterBootout": True,
            "macBootoutReadbackSha256": "d" * 64, "transportReceiptSha256": "e" * 64,
            "agentState": tools.empty_agent_state()}) + "\n")
        snapshot.chmod(0o600)
        state_dir = root / "kayla-alerts"
        self.assertEqual(tools.final_reconcile(str(snapshot), str(state_dir)), "CREATED")
        state = state_dir / "agent-state.json"
        live, manifest, dry, env = root / "live.json", root / "manifest.json", root / "dry.json", root / "env"
        for path, value in ((dry, {"dry": True}), (live, {"dry": False}), (manifest, {"manifest": 1})):
            path.write_text(json.dumps(value) + "\n"); path.chmod(0o600)
        env.write_text("SAFE=1\n"); env.chmod(0o600)
        release = root / "release.json"
        tools.marker_create(release, {
            "schema": "Q137_RELEASE_READY_V1", "manifestSha256": tools.sha256_file(manifest),
            "dryRunConfigSha256": tools.sha256_file(dry), "liveConfigSha256": tools.sha256_file(live),
            "envSha256": tools.sha256_file(env)})
        readback = root / "readback.json"
        tools.marker_create(readback, {"schema": "Q137_SENDER_READBACK_V1", "macSenders": 0,
                                       "linuxSenders": 1, "agentTimerEnabled": True})
        authority = root / "authority.json"
        tools.marker_create(authority, tools._authority_document("NO_EGRESS", state, readback))
        handoff_sha = json.loads(authority.read_text())["finalStateSha256"]
        return tools, snapshot, state, readback, release, live, authority, handoff_sha

    @staticmethod
    def _agent_cycle(state):
        """What every canonical agent run does (agent.py run_once -> Engine.finish ->
        write_json_atomic): runs += 1, lastRunAt, sourceAt, rewritten in place."""
        doc = json.loads(state.read_text())
        doc["runs"] += 1
        doc["lastRunAt"] = datetime.now(timezone.utc).isoformat()
        doc["sourceAt"]["meta"] = doc["lastRunAt"]
        tmp = state.with_name(".agent-state.tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n")
        os.replace(tmp, state)

    def test_ob4d_promotion_survives_agent_cycles_with_handoff_snapshot(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            tools, snapshot, state, readback, release, live, authority, handoff_sha = self._handoff_fixture(root)
            self._agent_cycle(state); self._agent_cycle(state)
            self.assertNotEqual(tools.sha256_file(state), handoff_sha)
            # The whole-file comparison alone still refuses (unchanged behaviour without the snapshot).
            with self.assertRaisesRegex(ValueError, "FINAL_STATE_CHANGED"):
                tools.authority_promote(authority, state, readback, release, live, "ab01")
            self.assertEqual(json.loads(authority.read_text())["mode"], "NO_EGRESS")
            self.assertEqual(tools.authority_promote(
                authority, state, readback, release, live, "ab02", handoff_snapshot=snapshot), "PROMOTED")
            promoted = json.loads(authority.read_text())
            self.assertEqual(promoted["mode"], "LIVE")
            self.assertEqual(promoted["finalStateSha256"], handoff_sha)
            guard = load("q137_guard_ob4d", "relay-alert-guard.py")
            self.assertEqual(guard.validate_documents(json.loads(release.read_text()), promoted), "LIVE")
            self.assertEqual(tools.authority_rollback(authority, "ab02"), "ROLLED_BACK")
            self.assertEqual(json.loads(authority.read_text())["mode"], "NO_EGRESS")

    def test_ob4d_promotion_cli_takes_handoff_snapshot(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            tools, snapshot, state, readback, release, live, authority, _ = self._handoff_fixture(root)
            self._agent_cycle(state)
            with mock.patch("sys.stdout"):
                self.assertEqual(tools.main([
                    "sender-authority-promote", str(authority), str(state), str(readback), str(release),
                    str(live), "--suffix", "ab03", "--handoff-snapshot", str(snapshot)]), 0)
            self.assertEqual(json.loads(authority.read_text())["mode"], "LIVE")

    def test_ob4d_promotion_still_refuses_a_real_state_change(self):
        def other_snapshot(root, tools):
            other = root / "other-snapshot.json"
            agent_state = tools.empty_agent_state(); agent_state["runs"] = 5
            doc = json.loads((root / "final-snapshot.json").read_text()); doc["agentState"] = agent_state
            other.write_text(json.dumps(doc) + "\n"); other.chmod(0o600)
            return other
        def re_reconciled(state):
            marker = state.with_name(".q137-final-reconcile")
            marker.write_text("f" * 64 + "\n")
        def wiped(state):
            marker = state.with_name(".q137-final-reconcile")
            marker.rename(state.with_name("marker.aside"))
        def corrupt(state):
            state.write_text('{"schema":"ALERT_AGENT_STATE_V1","runs":"x"}\n')
        cases = {"different handoff snapshot": "snapshot", "state dir re-reconciled": re_reconciled,
                 "state dir wiped (no reconcile marker)": wiped, "agent state no longer valid": corrupt}
        for name, change in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as td:
                root = pathlib.Path(td)
                tools, snapshot, state, readback, release, live, authority, _ = self._handoff_fixture(root)
                self._agent_cycle(state)
                if change == "snapshot":
                    snapshot = other_snapshot(root, tools)
                else:
                    change(state)
                before = authority.read_bytes()
                with self.assertRaisesRegex(ValueError, "FINAL_STATE_CHANGED"):
                    tools.authority_promote(authority, state, readback, release, live, "ab04",
                                            handoff_snapshot=snapshot)
                self.assertEqual(authority.read_bytes(), before)
                self.assertFalse(authority.with_name("authority.json.retired-ab04").exists())

    def test_runbook_promotion_passes_the_handoff_snapshot(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        section = text.split("## Deterministic LIVE promotion", 1)[1].split("## Rollback", 1)[0]
        self.assertIn('test -n "$FINAL_STATE_SNAPSHOT"; test -f "$FINAL_STATE_SNAPSHOT"', section)
        self.assertIn('--handoff-snapshot "$FINAL_STATE_SNAPSHOT"', section)

    def test_runbook_serializes_quiesce_reconcile_publish_promote_and_exact_readbacks(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        quiesce = text.index("stop kayla-alert-agent.timer")
        reconcile = text.index("final-reconcile")
        switch = text.index("mv -Tf /opt/kayla-ops/.q137-current-new")
        promote = text.index("sender-authority-promote")
        self.assertLess(quiesce, reconcile)
        self.assertLess(reconcile, switch)
        self.assertLess(switch, promote)
        for unit in ("relay-linux.timer", "trl-registrar-linux.timer"):
            self.assertIn(f'is-enabled "{unit}"', text)
            self.assertIn(f'is-active "{unit}"', text)
        self.assertNotIn("is-enabled relay-linux.timer trl-registrar-linux.timer", text)
        self.assertNotIn("is-active relay-linux.timer trl-registrar-linux.timer", text)

    def test_live_promotion_is_quiesced_authority_first_and_has_failure_rollback(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        section = text.split("## Deterministic LIVE promotion", 1)[1].split("## Rollback", 1)[0]
        stop = section.index("stop kayla-alert-agent.timer")
        promote = section.index("sender-authority-promote")
        publish = section.index("mv -Tf /opt/kayla-ops/config/.q137-live-new")
        restart = section.index("start kayla-alert-agent.timer", publish)
        self.assertLess(stop, promote)
        self.assertLess(promote, publish)
        self.assertLess(publish, restart)
        self.assertIn("trap", section)
        self.assertIn("sender-authority-rollback", section)

    def test_runbook_binds_reviewed_successor_and_installs_create_only(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        self.assertIn('test -n "$REVIEWED_SUCCESSOR"', text)
        self.assertIn('test -d "$REVIEWED_SUCCESSOR"', text)
        self.assertIn('"$REVIEWED_SUCCESSOR"/. "$RELEASE"/', text)
        for target in ("$RELEASE", "$CONFIG_DRY", "$CONFIG_LIVE"):
            self.assertIn(f'test ! -e "{target}"', text)
        self.assertIn('sudo mkdir -- "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE"', text)
        self.assertNotIn('install -d -o root -g root -m 0755 "$RELEASE"', text)
        self.assertNotIn("REVIEWED_SUCCESSOR/.", text)

    def test_final_snapshot_has_explicit_maximum_age_and_rejects_stale_capture(self):
        tools = load("q137_runtime_snapshot_age_a6", "relay-alert-runtime-tools.py")
        self.assertGreater(tools.MAX_FINAL_SNAPSHOT_AGE.total_seconds(), 0)
        source = {
            "schema": "Q137_FINAL_STATE_SNAPSHOT_V1",
            "capturedAt": "2000-01-01T00:00:00Z",
            "macSenderAbsent": True,
            "capturedAfterBootout": True,
            "transportReceiptSha256": "e" * 64,
            "macBootoutReadbackSha256": "d" * 64,
            "agentState": tools.empty_agent_state(),
        }
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            src, dst = root / "source.json", root / "published"
            src.write_text(json.dumps(source)); src.chmod(0o600)
            with self.assertRaisesRegex(ValueError, "FINAL_SNAPSHOT_STALE"):
                tools.final_reconcile(str(src), str(dst))

    def test_final_reconcile_atomically_publishes_into_canonical_tree(self):
        tools = load("q137_runtime_canonical_publish_a6", "relay-alert-runtime-tools.py")
        source = {
            "schema": "Q137_FINAL_STATE_SNAPSHOT_V1",
            "capturedAt": datetime.now(timezone.utc).isoformat(),
            "macSenderAbsent": True,
            "capturedAfterBootout": True,
            "transportReceiptSha256": "e" * 64,
            "macBootoutReadbackSha256": "d" * 64,
            "agentState": dict(tools.empty_agent_state(), runs=9),
        }
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            src, live = root / "source.json", root / "kayla-alerts"
            (live / "checks").mkdir(parents=True)
            (live / "checks" / "five-machine.json").write_text('{"current":true}\n')
            (live / "agent-state.json").write_text(
                json.dumps(tools.empty_agent_state()) + "\n")
            src.write_text(json.dumps(source)); src.chmod(0o600)
            self.assertEqual(tools.final_reconcile(str(src), str(live)), "PUBLISHED")
            self.assertEqual(
                json.loads((live / "agent-state.json").read_text())["runs"], 9)
            self.assertEqual(
                (live / "checks" / "five-machine.json").read_text(), '{"current":true}\n')
            self.assertTrue((root / ("kayla-alerts.pre-q137-" + "e" * 16)).is_dir())
            with self.assertRaisesRegex(ValueError, "FINAL_RECONCILE_ALREADY_PUBLISHED"):
                tools.final_reconcile(str(src), str(live))

    def test_weaker_superseded_helpers_are_removed(self):
        self.assertFalse((ROOT / "relay-alert-preflight.py").exists())
        self.assertFalse((ROOT / "relay-alert-audit.py").exists())

    def test_latest_reviews_have_an_explicit_finding_crosswalk(self):
        path = ROOT / "relay-alert-review-crosswalk.json"
        self.assertTrue(path.is_file())
        doc = json.loads(path.read_text())
        self.assertEqual(doc["schema"], "Q137_REVIEW_CROSSWALK_V1")
        self.assertEqual(doc["sonnetR2Sha256"],
                         "a2826d5860e24df789137edd45bece87db735f1dcd942ccfe3bac5cc055a2ab4")
        self.assertEqual(doc["codexFinalSha256"],
                         "1ebfc014a0f93d7d20e83354db2ef76f50392dc9524b31ffd20c3f52abfdff25")
        self.assertEqual(doc["b785500FinalSha256"],
                         "cb2db14d23c7134cc71a1e60bb6716926e8f2c8ffb67c156dfc2dda3b1192f22")
        self.assertEqual(set(doc["b785500Findings"]), {
            "P1-1", "P1-2", "P2-1", "P2-2", "P2-3"})
        self.assertEqual(set(doc["findings"]), {
            *(f"P1-{index}" for index in range(1, 6)),
            *(f"P2-{index}" for index in range(1, 8)),
        })

    def test_divergence_observation_ids_are_episode_scoped(self):
        projection = load("q137_projection_episode_a6", "relay-alert-projection.py")
        now = datetime.now(timezone.utc)
        first = projection.divergence_episode(
            "rule", True, False, None, now)
        repeated = projection.divergence_episode(
            "rule", True, False, first, now)
        recovered = projection.divergence_episode(
            "rule", False, False, first, now)
        later = projection.divergence_episode(
            "rule", True, False, recovered, now.replace(microsecond=1))
        self.assertEqual(first["observationId"], repeated["observationId"])
        self.assertIsNone(recovered)
        self.assertNotEqual(first["observationId"], later["observationId"])

    def test_bounded_records_dedupe_and_cap(self):
        records = load("q137_records_a6", "relay-alert-records.py")
        with tempfile.TemporaryDirectory() as td:
            path = pathlib.Path(td) / "events.jsonl"
            for index in range(records.MAX_RECORDS + 20):
                records.append_bounded(path, {"observationId": str(index), "value": index})
            before = path.read_bytes()
            records.append_bounded(path, {"observationId": str(records.MAX_RECORDS + 19), "value": 9})
            self.assertEqual(path.read_bytes(), before)
            self.assertLessEqual(len(path.read_text().splitlines()), records.MAX_RECORDS)
            self.assertLessEqual(path.stat().st_size, records.MAX_BYTES)

    def test_successor_manifest_is_reproducible_and_binds_runtime(self):
        successor = load("q137_successor_manifest_a6", "relay-alert-successor.py")
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            (root / "alerts").mkdir(); (root / "config").mkdir(); (root / "systemd").mkdir()
            (root / "alerts" / "a.py").write_text("x\n")
            (root / "config" / "rules.json").write_text("{}\n")
            (root / "systemd" / "x.service").write_text("[Service]\n")
            first = successor.manifest_document(root)
            second = successor.manifest_document(root)
            self.assertEqual(first, second)
            self.assertIn("markerSchemas", first)
            self.assertIn("systemd/x.service", first["outputs"])

    def test_runbook_uses_isolated_commands_and_has_full_phase3(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        for token in ("python3 -I", "daemon-reload", "NO_EGRESS", "final-reconcile",
                      "SENDER_AUTHORITY", "rollback", "RUNNER_READY"):
            self.assertIn(token, text)
        self.assertNotIn("unlink RUNNER_READY", text)
        no_egress = text.split("## Scoped no-egress chain", 1)[1].split("## Rollback", 1)[0]
        self.assertNotIn("start --wait kayla-alert-agent.service", no_egress)
        self.assertIn("relay-alert@", no_egress)
        for token in ("audit-runtime", 'test "$MANIFEST_SHA" =',
                      'test "$CONFIG_SHA" =', 'test "$QRP_HEAD" ='):
            self.assertIn(token, text)

    def test_isolated_chain_harness_exists(self):
        text = (ROOT / "relay-alert-isolated-systemd-test.sh").read_text()
        for token in ("systemd/user", "daemon-reload", "OnFailure", "NO_EGRESS",
                      "relay-alert@", "q137-a6-checks-"):
            self.assertIn(token, text)
        self.assertNotIn("systemd-run --user", text)
        self.assertNotIn('ExecStartPre=/usr/bin/test -f $gate', text)
        self.assertNotIn("handler.sh", text)
        self.assertIn("q137_dispatch.py", text)
        self.assertIn("Q137_ALERT_NO_EGRESS_SERVICE", text)
        self.assertIn("agent.py run --dry-run", text)

    def test_full_runbook_rehearsal_reproduces_v13_and_checks_zero_mutation(self):
        text = (ROOT / "relay-alert-runbook-rehearsal.sh").read_text()
        for token in ("releases/v13", "PATH_PREFIX", "FragmentPath",
                      "pointer-state-create", "final-reconcile", "sender-authority-promote",
                      "--workload", "ROLLBACK=PASS", "PRODUCTION_MUTATION=ZERO"):
            self.assertIn(token, text)
        self.assertIn("enable --runtime --now", text)

    def test_r4_rehearsal_loads_production_units_and_all_recovery_branches(self):
        text = (ROOT / "relay-alert-runbook-rehearsal.sh").read_text()
        self.assertNotIn("ExecStart=/bin/true", text)
        self.assertNotIn("85cbe113", text)
        for token in (
                "FragmentPath", "FORWARD_NO_EGRESS=PASS", "FORWARD_LIVE=PASS",
                "HANDOFF_RECOVERY=PASS", "PROMOTION_EXIT_RECOVERY=PASS",
                "PROMOTION_SIGNAL_RECOVERY=PASS", "ROLLBACK=PASS",
                "ROLLBACK_AGENT_DISABLED=PASS"):
            self.assertIn(token, text)

    def test_integration_uses_shipped_final_reconcile(self):
        text = (ROOT / "relay-alert-integration-test.py").read_text()
        self.assertNotIn("Q137_RUNTIME_TOOLS", text)
        self.assertIn('"tools" / "q137_runtime_tools.py"', text)
        self.assertIn("final_reconcile", text)
        self.assertNotIn("runtime_tools.reconcile(", text)

    def test_phase2_handoff_reconciles_before_linux_sender_and_has_recovery_trap(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        section = text.split("## Serialized Phase 2 handoff", 1)[1].split(
            "## Scoped no-egress chain", 1)[0]
        trap = section.index("trap handoff_recovery")
        quiesce = section.index("stop kayla-alert-agent.timer")
        reconcile = section.index("final-reconcile")
        enable = section.index("enable --now kayla-alert-agent.timer")
        self.assertLess(trap, quiesce)
        self.assertLess(quiesce, reconcile)
        self.assertLess(reconcile, enable)
        self.assertIn("start kayla-alert-agent.timer", section[:reconcile])
        self.assertIn("trap - EXIT HUP INT TERM", section)

    def test_recovery_restores_observers_and_rollback_disables_linux_sender(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        handoff = text.split("## Serialized Phase 2 handoff", 1)[1].split(
            "## Scoped no-egress chain", 1)[0]
        self.assertIn(
            "start kayla-alert-checks.timer kayla-five-machine-probe.timer", handoff)
        promotion = text.split("## Deterministic LIVE promotion", 1)[1].split(
            "## Rollback", 1)[0]
        self.assertIn("trap promotion_rollback EXIT", promotion)
        self.assertIn("promotion_rollback; exit 143", promotion)
        rollback = text.split("## Rollback", 1)[1]
        self.assertIn("disable --now kayla-alert-agent.timer", rollback)
        self.assertIn(
            'test "$(systemctl --user is-enabled "kayla-alert-agent.timer")" = disabled',
            rollback)
        self.assertIn(
            'test "$(systemctl --user is-active "kayla-alert-agent.timer" || true)" = inactive',
            rollback)

    def test_runbook_uses_effective_user_unit_directory_and_sources_guard_env(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        self.assertIn("USER_UNIT_DIR=/home/kayla/.config/systemd/user", text)
        self.assertNotIn("/etc/systemd/user/", text)
        live = text.split("## Deterministic LIVE promotion", 1)[1].split(
            "## Rollback", 1)[0]
        source = live.index('set -a; . "$ENV"; set +a')
        guard = live.index('python3 -I "$RELEASE/tools/q137_guard.py" --workload')
        self.assertLess(source, guard)

    def test_workloads_fail_closed_on_exact_pair_without_sender_coupling(self):
        for name in ("relay-linux.service", "trl-registrar-linux.service"):
            text = (ROOT / name).read_text()
            self.assertIn("EnvironmentFile=%E/kayla-alerts/q137-alert-release.env", text)
            self.assertIn("q137_guard.py --workload", text)
            self.assertNotIn("Q137_ALERT_SENDER_AUTHORITY", text)
        guard = load("q137_workload_pair_guard_a6", "relay-alert-guard.py")
        self.assertTrue(callable(guard.validated_workload_context))

    def test_pointer_state_preserves_literal_relative_link_text(self):
        tools = load("q137_pointer_literal_a6", "relay-alert-runtime-tools.py")
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            (root / "releases" / "r1").mkdir(parents=True)
            (root / "configs" / "c1").mkdir(parents=True)
            release = root / "current"
            config = root / "config-current"
            release.symlink_to("releases/r1")
            config.symlink_to("configs/c1")
            record = root / "pointers.json"
            self.assertEqual(tools.pointer_state_create(record, release, config), "CREATED")
            self.assertEqual(tools.pointer_target(record, "release"), "releases/r1")
            self.assertEqual(tools.pointer_target(record, "config"), "configs/c1")

    def test_private_state_copy_is_descriptor_relative_and_no_follow(self):
        text = (ROOT / "relay-alert-runtime-tools.py").read_text()
        section = text.split("def prepare_no_egress_state", 1)[1].split(
            "def marker_create", 1)[0]
        self.assertNotIn("rglob", section)
        self.assertNotIn("shutil.copytree", section)
        self.assertNotIn("shutil.rmtree", section)
        self.assertIn("O_NOFOLLOW", section)
        self.assertIn("dir_fd=", section)

    def test_crosswalk_binds_r2_r3_and_latest_codex_all_findings(self):
        doc = json.loads((ROOT / "relay-alert-review-crosswalk.json").read_text())
        self.assertEqual(doc["sonnetR3Sha256"],
                         "2baeea8efdc40a86c94da9c16de6ea9f1c58fe07448ce65f98ad3432c1ef488f")
        self.assertEqual(doc["codexLatestSha256"],
                         "2503b082a22f27de7b3948586d80a8dcb1248ecd706b90494ae6fd3fae5f2afa")
        self.assertEqual(set(doc["sonnetR3Findings"]), {
            *(f"M{i}" for i in range(1, 6)), *(f"P2-{c}" for c in "abcdef")})
        self.assertEqual(set(doc["sonnetR2P2Findings"]), {
            *(f"P2-{i}" for i in range(1, 10))})
        self.assertEqual(set(doc["codexLatestFindings"]), {
            *(f"P1-{i}" for i in range(1, 4)), *(f"P2-{i}" for i in range(1, 8))})
        self.assertEqual(doc["sonnetR4Sha256"],
                         "64d1b97b0b910cd64fdb90315b5a65ab808a613b88e1cc968931a477efccc9d4")
        self.assertEqual(set(doc["sonnetR4Findings"]), {
            *(f"R4-{i}" for i in range(1, 4)), *(f"P2-{c}" for c in "abcde")})


R5_REVIEW_SHA256 = "4d8da1d287987ee209ecaa18b4a6647f7d2a3ecdea27de33b5df1fb2672a1a41"


def _runbook_section(start, end=None):
    text = (ROOT / "relay-alert-runbook.md").read_text()
    section = text.split(start, 1)[1]
    return section.split(end, 1)[0] if end else section


class SonnetR5Test(unittest.TestCase):
    def test_r5_1_no_egress_unit_has_no_redundant_leaf_readwritepath(self):
        unit = (ROOT / "kayla-q137-alert-agent-no-egress.service").read_text()
        self.assertNotIn("ReadWritePaths=%h/.local/state/kayla-alerts-q137-no-egress/state", unit)
        self.assertIn("StateDirectory=kayla-alerts-q137-no-egress\n", unit)
        self.assertIn("RestrictAddressFamilies=AF_UNIX", unit)
        self.assertIn("agent.py run --dry-run", unit)

    def test_r5_1_prepare_never_exchanges_a_mount_point(self):
        tools = load("q137_r5_mount", "relay-alert-runtime-tools.py")
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            source = root / "live"; source.mkdir()
            (source / "agent-state.json").write_text("{}\n")
            dest = root / "private" / "state"; dest.mkdir(parents=True)
            (dest / "old.json").write_text("old\n")
            real_dest = os.path.realpath(dest)
            with mock.patch.object(tools, "_mount_points", return_value={real_dest}), \
                    mock.patch.object(tools, "_rename_exchange") as exchange:
                with self.assertRaisesRegex(ValueError, "NO_EGRESS_STATE_MOUNT_POINT"):
                    tools.prepare_no_egress_state(source, dest)
                exchange.assert_not_called()
            self.assertEqual(sorted(p.name for p in dest.iterdir()), ["old.json"])
            self.assertEqual(sorted(p.name for p in dest.parent.iterdir()), ["state"])
            # Not a mount point: the private copy is exchanged in.
            self.assertEqual(tools.prepare_no_egress_state(source, dest), "PREPARED")
            self.assertEqual(sorted(p.name for p in dest.iterdir()), ["agent-state.json"])

    def test_r5_1_mountinfo_parser_unescapes_and_fails_closed(self):
        tools = load("q137_r5_mountinfo", "relay-alert-runtime-tools.py")
        sample = ("36 35 98:0 / / rw,noatime master:1 - ext3 /dev/root rw\n"
                  "37 36 98:0 /mnt\\040x /home/kayla/.local/state/a\\040b rw - ext4 /dev/x rw\n")
        self.assertEqual(tools._parse_mountinfo(sample),
                         {"/", "/home/kayla/.local/state/a b"})
        with self.assertRaisesRegex(ValueError, "MOUNTINFO_INVALID"):
            tools._parse_mountinfo("garbage\n")

    def test_r5_p2e_transport_errors_print_fixed_codes_without_url(self):
        tools = load("q137_r5_transport", "relay-alert-runtime-tools.py")
        import contextlib
        import http.client
        import io
        with tempfile.TemporaryDirectory() as td:
            env = pathlib.Path(td) / "feishu.env"
            # A space makes http.client raise InvalidURL (an HTTPException)
            # inside putrequest, before any socket is opened.
            env.write_text(
                "FEISHU_ALERT_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/SECRET TOKEN\n"
                "FEISHU_ALERT_SIGN_SECRET=SIGNSECRET\n")
            env.chmod(0o600)
            err = io.StringIO()
            with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(tools.main(["transport-health", str(env)]), 1)
            self.assertEqual(err.getvalue(), "ValueError:TRANSPORT_HTTP_ERROR\n")
            env.write_text(
                "FEISHU_ALERT_WEBHOOK_URL=https://open.feishu.cn:SECRETPORT/open-apis/bot/v2/hook/x\n"
                "FEISHU_ALERT_SIGN_SECRET=SIGNSECRET\n")
            err = io.StringIO()
            with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(tools.main(["transport-health", str(env)]), 1)
            self.assertEqual(err.getvalue(), "ValueError:TRANSPORT_URL_INVALID\n")
            err = io.StringIO()
            with mock.patch.object(tools, "transport_health",
                                   side_effect=http.client.InvalidURL("bad SECRET")), \
                    contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(tools.main(["transport-health", str(env)]), 1)
            self.assertEqual(err.getvalue(), "HTTPException:Q137_HTTP_ERROR\n")
            self.assertNotIn("SECRET", err.getvalue())

    def test_r5_p2a_first_natural_delivery_readback(self):
        tools = load("q137_r5_delivery", "relay-alert-runtime-tools.py")
        import contextlib
        import io
        since = "2026-11-29T10:00:00Z"

        def row(at, mode, ok):
            return json.dumps({"at": at, "mode": mode, "kind": "incident", "level": "P1",
                               "keys": ["k"], "ok": ok, "transport": "direct",
                               "error": None if ok else "FEISHU_SECRET_ECHO",
                               "text": "TEXT_BODY"}) + "\n"

        def run(state):
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = tools.main(["delivery-readback", str(state), since])
            self.assertNotIn("TEXT_BODY", out.getvalue() + err.getvalue())
            self.assertNotIn("FEISHU_SECRET_ECHO", out.getvalue() + err.getvalue())
            return rc, out.getvalue().strip(), err.getvalue().strip()

        with tempfile.TemporaryDirectory() as td:
            state = pathlib.Path(td)
            self.assertEqual(run(state), (3, "NO_LIVE_DELIVERY_YET", ""))
            log = state / "messages.jsonl"
            log.write_text(row("2026-11-29T09:59:59+00:00", "live", False) +
                           row("2026-11-29T10:01:00+00:00", "dry-run", False))
            self.assertEqual(run(state), (3, "NO_LIVE_DELIVERY_YET", ""))
            log.write_text(log.read_text() + row("2026-11-29T18:02:00+08:00", "live", True) +
                           row("2026-11-29T10:03:00+00:00", "live", False))
            self.assertEqual(run(state), (0, "FIRST_LIVE_DELIVERY_OK", ""))
            log.write_text(row("2026-11-29T10:01:00+00:00", "live", False) +
                           row("2026-11-29T10:02:00+00:00", "live", True))
            self.assertEqual(run(state), (1, "", "ValueError:FIRST_LIVE_DELIVERY_FAILED"))
            log.write_text("not json\n")
            self.assertEqual(run(state)[0], 1)

    def test_r5_p2a_runbook_reads_back_first_natural_delivery_and_restores_mac(self):
        handoff = _runbook_section("## Serialized Phase 2 handoff", "## Scoped no-egress chain")
        self.assertLess(handoff.index("SWITCH_AT=$(date -u"),
                        handoff.index("enable --now kayla-alert-agent.timer"))
        delivery = _runbook_section("## Post-switch first natural delivery readback",
                                    "## Scoped no-egress chain")
        self.assertIn('delivery-readback "$FINAL_STATE" "$SWITCH_AT"', delivery)
        self.assertIn("restore_mac_recovery", delivery)
        self.assertNotIn("send-test", delivery)
        self.assertIn("no synthetic", delivery.lower())
        transport = _runbook_section("## Phase 2 credential and transport preflight",
                                     "## Serialized Phase 2 handoff")
        self.assertIn("cannot distinguish", transport)

    def test_r5_p2b_post_enable_gate_failure_restores_mac_sender(self):
        text = (ROOT / "relay-alert-runbook.md").read_text()
        retreat = _runbook_section("## Linux sender retreat and Mac restore",
                                   "## Phase 2 credential and transport preflight")
        body = retreat.split("restore_mac_recovery() {", 1)[1].split("\n}\n", 1)[0]
        disable = body.index("disable --now kayla-alert-agent.timer")
        readback = body.index('is-enabled kayla-alert-agent.timer)" = disabled')
        marker = body.index("Q137_RESTORE_MAC_SENDER_REQUIRED")
        self.assertLess(disable, readback)
        self.assertLess(readback, marker)
        self.assertIn("marker-retire \"$AUTH\"", body)
        self.assertIn("Q137_LINUX_SENDER_DISABLE_UNPROVEN", body)
        handoff = _runbook_section("## Serialized Phase 2 handoff", "## Post-switch first")
        gate = handoff.index("if ! python3 -I")
        self.assertGreater(gate, handoff.index("enable --now kayla-alert-agent.timer"))
        self.assertIn("restore_mac_recovery", handoff[gate:])
        mac = text.split("## Restore Mac sender", 1)[1]
        self.assertIn("launchctl bootstrap", mac)
        self.assertIn("com.kaylame.coordinator.alert-agent", mac)

    def test_r5_p2c_rehearsal_executes_runbook_text_and_real_recovery(self):
        text = (ROOT / "relay-alert-runbook-rehearsal.sh").read_text()
        self.assertIn("relay-alert-runbook.md", text)
        self.assertNotIn("handoff_recovery() {", text)
        self.assertNotIn("promotion_rollback() {", text)
        self.assertNotIn("restore_mac_recovery() {", text)
        for token in ("runbook_block", "create-env", "audit-runtime",
                      "HANDOFF_SIGNAL_RECOVERY=PASS", "HANDOFF_GATE_FAIL_RESTORE_MAC=PASS",
                      "DELIVERY_FAIL_RESTORE_MAC=PASS", "HANDOFF_RECOVERY=PASS",
                      "PROMOTION_EXIT_RECOVERY=PASS", "PROMOTION_SIGNAL_RECOVERY=PASS"):
            self.assertIn(token, text)

    def test_r5_1_rehearsal_remaps_state_consistently_and_probes_enforcement(self):
        text = (ROOT / "relay-alert-runbook-rehearsal.sh").read_text()
        for token in ("%S/kayla-alerts", "StateDirectory=", "clean --what=state",
                      "FS_SANDBOX_ENFORCED=", "INET_SOCKET=DENIED",
                      "systemd-analyze security --user"):
            self.assertIn(token, text)

    def test_r5_p2d_zero_mutation_digest_covers_local_state(self):
        text = (ROOT / "relay-alert-runbook-rehearsal.sh").read_text()
        digest = text.split("prod_digest() {", 1)[1].split("\n}\n", 1)[0]
        self.assertIn("/home/kayla/.local/state", digest)
        self.assertIn("/home/kayla/.config/kayla-alerts", digest)
        self.assertIn("kayla-alerts-q137-no-egress", digest)

    def test_r5_crosswalk_binds_review_and_all_findings(self):
        doc = json.loads((ROOT / "relay-alert-review-crosswalk.json").read_text())
        self.assertEqual(doc["sonnetR5Sha256"], R5_REVIEW_SHA256)
        self.assertEqual(set(doc["sonnetR5Findings"]), {
            "R5-1", *(f"P2-{c}" for c in "abcde")})


R6_REVIEW_SHA256 = "85c0d46d91e3831d2f1456114a05b1bee1dc0b233761ccc907bcef1a3522bda0"
SWITCH_MARKER = "SWITCH_MARKER=/home/kayla/.config/kayla-alerts/Q137_SWITCH_AT"


class SonnetR6Test(unittest.TestCase):
    def test_r6_p2_1_live_promotion_requires_first_delivery_ok(self):
        promotion = _runbook_section("## Deterministic LIVE promotion", "## Rollback")
        self.assertIn(SWITCH_MARKER, promotion)
        gate = promotion.index('delivery-readback "$FINAL_STATE" "$SWITCH_AT"')
        self.assertLess(gate, promotion.index("trap promotion_rollback EXIT"))
        self.assertLess(gate, promotion.index("sender-authority-promote"))
        self.assertLess(gate, promotion.index("stop kayla-alert-agent.timer"))
        self.assertIn("Q137_PROMOTION_REQUIRES_FIRST_DELIVERY_OK", promotion)

    def test_r6_p2_2_switch_at_is_persisted_and_delivery_block_refuses_cleanly(self):
        handoff = _runbook_section("## Serialized Phase 2 handoff", "## Post-switch first")
        self.assertIn(SWITCH_MARKER, handoff)
        write = handoff.index('>"$SWITCH_MARKER"')
        self.assertIn("set -C", handoff[handoff.index("SWITCH_AT=$(date -u"):write])
        self.assertLess(write, handoff.index("enable --now kayla-alert-agent.timer"))
        retreat = _runbook_section("## Linux sender retreat and Mac restore",
                                   "## Phase 2 credential and transport preflight")
        self.assertIn('marker-retire "$SWITCH_MARKER"', retreat)
        delivery = _runbook_section("## Post-switch first natural delivery readback",
                                    "## Scoped no-egress chain")
        self.assertIn(SWITCH_MARKER, delivery)
        self.assertIn('SWITCH_AT=$(cat "$SWITCH_MARKER")', delivery)
        for token in ("command -v restore_mac_recovery", "Q137_RETREAT_FUNCTION_UNDEFINED",
                      "Q137_SWITCH_AT_MISSING", "Q137_SWITCH_AT_INVALID",
                      "Q137_DELIVERY_READBACK_ERROR"):
            self.assertIn(token, delivery)
        # Both refusals precede the readback; only the exact FAILED code restores Mac.
        readback = delivery.index('delivery-readback "$FINAL_STATE"')
        self.assertLess(delivery.index("Q137_RETREAT_FUNCTION_UNDEFINED"), readback)
        self.assertLess(delivery.index("Q137_SWITCH_AT_MISSING"), readback)
        self.assertIn('"ValueError:FIRST_LIVE_DELIVERY_FAILED")', delivery)
        rehearsal = (ROOT / "relay-alert-runbook-rehearsal.sh").read_text()
        import re
        self.assertIsNone(re.search(r"(^|[\s;(])SWITCH_AT=", rehearsal, re.M))
        self.assertNotIn(" SWITCH_AT\n", rehearsal)
        self.assertNotIn("REHEARSAL_DELIVERY_OK SWITCH_AT", rehearsal)
        for token in ("DELIVERY_REFUSES_WITHOUT_SWITCH_AT=PASS",
                      "DELIVERY_REFUSES_WITHOUT_RETREAT=PASS",
                      "PROMOTION_REFUSED_WITHOUT_FIRST_DELIVERY=PASS"):
            self.assertIn(token, rehearsal)

    def test_r6_p2_3_docs_state_sandbox_is_not_enforced_on_this_host(self):
        for name in ("relay-README.md", "relay-alert-runbook.md"):
            text = (ROOT / name).read_text()
            for token in ("not enforced", "apparmor_restrict_unprivileged_userns=1",
                          "ProtectSystem", "ProtectHome", "ReadWritePaths",
                          "RestrictAddressFamilies=AF_UNIX", "--dry-run",
                          "defense in depth"):
                self.assertIn(token, text, name)

    def test_r6_p2_4_restore_mac_records_exactly_one_sender(self):
        mac = (ROOT / "relay-alert-runbook.md").read_text().split("## Restore Mac sender", 1)[1]
        linux_before = mac.index("is-enabled kayla-alert-agent.timer")
        bootstrap = mac.index("launchctl bootstrap")
        self.assertLess(linux_before, bootstrap)
        self.assertIn("is-active kayla-alert-agent.timer", mac[:bootstrap])
        after = mac[bootstrap:]
        self.assertIn("state = (running|waiting|not running)", after)
        self.assertIn("launchctl list", after)
        self.assertIn("is-enabled kayla-alert-agent.timer", after)
        self.assertIn("macSenders=1", after)
        self.assertIn("linuxSenders=0", after)
        self.assertIn("Q137_SENDER_COUNT_V1", after)

    def test_r6_crosswalk_binds_review_and_all_findings(self):
        doc = json.loads((ROOT / "relay-alert-review-crosswalk.json").read_text())
        self.assertEqual(doc["sonnetR6Sha256"], R6_REVIEW_SHA256)
        self.assertEqual(set(doc["sonnetR6Findings"]), {f"P2-{i}" for i in range(1, 5)})


R7_REVIEW_SHA256 = "1512723203c063976c28211de32db0c659fe5017e85e59d97e7bfac8448cd5e0"


def _restore_mac_block():
    text = (ROOT / "relay-alert-runbook.md").read_text()
    section = text.split("## Restore Mac sender", 1)[1]
    return section.split("```sh\n", 1)[1].split("\n```", 1)[0] + "\n"


SSH_STUB = """#!/bin/sh
# Like real ssh: without -n it forwards (here: drains) stdin until EOF;
# with -n it reads /dev/null instead.
case " $* " in *" -n "*) ;; *) cat >/dev/null ;; esac
for last; do :; done
case "$*" in
  *is-enabled*) cat "$STUB/linux-enabled" ;;
  *is-active*) cat "$STUB/linux-active" ;;
  *) exit 9 ;;
esac
"""
LAUNCHCTL_STUB = """#!/bin/sh
cat >/dev/null
case "$1" in
  list) if [ -e "$STUB/list-fails" ]; then exit 5; fi
        printf 'PID\\tStatus\\tLabel\\n'
        i=0; n=$(cat "$STUB/mac-jobs")
        while [ "$i" -lt "$n" ]; do printf -- '-\\t0\\tcom.kaylame.coordinator.alert-agent\\n'; i=$((i+1)); done
        printf -- '-\\t0\\tcom.kaylame.coordinator.alert-checks\\n' ;;
  bootstrap) echo "$*" >>"$STUB/bootstrapped"
             if [ ! -e "$STUB/bootstrap-noop" ]; then echo $(( $(cat "$STUB/mac-jobs") + 1 )) >"$STUB/mac-jobs"; fi
             if [ -e "$STUB/linux-flips-active" ]; then echo active >"$STUB/linux-active"; fi ;;
  print) printf '\\tstate = %s\\n' "$(cat "$STUB/mac-state")" ;;
  *) exit 9 ;;
esac
"""


class SonnetR7Test(unittest.TestCase):
    def test_r7_1_restore_mac_block_is_one_fail_closed_subshell(self):
        block = _restore_mac_block()
        self.assertTrue(block.startswith("/bin/bash -euo pipefail -s -- \"$RESTORE_RECORD\" <<'Q137_RESTORE_MAC'\n"))
        self.assertTrue(block.rstrip("\n").endswith("Q137_RESTORE_MAC"))
        body = block.split("\n", 1)[1]
        self.assertLess(body.index("is-enabled kayla-alert-agent.timer"), body.index("launchctl bootstrap"))
        self.assertLess(body.index("launchctl bootstrap"), body.index("Q137_SENDER_COUNT_V1"))
        self.assertLess(body.rindex("is-active kayla-alert-agent.timer"), body.index("Q137_SENDER_COUNT_V1"))
        self.assertTrue(body.rstrip().splitlines()[-2].strip().startswith("echo Q137_RESTORE_MAC_EXACTLY_ONE_SENDER"))

    def _run_restore(self, linux_enabled="disabled", linux_active="inactive", mac_jobs=0,
                     mac_state="not running", noop=False, flips=False, list_fails=False,
                     shell=("/bin/sh", "-c")):
        import subprocess
        td = tempfile.mkdtemp()
        stub = pathlib.Path(td) / "stub"; stub.mkdir()
        bindir = pathlib.Path(td) / "bin"; bindir.mkdir()
        for name, body in (("ssh", SSH_STUB), ("launchctl", LAUNCHCTL_STUB)):
            (bindir / name).write_text(body); (bindir / name).chmod(0o755)
        for name, value in (("linux-enabled", linux_enabled), ("linux-active", linux_active),
                            ("mac-jobs", str(mac_jobs)), ("mac-state", mac_state)):
            (stub / name).write_text(value + "\n")
        if noop:
            (stub / "bootstrap-noop").write_text("")
        if flips:
            (stub / "linux-flips-active").write_text("")
        if list_fails:
            (stub / "list-fails").write_text("")
        record = pathlib.Path(td) / "record"
        env = {"PATH": f"{bindir}:/usr/bin:/bin", "HOME": td, "STUB": str(stub),
               "RESTORE_RECORD": str(record)}
        # Never reach a real launchctl/ssh: the stubs must win PATH lookup.
        self.assertTrue((bindir / "launchctl").is_file() and (bindir / "ssh").is_file())
        result = subprocess.run([*shell, _restore_mac_block()], env=env,
                                stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=60)
        return result, (stub / "bootstrapped").exists(), record

    def test_r7_1_restore_mac_success_records_exactly_one_sender(self):
        result, bootstrapped, record = self._run_restore()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(bootstrapped)
        doc = record.read_text()
        self.assertIn("schema=Q137_SENDER_COUNT_V1\n", doc)
        self.assertIn("macSenders=1\nlinuxSenders=0\n", doc)
        self.assertEqual(oct(record.stat().st_mode & 0o777), "0o600")
        self.assertIn("Q137_RESTORE_MAC_EXACTLY_ONE_SENDER", result.stdout)

    def test_r7_1_failed_pre_checks_prevent_bootstrap_and_record(self):
        for kwargs in ({"linux_enabled": "enabled"}, {"linux_active": "active"},
                       {"linux_enabled": ""}, {"mac_jobs": 1}):
            result, bootstrapped, record = self._run_restore(**kwargs)
            self.assertNotEqual(result.returncode, 0, kwargs)
            self.assertFalse(bootstrapped, kwargs)
            self.assertFalse(record.exists(), kwargs)
            self.assertNotIn("Q137_RESTORE_MAC_EXACTLY_ONE_SENDER", result.stdout)

    def test_r7_1_failed_post_checks_prevent_record(self):
        for kwargs in ({"noop": True}, {"mac_state": "bogus"}, {"flips": True}):
            result, bootstrapped, record = self._run_restore(**kwargs)
            self.assertNotEqual(result.returncode, 0, kwargs)
            self.assertTrue(bootstrapped, kwargs)
            self.assertFalse(record.exists(), kwargs)

    def test_r7_1_existing_record_or_missing_name_refuses_before_bootstrap(self):
        import subprocess
        result, bootstrapped, record = self._run_restore()
        self.assertTrue(record.exists())
        # Second run: record exists -> refuse before any bootstrap.
        stub_dir = pathlib.Path(record.parent) / "stub"
        (stub_dir / "mac-jobs").write_text("0\n"); (stub_dir / "bootstrapped").unlink()
        env = {"PATH": f"{record.parent / 'bin'}:/usr/bin:/bin", "HOME": str(record.parent),
               "STUB": str(stub_dir), "RESTORE_RECORD": str(record)}
        again = subprocess.run(["/bin/sh", "-c", _restore_mac_block()], env=env,
                               stdin=subprocess.DEVNULL,
                               capture_output=True, text=True, timeout=60)
        self.assertNotEqual(again.returncode, 0)
        self.assertFalse((stub_dir / "bootstrapped").exists())
        env["RESTORE_RECORD"] = ""
        empty = subprocess.run(["/bin/sh", "-c", _restore_mac_block()], env=env,
                               stdin=subprocess.DEVNULL,
                               capture_output=True, text=True, timeout=60)
        self.assertNotEqual(empty.returncode, 0)
        self.assertFalse((stub_dir / "bootstrapped").exists())

    def test_r7_2_switch_marker_retired_by_handoff_recovery_and_rollback(self):
        handoff = _runbook_section("## Serialized Phase 2 handoff", "## Post-switch first")
        self.assertLess(handoff.index(SWITCH_MARKER), handoff.index("handoff_recovery() {"))
        body = handoff.split("handoff_recovery() {", 1)[1].split("\n}\n", 1)[0]
        self.assertIn('if test -e "$SWITCH_MARKER"; then', body)
        self.assertIn('marker-retire "$SWITCH_MARKER"', body)
        rollback = _runbook_section("## Rollback", "## Restore Mac sender")
        self.assertIn(SWITCH_MARKER, rollback)
        self.assertIn('marker-retire "$SWITCH_MARKER"', rollback)
        delivery = _runbook_section("## Post-switch first natural delivery readback",
                                    "## Scoped no-egress chain")
        self.assertLess(delivery.index("Q137_SWITCH_AT_STALE"),
                        delivery.index('delivery-readback "$FINAL_STATE"'))
        promotion = _runbook_section("## Deterministic LIVE promotion", "## Rollback")
        self.assertLess(promotion.index("Q137_SWITCH_AT_STALE"),
                        promotion.index('delivery-readback "$FINAL_STATE"'))
        rehearsal = (ROOT / "relay-alert-runbook-rehearsal.sh").read_text()
        for token in ("HANDOFF_EXIT_AFTER_MARKER_RETIRES_MARKER=PASS",
                      "ROLLBACK_RETIRES_SWITCH_MARKER=PASS"):
            self.assertIn(token, rehearsal)

    def test_r7_crosswalk_binds_review_and_findings(self):
        doc = json.loads((ROOT / "relay-alert-review-crosswalk.json").read_text())
        self.assertEqual(doc["sonnetR7Sha256"], R7_REVIEW_SHA256)
        self.assertEqual(set(doc["sonnetR7Findings"]), {"R7-1", "R7-2"})


R8_REVIEW_SHA256 = "b4b8ecee3f0f38c5ee304a64ac5947a1226da31ca97197a792af97850c01241b"


def _target_shells():
    """/bin/sh and /bin/bash always; zsh (the Owner's paste shell) when present.
    On macOS /bin/bash is 3.2 and /bin/sh is bash 3.2 in sh mode."""
    import shutil
    shells = [("/bin/sh", "-c"), ("/bin/bash", "-c")]
    zsh = shutil.which("zsh", path="/bin:/usr/bin:/usr/local/bin")
    if zsh:
        shells.append((zsh, "-c"))
    return shells


class SonnetR8Test(unittest.TestCase):
    _run_restore = SonnetR7Test._run_restore

    def test_r8_1_every_stdin_reader_in_restore_block_is_detached(self):
        body = _restore_mac_block().split("\n", 1)[1]
        self.assertIn("linux() { ssh -n ", body)
        for line in body.splitlines():
            if "launchctl " in line and not line.lstrip().startswith("#"):
                self.assertIn("</dev/null", line, line)

    def test_r8_all_scenarios_under_every_target_shell(self):
        for shell in _target_shells():
            with self.subTest(shell=shell[0]):
                result, bootstrapped, record = self._run_restore(shell=shell)
                self.assertEqual(result.returncode, 0, (shell, result.stderr))
                self.assertTrue(bootstrapped, shell)
                self.assertIn("macSenders=1\nlinuxSenders=0\n", record.read_text())
                self.assertIn("Q137_RESTORE_MAC_EXACTLY_ONE_SENDER", result.stdout)
                for kwargs in ({"linux_enabled": "enabled"}, {"linux_active": "active"},
                               {"linux_enabled": ""}, {"mac_jobs": 1}, {"list_fails": True}):
                    result, bootstrapped, record = self._run_restore(shell=shell, **kwargs)
                    self.assertNotEqual(result.returncode, 0, (shell, kwargs))
                    self.assertFalse(bootstrapped, (shell, kwargs))
                    self.assertFalse(record.exists(), (shell, kwargs))
                for kwargs in ({"noop": True}, {"mac_state": "bogus"}, {"flips": True}):
                    result, bootstrapped, record = self._run_restore(shell=shell, **kwargs)
                    self.assertNotEqual(result.returncode, 0, (shell, kwargs))
                    self.assertTrue(bootstrapped, (shell, kwargs))
                    self.assertFalse(record.exists(), (shell, kwargs))

    def test_r8_2_launchctl_list_captured_at_top_level(self):
        body = _restore_mac_block().split("\n", 1)[1]
        self.assertNotIn("mac_jobs()", body)
        lines = body.splitlines()
        captures = [l for l in lines if "launchctl list" in l]
        self.assertEqual(len(captures), 2)
        for line in captures:
            self.assertRegex(line, r"^(pre|post)=\$\(launchctl list </dev/null\)$")

    def test_r8_crosswalk_binds_review_and_findings(self):
        doc = json.loads((ROOT / "relay-alert-review-crosswalk.json").read_text())
        self.assertEqual(doc["sonnetR8Sha256"], R8_REVIEW_SHA256)
        self.assertEqual(set(doc["sonnetR8Findings"]), {"R8-1", "R8-2"})


if __name__ == "__main__":
    unittest.main()
