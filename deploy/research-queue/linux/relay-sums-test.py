#!/usr/bin/env python3
"""relay-SHA256SUMS must match every file it lists (q137-relay-sums).

The manifest drifted once (relay-alert-successor.py, #204) because nothing
checked it. This test fails on any listed file that is missing or whose
sha256 differs, and on malformed or duplicate lines.
"""
import hashlib
import pathlib
import re
import unittest


ROOT = pathlib.Path(__file__).resolve().parent
SUMS = ROOT / "relay-SHA256SUMS"
LINE = re.compile(r"^([0-9a-f]{64})  ([A-Za-z0-9._@-]+)$")


class RelaySumsTest(unittest.TestCase):
    def test_every_listed_sha_matches_its_file(self):
        lines = SUMS.read_text(encoding="utf-8").splitlines()
        self.assertTrue(lines)
        seen, problems = set(), []
        for number, line in enumerate(lines, 1):
            match = LINE.match(line)
            if not match:
                problems.append(f"line {number}: malformed {line!r}")
                continue
            digest, name = match.groups()
            if name in seen:
                problems.append(f"line {number}: duplicate {name}")
            seen.add(name)
            path = ROOT / name
            if not path.is_file():
                problems.append(f"{name}: missing")
                continue
            actual = hashlib.sha256(path.read_bytes()).hexdigest()
            if actual != digest:
                problems.append(f"{name}: listed {digest[:8]}, file {actual[:8]}")
        self.assertEqual(problems, [])


if __name__ == "__main__":
    unittest.main()
