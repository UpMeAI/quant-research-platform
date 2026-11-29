#!/usr/bin/env python3
"""Nonzero audit for missing OnFailure targets and enabled timers without rules."""
import argparse
import json
import re
import sys
from pathlib import Path

PAIRS = (
    ("relay-linux.service", "relay-linux.timer", "qrp-relay-runtime"),
    ("trl-registrar-linux.service", "trl-registrar-linux.timer", "qrp-trl-registrar-runtime"),
)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--unit-dir", required=True)
    parser.add_argument("--rules", required=True)
    parser.add_argument("--enabled", action="append", default=[])
    args = parser.parse_args(argv)
    root = Path(args.unit_dir)
    try:
        rules = json.loads(Path(args.rules).read_text(encoding="utf-8"))["rules"]
    except (OSError, ValueError, KeyError, TypeError):
        return 2
    bad = []
    for service, timer, rule in PAIRS:
        try:
            text = (root / service).read_text(encoding="utf-8")
        except OSError:
            bad.append(f"UNIT_MISSING:{service}")
            continue
        targets = re.findall(r"^OnFailure=(\S+)$", text, re.MULTILINE)
        if len(targets) != 1 or "%n" not in targets[0]:
            bad.append(f"ONFAILURE_INVALID:{service}")
        else:
            target = targets[0].replace("%n", service)
            template = re.sub(r"@.*(?=\.service$)", "@", target)
            if not (root / template).is_file():
                bad.append(f"TARGET_MISSING:{target}")
        if timer in args.enabled and rule not in rules:
            bad.append(f"RULE_MISSING:{timer}:{rule}")
    for row in bad:
        print(row, file=sys.stderr)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
