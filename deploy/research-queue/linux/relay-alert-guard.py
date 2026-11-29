#!/usr/bin/env python3
"""Fail-closed #137 trigger guard; reads no credentials and makes no network call."""
import json
import os
import pathlib
import stat
import subprocess
import sys
import hashlib
from typing import NamedTuple


HEX = set("0123456789abcdef")


class ValidationContext(NamedTuple):
    mode: str
    manifest_sha256: str
    config_sha256: str
    env_sha256: str


def _digest(value):
    return isinstance(value, str) and len(value) == 64 and set(value) <= HEX


def _parent_fd(path):
    path = pathlib.Path(path)
    if not path.is_absolute():
        raise ValueError("PATH_NOT_ABSOLUTE")
    flags = getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open("/", flags)
    try:
        for part in path.parts[1:-1]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        parent = os.open(".", os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)
        os.close(fd)
        return parent, path.name
    except Exception:
        os.close(fd)
        raise


def _read_regular_bytes(path, maximum=65536, require_0600=True):
    parent, name = _parent_fd(path)
    flags = os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(name, flags, dir_fd=parent)
    except Exception:
        os.close(parent)
        raise
    try:
        row = os.fstat(fd)
        if (not stat.S_ISREG(row.st_mode) or row.st_size > maximum or
                (require_0600 and (stat.S_IMODE(row.st_mode) != 0o600 or row.st_uid != os.geteuid()))):
            raise ValueError("MARKER_METADATA_INVALID")
        raw = os.read(fd, maximum + 1)
        if len(raw) > maximum:
            raise ValueError("MARKER_OVERSIZE")
    finally:
        os.close(fd)
        os.close(parent)
    return raw


def _read_regular_0600(path, maximum=65536):
    doc = json.loads(_read_regular_bytes(path, maximum))
    if not isinstance(doc, dict):
        raise ValueError("MARKER_SCHEMA_INVALID")
    return doc


def validate_release_document(release):
    if set(release) != {"schema", "manifestSha256", "dryRunConfigSha256",
                        "liveConfigSha256", "envSha256"}:
        raise ValueError("RELEASE_MARKER_FIELDS_INVALID")
    if (release["schema"] != "Q137_RELEASE_READY_V1" or
            not _digest(release["manifestSha256"]) or
            not _digest(release["dryRunConfigSha256"]) or
            not _digest(release["liveConfigSha256"]) or
            not _digest(release["envSha256"])):
        raise ValueError("RELEASE_MARKER_INVALID")
    return release


def validate_documents(release, authority):
    validate_release_document(release)
    required = {"schema", "macSenders", "linuxSenders", "agentTimerEnabled",
                "mode", "finalStateSha256", "senderReadbackSha256"}
    if set(authority) != required:
        raise ValueError("AUTHORITY_MARKER_FIELDS_INVALID")
    if (authority["schema"] != "Q137_SENDER_AUTHORITY_V1" or
            authority["macSenders"] != 0 or authority["linuxSenders"] != 1 or
            authority["agentTimerEnabled"] is not True or
            authority["mode"] not in ("NO_EGRESS", "LIVE") or
            not _digest(authority["finalStateSha256"]) or
            not _digest(authority["senderReadbackSha256"])):
        raise ValueError("SENDER_AUTHORITY_INVALID")
    return authority["mode"]


def _real(path):
    return os.path.realpath(path, strict=True)


def agent_timer_enabled(unit):
    if not isinstance(unit, str) or not unit.endswith(".timer") or "/" in unit:
        return False
    result = subprocess.run(
        ["/usr/bin/systemctl", "--user", "is-enabled", unit],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, timeout=15, check=False)
    enabled_state = result.stdout.strip()
    if enabled_state not in ("enabled", "enabled-runtime", "transient"):
        return False
    active = subprocess.run(
        ["/usr/bin/systemctl", "--user", "is-active", unit], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15, check=False)
    return active.returncode == 0 and active.stdout.strip() == "active"


