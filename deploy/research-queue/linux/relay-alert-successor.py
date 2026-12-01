#!/usr/bin/env python3
"""Build the immutable canonical #122/#126/#137 alert successor release."""
import hashlib
import json
import os
import pathlib
import shutil
import stat
import sys


HERE = pathlib.Path(__file__).resolve().parent
BASE_RELEASE = {
    "CHANGELOG.md": "8301f5e0c1baae2f2c7f2c5a679cbaf0d9262e128905930e05ccda461732450d",
    "MODE": "7a0c3ac0d35f7d3b985ef0e678fab3f36ef28c158cc62d095183e9589d084ae5",
    "README.md": "dcded7f549069f00e2574f802296917bcd46735de6a3904b74a77a2161c0da0b",
    "V6_HOST": "3bb6c631d48682ce2ef6fe1881889f3c16d8e28dee18761a15523cc86143cd14",
    "agent.py": "5c74f66efceceb9cc7712299943a8a2b8b82243cf88c4e853d3ec002d20cc631",
    "checks.py": "a1695dc4f16cfcd0ddf4d3b6aa8a2a253273e20105ea5b3d8e35ba997b2105b9",
    "common.py": "51ff596c1714d7fc7eb548316aa0aa9740bd53067548f473e7183e90e362f339",
    "feishu.py": "6c89b207d3b3c7fa1a7a68b5ddb28adfc1e17b3d8c61a60faab7ef85577d9706",
    "known.py": "dace7ad9d87414d93925597af0d9dadb6cdba291a9e1eb741142c7050e8251fb",
    "known_failures.json": "318edd005029a8e7c9b6fc33a7233f77b9ea1b3e42c6593e1369a230c3657eea",
    "linux-v6-units.json": "845817a54b37cded6015da453326be17fc0fbe924af63f96caac405587ba864d",
    "probes/hk.sh": "e7ba705471047a7b1b05ce506206ba0cbb97bda96e116970a5d5d8cdeca8621f",
    "probes/linux-v6.sh": "bfea5f9a9f7a9379116968152001706ec93b7e8ba5e8be2f75a915617d0f231e",
    "probes/linux.sh": "117bf87d48cc660fd7f46352f65fdba1374868367b6eef7eb55fe3e1060dcec2",
    "probes/oldmbp.sh": "9dfad6c12d319bd0d5d9b2d2379c3d0625166b7ad98b007a1ffcf260aec6f108",
    "rules.json": "7ae6ff9ae0a38e678bd3c55154bffeb4bfd631a90eca4722cd83e41d3e64aed2",
    "sql/tushare-failures.sql": "3de72ec8ab99d11e2c38ddb46c0b7724e7121956821f593ce7a079c335833c8b",
    "sql/v6-slots.sql": "43c9b8233683ab9ca648d8e2d142a61578fede1d37176bf9a7bcb068b84ef0ec",
    "switch_v6_host.py": "56192dc240bb90dd885a9eb1ea159582f62541d60f72041f7d9dbe77c65f8ccb",
    "systemd/kayla-alert-agent.service": "4f6dac307226e3dfeebc9105d32af95d438ee4a4f604b4bc0b7229ddd5e2a5db",
    "systemd/kayla-alert-agent.timer": "6ac84667df644fee46e41071e3b902736f9e00bc471dc645e9b3c04bd536e9c2",
    "systemd/kayla-alert-checks.service": "6b2c83195fe7cb5eb52daec3e31532a503bee24ea502ee267652e48c3d16a6fa",
    "systemd/kayla-alert-checks.timer": "46ba8b95e3293fc4a792690cf7854168bb9f87125ada07c922543244fc52319c",
    "systemd/kayla-five-machine-probe.service": "6362c4c465c3030adde9baaa088b79199309fc96e9b7ef2024afbc75427dba51",
    "systemd/kayla-five-machine-probe.timer": "72b0d4731bcb777c4c99d17195f8d0d194c8682de769ce6be7832fe1f23cd94f",
    "v6-export-subblock-allowlist.json": "e421fc2f20e86d9cd993c18894e2e6488f390718c3a8c020ae50ae095dba27de",
}
BASE_RULES_SHA256 = "4a8fa69d17467aa5dd4a99a3f4f9ee18eb7c6493d8fe87ad3e7ae75ee776097c"

