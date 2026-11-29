#!/usr/bin/env python3
"""Safety-mode dispatcher for the guarded #137 OnFailure trigger."""
import os
import importlib.util
import pathlib
import subprocess
import sys

guard_path = pathlib.Path(__file__).with_name("q137_guard.py")
if not guard_path.exists():
    guard_path = pathlib.Path(__file__).with_name("relay-alert-guard.py")
_spec = importlib.util.spec_from_file_location("q137_guard_dispatch", guard_path)
q137_guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(q137_guard)


def services_for_mode(mode, environment=None):
    environment = environment or {}
    checks = environment.get("Q137_ALERT_CHECK_SERVICE", "kayla-q137-alert-checks.service")
    no_egress = environment.get(
        "Q137_ALERT_NO_EGRESS_SERVICE", "kayla-q137-alert-agent-no-egress.service")
    live = environment.get("Q137_ALERT_LIVE_SERVICE", "kayla-alert-agent.service")
    for unit in (checks, no_egress, live):
        if (not unit.endswith(".service") or "/" in unit or
                any(ch not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@_.-" for ch in unit)):
            raise ValueError("SERVICE_NAME_INVALID")
    if mode == "NO_EGRESS":
        return (checks, no_egress)
    if mode == "LIVE":
        return (checks, live)
    raise ValueError("MODE_INVALID")


def main():
    try:
        # This is the only marker read for the dispatch.  The frozen context
        # carries the accepted authority mode across the service selection,
        # so a marker promotion cannot change NO_EGRESS into LIVE mid-run.
        context = q137_guard.validated_context()
        for service in services_for_mode(context.mode, os.environ):
            result = subprocess.run(
                ["/usr/bin/systemctl", "--user", "start", "--wait", service],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=120, check=False)
            if result.returncode != 0:
                return result.returncode or 1
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return 78
    return 0


if __name__ == "__main__":
    sys.exit(main())
