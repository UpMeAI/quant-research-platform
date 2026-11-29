#!/usr/bin/env python3
"""Create and audit the non-secret #137 runtime identity environment."""
import argparse
import hashlib
import json
import os
import pathlib
import stat
import subprocess
import sys


STATE = "/home/kayla/.local/state/kayla-alerts-v4"


def sha(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


def expected(release, dry_config, live_config, manifest_sha, dry_config_sha,
             live_config_sha, qrp_root, qrp_head, env_file):
    return {
        "Q137_ALERT_CURRENT": "/opt/kayla-ops/current",
        "Q137_ALERT_CONFIG_CURRENT": "/opt/kayla-ops/config/current",
        "Q137_ALERT_EXPECTED_RELEASE": release,
        "Q137_ALERT_EXPECTED_DRY_CONFIG": dry_config,
        "Q137_ALERT_EXPECTED_LIVE_CONFIG": live_config,
        "Q137_ALERT_RUNNER_READY": "/home/kayla/.config/kayla-alerts/RUNNER_READY",
        "Q137_ALERT_RELEASE_READY": "/home/kayla/.config/kayla-alerts/Q137_RELEASE_READY",
        "Q137_ALERT_SENDER_AUTHORITY": "/home/kayla/.config/kayla-alerts/SENDER_AUTHORITY",
        "Q137_ALERT_EXPECTED_MANIFEST_SHA256": manifest_sha,
        "Q137_ALERT_EXPECTED_DRY_CONFIG_SHA256": dry_config_sha,
        "Q137_ALERT_EXPECTED_LIVE_CONFIG_SHA256": live_config_sha,
        "Q137_ALERT_ENV_FILE": env_file,
        "Q137_ALERT_AGENT_TIMER_UNIT": "kayla-alert-agent.timer",
        "Q137_ALERT_MANIFEST_FILE": "/opt/kayla-ops/current/MANIFEST.json",
        "Q137_ALERT_CONFIG_FILE": "/opt/kayla-ops/config/current/rules.json",
        "Q137_ALERT_QRP_ROOT": qrp_root,
        "Q137_ALERT_EXPECTED_QRP_HEAD": qrp_head,
        "Q137_ALERT_CHECK_SERVICE": "kayla-q137-alert-checks.service",
        "Q137_ALERT_NO_EGRESS_SERVICE": "kayla-q137-alert-agent-no-egress.service",
        "Q137_ALERT_LIVE_SERVICE": "kayla-alert-agent.service",
        "ALERTS_HOME": "/opt/kayla-ops/current/alerts",
        "ALERTS_RULES_FILE": "/opt/kayla-ops/config/current/rules.json",
        "ALERTS_STATE": STATE,
    }


def parse_env(path):
    rows = {}
    for line in pathlib.Path(path).read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if not key or key in rows:
            raise ValueError("ENV_FORMAT_INVALID")
        rows[key] = value
    return rows


def create_env(path, rows):
    raw = "".join(f"{key}={rows[key]}\n" for key in rows).encode()
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    try:
        os.write(fd, raw)
        os.fsync(fd)
    finally:
        os.close(fd)


def audit_manifest(release, manifest_sha):
    root = pathlib.Path(release)
    manifest_path = root / "MANIFEST.json"
    if sha(manifest_path) != manifest_sha:
        raise ValueError("MANIFEST_SHA_MISMATCH")
    doc = json.loads(manifest_path.read_text(encoding="utf-8"))
    if doc.get("schema") != "Q137_ALERT_SUCCESSOR_V1" or not isinstance(doc.get("outputs"), dict):
        raise ValueError("MANIFEST_SCHEMA_INVALID")
    actual = {}
    for path in sorted(root.rglob("*")):
        if path.is_file() and path.name != "MANIFEST.json" and "__pycache__" not in path.parts:
            actual[str(path.relative_to(root))] = {
                "sha256": sha(path), "mode": format(stat.S_IMODE(path.stat().st_mode), "04o")}
    if actual != doc["outputs"]:
        raise ValueError("MANIFEST_OUTPUT_MISMATCH")


def audit(args):
    expected_rows = expected(args.release, args.dry_config, args.live_config, args.manifest_sha,
                             args.dry_config_sha, args.live_config_sha,
                             args.qrp_root, args.qrp_head, args.env_file)
    if parse_env(args.env_file) != expected_rows:
        raise ValueError("ENV_IDENTITY_MISMATCH")
    audit_manifest(args.release, args.manifest_sha)
    if sha(pathlib.Path(args.dry_config) / "rules.json") != args.dry_config_sha:
        raise ValueError("DRY_CONFIG_SHA_MISMATCH")
    if sha(pathlib.Path(args.live_config) / "rules.json") != args.live_config_sha:
        raise ValueError("LIVE_CONFIG_SHA_MISMATCH")
    head = subprocess.check_output(
        ["/usr/bin/git", "-C", args.qrp_root, "rev-parse", "HEAD"],
        text=True, timeout=15).strip()
    if head != args.qrp_head:
        raise ValueError("QRP_HEAD_MISMATCH")
    return expected_rows


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("create-env", "audit-runtime"))
    parser.add_argument("env_file"); parser.add_argument("release")
    parser.add_argument("dry_config"); parser.add_argument("live_config")
    parser.add_argument("manifest_sha"); parser.add_argument("dry_config_sha")
    parser.add_argument("live_config_sha")
    parser.add_argument("qrp_root"); parser.add_argument("qrp_head")
    args = parser.parse_args(argv)
    try:
        rows = expected(args.release, args.dry_config, args.live_config, args.manifest_sha,
                        args.dry_config_sha, args.live_config_sha,
                        args.qrp_root, args.qrp_head, args.env_file)
        if args.command == "create-env":
            create_env(args.env_file, rows)
        else:
            audit(args)
    except (OSError, ValueError, json.JSONDecodeError, subprocess.SubprocessError) as exc:
        print(type(exc).__name__ + ":" + str(exc), file=sys.stderr)
        return 1
    print("Q137_RUNTIME_IDENTITY_OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