MARKER_SCHEMAS = {
    "RUNNER_READY": {"schema": "KAYLA_ALERT_RUNNER_READY_V1", "fields": ["release", "config"]},
    "Q137_RELEASE_READY": {"schema": "Q137_RELEASE_READY_V1",
                            "fields": ["manifestSha256", "dryRunConfigSha256",
                                       "liveConfigSha256", "envSha256"]},
    "SENDER_AUTHORITY": {"schema": "Q137_SENDER_AUTHORITY_V1",
                         "fields": ["macSenders", "linuxSenders", "agentTimerEnabled",
                                    "mode", "finalStateSha256", "senderReadbackSha256"]},
}


# push-coverage-producer (plan-coord ruling on design note 3795658d): the delivery-coverage producer, its units and the
# alert-ledger library it writes through.  Report-only; it never sends.  Not wired into checks.py or rules.json.
PUSH_COVERAGE_FILES = (
    ("relay-alert-push-coverage.py", "alerts/q137_push_coverage.py"),
    ("kayla-q137-push-coverage.service", "systemd/kayla-q137-push-coverage.service"),
    ("kayla-q137-push-coverage.timer", "systemd/kayla-q137-push-coverage.timer"),
)
ALERT_LEDGER_LIB = str(HERE.parent.parent.parent / "services" / "alert-ledger" / "alert_ledger.py")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _files(root):
    return sorted(path for path in root.rglob("*") if path.is_file() and
                  "__pycache__" not in path.parts and "state" not in path.parts and
                  path.name != "MANIFEST.json")


def inventory(root):
    return {str(path.relative_to(root)): sha(path) for path in _files(root)}


def bound_tree(root):
    return {str(path.relative_to(root)): {
        "sha256": sha(path), "mode": format(stat.S_IMODE(path.stat().st_mode), "04o")}
        for path in _files(root)}


def manifest_document(root, input_release=None, input_config=None):
    return {"schema": "Q137_ALERT_SUCCESSOR_V1", "inputRelease": input_release or {},
            "inputConfig": input_config or {}, "markerSchemas": MARKER_SCHEMAS,
            "outputs": bound_tree(root)}


def add_q137_rules(rules):
    keys = ("qrp-relay-runtime", "qrp-trl-registrar-runtime", "qrp-alert-self-audit")
    if "qrp-runtime" in rules["sources"] or any(key in rules["rules"] for key in keys):
        raise ValueError("Q137_RULE_ALREADY_EXISTS")
    rules["sources"]["qrp-runtime"] = {
        "adapter": "check", "label": "QRP relay and TRL runtime",
        "staleMinutes": 20, "dryRun": True,
    }
    rules["rules"]["qrp-relay-runtime"] = {
        "level": "P1", "system": "QRP relay", "confirmRuns": 1, "dryRun": True,
        "impact": "Reviewed fact packs or HK returns stop reaching authoritative QRP var.",
        "action": "Inspect fixed relay status/log, HK gate, and authority guard; never bypass SEEN.",
    }
    rules["rules"]["qrp-trl-registrar-runtime"] = {
        "level": "P1", "system": "QRP TRL registrar", "confirmRuns": 1, "dryRun": True,
        "impact": "W24/RF1116 TRL requests remain waiting for canonical receipts.",
        "action": "Inspect fixed registrar status/log and refusal; never hand-create a receipt.",
    }
    rules["rules"]["qrp-alert-self-audit"] = {
        "level": "P1", "system": "QRP alert wiring", "confirmRuns": 1, "dryRun": True,
        "impact": "The reviewed QRP runtime checks cannot reach the canonical sender.",
        "action": "Restore manifest-bound rules and targets; never bypass the canonical agent.",
    }


MAC_PROJECTION_DIR = "/Users/kaylame/KaylaProject/portfolio-desk/inbox/ASHARE_V6/ashare_v6"
LINUX_PROJECTION_DIR = "/home/kayla/.local/state/q137-mac-status/cycle-readings"


def map_cycle_readings_input(rules):
    """Point the cycle-readings raw input at the Linux mirror (a Linux-only path).

    Only the directory value changes; the check logic and every other setting are
    untouched.  The Mac path is refused to be anything else, so drift is loud."""
    cfg = rules["checks"]["cycleReadingsFreshness"]
    if cfg.get("rawProjectionDir") != MAC_PROJECTION_DIR:
        raise ValueError("CYCLE_READINGS_INPUT_DRIFT")
    cfg["rawProjectionDir"] = LINUX_PROJECTION_DIR


