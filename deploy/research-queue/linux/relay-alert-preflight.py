#!/usr/bin/env python3
"""Fail-closed byte-free binding to the reviewed alert release/config pair."""
import os
import sys


def real(path):
    try:
        return os.path.realpath(path, strict=True)
    except (OSError, TypeError):
        return None


def main():
    current = os.environ.get("Q137_ALERT_CURRENT", "/opt/kayla-ops/current")
    config_current = os.environ.get("Q137_ALERT_CONFIG_CURRENT", "/opt/kayla-ops/config/current")
    expected_release = os.environ.get("Q137_ALERT_EXPECTED_RELEASE")
    expected_config = os.environ.get("Q137_ALERT_EXPECTED_CONFIG")
    ready = os.environ.get(
        "Q137_ALERT_RUNNER_READY",
        os.path.expanduser("~/.config/kayla-alerts/RUNNER_READY"),
    )
    if not expected_release or not expected_config:
        return 78
    if not os.path.isfile(ready) or os.path.islink(ready):
        return 78
    if real(current) != real(expected_release):
        return 78
    if real(config_current) != real(expected_config):
        return 78
    return 0


if __name__ == "__main__":
    sys.exit(main())