def _validated_pair(require_live=False):
    step = "environment"
    required = (
        "Q137_ALERT_CURRENT", "Q137_ALERT_CONFIG_CURRENT", "Q137_ALERT_EXPECTED_RELEASE",
        "Q137_ALERT_EXPECTED_DRY_CONFIG", "Q137_ALERT_EXPECTED_LIVE_CONFIG",
        "Q137_ALERT_RUNNER_READY", "Q137_ALERT_RELEASE_READY",
        "Q137_ALERT_EXPECTED_MANIFEST_SHA256",
        "Q137_ALERT_EXPECTED_DRY_CONFIG_SHA256", "Q137_ALERT_EXPECTED_LIVE_CONFIG_SHA256",
        "Q137_ALERT_ENV_FILE", "Q137_ALERT_AGENT_TIMER_UNIT",
        "Q137_ALERT_MANIFEST_FILE", "Q137_ALERT_CONFIG_FILE",
    )
    if any(not os.environ.get(name) for name in required):
        raise ValueError("ENVIRONMENT_INCOMPLETE")
    try:
        step = "runner-ready"
        ready = _read_regular_0600(os.environ["Q137_ALERT_RUNNER_READY"])
        if set(ready) != {"schema", "release", "config"} or ready["schema"] != "KAYLA_ALERT_RUNNER_READY_V1":
            raise ValueError("RUNNER_READY_INVALID")
        step = "current-release-identity"
        if _real(os.environ["Q137_ALERT_CURRENT"]) != _real(os.environ["Q137_ALERT_EXPECTED_RELEASE"]):
            raise ValueError("CURRENT_IDENTITY_MISMATCH")
        step = "release-marker"
        release = _read_regular_0600(os.environ["Q137_ALERT_RELEASE_READY"])
        validate_release_document(release)
        if require_live:
            mode = "LIVE"
        else:
            if not os.environ.get("Q137_ALERT_SENDER_AUTHORITY"):
                raise ValueError("ENVIRONMENT_INCOMPLETE")
            step = "sender-authority"
            authority = _read_regular_0600(os.environ["Q137_ALERT_SENDER_AUTHORITY"])
            mode = validate_documents(release, authority)
        expected_config = os.environ[
            "Q137_ALERT_EXPECTED_DRY_CONFIG" if mode == "NO_EGRESS" else
            "Q137_ALERT_EXPECTED_LIVE_CONFIG"]
        expected_config_sha = os.environ[
            "Q137_ALERT_EXPECTED_DRY_CONFIG_SHA256" if mode == "NO_EGRESS" else
            "Q137_ALERT_EXPECTED_LIVE_CONFIG_SHA256"]
        marker_config_sha = release[
            "dryRunConfigSha256" if mode == "NO_EGRESS" else "liveConfigSha256"]
        step = "current-config-identity"
        if _real(os.environ["Q137_ALERT_CONFIG_CURRENT"]) != _real(expected_config):
            raise ValueError("CURRENT_CONFIG_IDENTITY_MISMATCH")
        if release["manifestSha256"] != os.environ["Q137_ALERT_EXPECTED_MANIFEST_SHA256"]:
            raise ValueError("MANIFEST_IDENTITY_MISMATCH")
        if marker_config_sha != expected_config_sha:
            raise ValueError("CONFIG_IDENTITY_MISMATCH")
        step = "manifest-content"
        if hashlib.sha256(_read_regular_bytes(
                os.path.join(os.environ["Q137_ALERT_EXPECTED_RELEASE"], "MANIFEST.json"),
                4 * 1024 * 1024, False)).hexdigest() != release["manifestSha256"]:
            raise ValueError("MANIFEST_CONTENT_MISMATCH")
        step = "config-content"
        if hashlib.sha256(_read_regular_bytes(
                os.path.join(expected_config, "rules.json"), 4 * 1024 * 1024,
                False)).hexdigest() != marker_config_sha:
            raise ValueError("CONFIG_CONTENT_MISMATCH")
        step = "env-content"
        env_raw = _read_regular_bytes(os.environ["Q137_ALERT_ENV_FILE"])
        if hashlib.sha256(env_raw).hexdigest() != release["envSha256"]:
            raise ValueError("ENV_IDENTITY_MISMATCH")
        return ValidationContext(mode=mode, manifest_sha256=release["manifestSha256"],
                                 config_sha256=marker_config_sha,
                                 env_sha256=release["envSha256"])
    except (ValueError, OSError, json.JSONDecodeError, subprocess.SubprocessError) as exc:
        setattr(exc, "q137_step", step)
        raise


def validated_workload_context():
    """Validate exact LIVE release/config plus READY, independent of sender."""
    return _validated_pair(require_live=True)


def validated_context():
    context = _validated_pair()
    try:
        if not agent_timer_enabled(os.environ["Q137_ALERT_AGENT_TIMER_UNIT"]):
            raise ValueError("AGENT_TIMER_NOT_ENABLED")
        return context
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        setattr(exc, "q137_step", "agent-timer")
        raise


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    try:
        if argv == ["--workload"]:
            validated_workload_context()
        elif not argv:
            validated_context()
        else:
            raise ValueError("ARGUMENT_INVALID")
    except ValueError as exc:
        print("Q137_GUARD_REFUSED:" + getattr(exc, "q137_step", "environment") + ":" + str(exc), file=sys.stderr)
        return 78
    except (OSError, json.JSONDecodeError, subprocess.SubprocessError) as exc:
        print("Q137_GUARD_REFUSED:" + getattr(exc, "q137_step", "environment") + ":" + type(exc).__name__, file=sys.stderr)
        return 78
    return 0


if __name__ == "__main__":
    sys.exit(main())