KNOWN_DEFERRED_RULE = "five-machine-known-deferred"
KNOWN_DEFERRED = {"key": "five-machine/mac/MAC_DOWN", "marker": "KNOWN:OWNER_DEFERRED_REMOTE_LOGIN",
                  "recheckOn": "2026-12-07"}


def add_known_deferred_rule(rules):
    """P3 digest-only twin of five-machine-fault for the Owner-deferred Mac Remote Login.

    Inherits dryRun/confirmRuns/system from five-machine-fault so promotion policy is
    unchanged; only level and delivery differ.  Not part of the Q137 promote list."""
    if KNOWN_DEFERRED_RULE in rules["rules"]:
        raise ValueError("Q137_RULE_ALREADY_EXISTS")
    base = rules["rules"]["five-machine-fault"]
    rules["rules"][KNOWN_DEFERRED_RULE] = dict(
        base, level="P3", digestOnly=True, known=dict(KNOWN_DEFERRED),
        impact="Mac state is observed only through the Mac-to-Linux push while Remote Login is off by Owner choice.",
        action="Visible every day in the digest. Re-check when the Owner turns Remote Login on, and on 2026-12-07 at the latest; after that date the finding is a P1 again.")


def promote_q137_rules(rules):
    """Return the exact LIVE companion without changing pre-existing rule policy."""
    promoted = json.loads(json.dumps(rules))
    source = promoted["sources"].get("qrp-runtime")
    keys = ("qrp-relay-runtime", "qrp-trl-registrar-runtime", "qrp-alert-self-audit")
    if not isinstance(source, dict) or source.get("dryRun") is not True:
        raise ValueError("Q137_SOURCE_NOT_DRY_RUN")
    for key in keys:
        if not isinstance(promoted["rules"].get(key), dict) or promoted["rules"][key].get("dryRun") is not True:
            raise ValueError("Q137_RULE_NOT_DRY_RUN:" + key)
    source["dryRun"] = False
    for key in keys:
        promoted["rules"][key]["dryRun"] = False
    return promoted


def _copy(source, dest, executable=False):
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, dest)
    os.chmod(dest, 0o755 if executable else 0o644)


