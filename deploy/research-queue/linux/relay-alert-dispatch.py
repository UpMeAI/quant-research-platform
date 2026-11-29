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


def services_for_mode(mode):
    if mode == "NO_EGRESS":
        return ("kayla-q137-alert-checks.service", "kayla-q137-alert-agent-no-egress.service")
    if mode == "LIVE":
        return ("kayla-q137-alert-checks.service", "kayla-alert-agent.service")
    raise ValueError("MODE_INVALID")


def main():
    if q137_guard.main() != 0:
        return 78
    try:
        release = q137_guard._read_regular_0600(os.environ["Q137_ALERT_RELEASE_READY"])
        authority = q137_guard._read_regular_0600(os.environ["Q137_ALERT_SENDER_AUTHORITY"])
        mode = q137_guard.validate_documents(release, authority)
        for service in services_for_mode(mode):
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