def build(base_alerts, base_rules, out):
    base_alerts, base_rules, out = map(pathlib.Path, (base_alerts, base_rules, out))
    if out.exists():
        raise ValueError("OUTPUT_EXISTS")
    if inventory(base_alerts) != BASE_RELEASE or sha(base_rules) != BASE_RULES_SHA256:
        raise ValueError("BASE_RELEASE_MANIFEST_MISMATCH")
    shutil.copytree(base_alerts, out / "alerts",
                    ignore=shutil.ignore_patterns("state", "__pycache__", "*.pyc"))
    (out / "config").mkdir()
    (out / "config-live").mkdir()
    shutil.copyfile(base_rules, out / "config" / "rules.json")
    for source, target in (
        ("relay-alert-projection.py", "alerts/q137_runtime.py"),
        ("relay-alert-records.py", "alerts/q137_records.py"),
        ("relay-alert-known.py", "alerts/q137_known.py"),
        ("relay-alert-guard.py", "tools/q137_guard.py"),
        ("relay-alert-dispatch.py", "tools/q137_dispatch.py"),
        ("relay-alert-runtime-tools.py", "tools/q137_runtime_tools.py"),
        ("relay-alert-runtime-audit.py", "tools/q137_runtime_audit.py"),
        ("relay-alert-sender-gate.py", "tools/q137_sender_gate.py"),
        ("kayla-alert-agent-q137-authority.conf", "systemd/kayla-alert-agent.service.d/q137-authority.conf"),
        ("relay-alert-review-crosswalk.json", "evidence/relay-alert-review-crosswalk.json"),
        ("relay-alert-env.example", "config/q137-alert-release.env.example"),
        ("relay-alert@.service", "systemd/relay-alert@.service"),
        ("kayla-q137-alert-checks.service", "systemd/kayla-q137-alert-checks.service"),
        ("kayla-q137-alert-agent-no-egress.service", "systemd/kayla-q137-alert-agent-no-egress.service"),
        ("relay-linux.service", "q137-units/relay-linux.service"),
        ("trl-registrar-linux.service", "q137-units/trl-registrar-linux.service"),
        ("relay-linux.timer", "q137-units/relay-linux.timer"),
        ("trl-registrar-linux.timer", "q137-units/trl-registrar-linux.timer"),
        ("relay-alert-runbook.md", "RUNBOOK.md"),
        ("relay-alert-isolated-systemd-test.sh", "tests/relay-alert-isolated-systemd-test.sh"),
        ("relay-alert-runbook-rehearsal.sh", "tests/relay-alert-runbook-rehearsal.sh"),
    ):
        _copy(HERE / source, out / target, source.endswith(".py"))
    for source, target in PUSH_COVERAGE_FILES:
        _copy(HERE / source, out / target, source.endswith(".py"))
    if (out / "alerts" / "alert_ledger.py").exists():
        raise ValueError("ALERT_LEDGER_LIB_ALREADY_PRESENT")
    _copy(pathlib.Path(ALERT_LEDGER_LIB), out / "alerts" / "alert_ledger.py", False)
    checks = out / "alerts" / "checks.py"
    text = checks.read_text()
    anchor = "from common import (CST, alerts_dir, append_jsonl,"
    marker = "CHECKS = {\n"
    if text.count(anchor) != 1 or text.count(marker) != 1:
        raise ValueError("CHECKS_ANCHOR_DRIFT")
    text = text.replace("PHASE_LABEL =", "import q137_runtime\n\nPHASE_LABEL =", 1)
    text = text.replace(marker, marker + '    "qrp-runtime": q137_runtime.check,\n', 1)
    five = '    "five-machine-flags": check_five_machine_flags,\n'
    if text.count(five) != 1 or text.count("import q137_runtime\n") != 1:
        raise ValueError("CHECKS_ANCHOR_DRIFT")
    text = text.replace("import q137_runtime\n", "import q137_runtime\nimport q137_known\n", 1)
    text = text.replace(five, '    "five-machine-flags": q137_known.wrap(check_five_machine_flags),\n', 1)
    checks.write_text(text)
    agent = out / "alerts" / "agent.py"
    agent_text = agent.read_text()
    send_gate = ('            if not inc["confirmedAt"] or key in batch_keys:\n'
                 '                continue\n'
                 '            if not self.swap_allowed(inc):\n')
    if agent_text.count(send_gate) != 1:
        raise ValueError("AGENT_ANCHOR_DRIFT")
    agent.write_text(agent_text.replace(send_gate, (
        '            if not inc["confirmedAt"] or key in batch_keys:\n'
        '                continue\n'
        '            if self.rule(inc["rule"]).get("digestOnly"):  # q137: P3 digest-only, never sent on its own\n'
        '                continue\n'
        '            if not self.swap_allowed(inc):\n'), 1))
    # Keep the one canonical live namespace.  The existing checks and
    # five-machine probe write this tree and the successor sender must consume
    # those same facts.  Fault injection is isolated by the dedicated private
    # NO_EGRESS service, never by moving the live sender to another tree.
    agent_unit = out / "alerts" / "systemd" / "kayla-alert-agent.service"
    canonical_state = "Environment=ALERTS_STATE=%h/.local/state/kayla-alerts"
    if agent_unit.read_text().count(canonical_state) != 1:
        raise ValueError("AGENT_STATE_ANCHOR_DRIFT")
    rules = json.loads((out / "config" / "rules.json").read_text())
    add_q137_rules(rules)
    add_known_deferred_rule(rules)
    map_cycle_readings_input(rules)
    (out / "config" / "rules.json").write_text(
        json.dumps(rules, ensure_ascii=False, indent=2) + "\n")
    live_rules = promote_q137_rules(rules)
    (out / "config-live" / "rules.json").write_text(
        json.dumps(live_rules, ensure_ascii=False, indent=2) + "\n")
    for path in _files(out):
        if path.suffix == ".py" or path.name.endswith(".sh"):
            os.chmod(path, 0o755)
        else:
            os.chmod(path, 0o644)
    inputs = bound_tree(base_alerts)
    config_input = {"rules.json": {"sha256": sha(base_rules),
                                    "mode": format(stat.S_IMODE(base_rules.stat().st_mode), "04o")}}
    manifest = manifest_document(out, inputs, config_input)
    (out / "MANIFEST.json").write_text(json.dumps(manifest, sort_keys=True, indent=2) + "\n")
    os.chmod(out / "MANIFEST.json", 0o644)


def main(argv):
    if len(argv) != 4:
        print("usage: relay-alert-successor.py BASE_ALERTS BASE_RULES OUT", file=sys.stderr)
        return 2
    try:
        build(*argv[1:])
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(type(exc).__name__ + ":" + str(exc), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
