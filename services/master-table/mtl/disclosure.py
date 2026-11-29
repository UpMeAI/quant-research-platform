"""Round disclosures on derived rows (plan-coord 11-29 23:26 addendum to F11).

A row derived from a mining round shows that round's PROMPT_DEFECT_*.json files: <post_round_root>/<round_id>/. The files are
read as bytes, never followed through a symlink, and an unreadable one is shown as WAITING_DISCLOSURE next to the readable
ones, never dropped. Nothing here changes MINING_MECHANISM_V1 or any verdicts schema: the result lives in ledgerOverlay.
"""

import hashlib
import json
import os
import re
import stat
from pathlib import Path

DEFAULT_ROOT = "/srv/research-lane/rf1116-mining/post-round"
SCHEMA = "ROUND_DISCLOSURE_V1"
MAX_BYTES = 65536
_ROUND = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
_FILE = re.compile(r"PROMPT_DEFECT_[A-Za-z0-9._-]+\.json")
_SHOWN = ("disclosure_id", "defect", "disclosed_at", "candidate_eligibility", "rescored", "deleted",
          "fix_ref", "travels_with")
_RANK = {"WAITING_DISCLOSURE": 3, "MISSING": 2, "OK": 1, "NOT_APPLICABLE": 0}


def _read(directory_fd, name):
    flags = os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(name, flags, dir_fd=directory_fd)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("NOT_A_REGULAR_FILE")
        raw = os.read(fd, MAX_BYTES + 1)
    finally:
        os.close(fd)
    if len(raw) > MAX_BYTES:
        raise ValueError("TOO_LARGE")
    return raw


def _parse(raw, round_id):
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError):
        raise ValueError("NOT_JSON") from None
    if not isinstance(doc, dict):
        raise ValueError("NOT_AN_OBJECT")
    if not isinstance(doc.get("disclosure_id"), str) or not doc["disclosure_id"]:
        raise ValueError("DISCLOSURE_ID_MISSING")
    if doc.get("round_id") != round_id:
        raise ValueError("ROUND_ID_MISMATCH")
    return doc


def _round(root, round_id):
    entry = {"round_id": round_id, "state": "NOT_APPLICABLE", "reason": "NO_DISCLOSURE_FILE",
             "disclosures": [], "unreadable": []}
    if not isinstance(round_id, str) or not _ROUND.fullmatch(round_id):
        entry.update(state="WAITING_DISCLOSURE", reason="ROUND_ID_INVALID")
        return entry
    try:
        directory_fd = os.open(Path(root) / round_id, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
                               | getattr(os, "O_NOFOLLOW", 0))
    except FileNotFoundError:
        return entry
    except OSError:
        entry.update(state="WAITING_DISCLOSURE", reason="ROUND_DIR_UNREADABLE")
        return entry
    try:
        try:
            names = sorted(name for name in os.listdir(directory_fd) if _FILE.fullmatch(name))
        except OSError:
            entry.update(state="WAITING_DISCLOSURE", reason="ROUND_DIR_UNREADABLE")
            return entry
        for name in names:
            try:
                raw = _read(directory_fd, name)
                doc = _parse(raw, round_id)
            except (OSError, ValueError) as exc:
                reason = str(exc) if isinstance(exc, ValueError) else "UNREADABLE:" + type(exc).__name__
                entry["unreadable"].append({"file": name, "reason": reason})
                continue
            row = {key: doc.get(key) for key in _SHOWN if key in doc}
            row["file"] = name
            row["sha256"] = hashlib.sha256(raw).hexdigest()
            entry["disclosures"].append(row)
    finally:
        os.close(directory_fd)
    if entry["unreadable"]:
        entry.update(state="WAITING_DISCLOSURE", reason="DISCLOSURE_UNREADABLE")
    elif entry["disclosures"]:
        entry.update(state="OK", reason=None)
    return entry


def field(root, round_ids):
    """The disclosure block of one row: every round it derives from, worst state first in `state`."""
    if not os.path.isdir(root):
        rounds = [{"round_id": value, "state": "MISSING", "reason": "POST_ROUND_ROOT_ABSENT",
                   "disclosures": [], "unreadable": []} for value in round_ids]
    else:
        rounds = [_round(root, value) for value in round_ids]
    worst = max(rounds, key=lambda item: _RANK[item["state"]])
    reason = worst["reason"] if worst["state"] != "OK" else None
    return {"schema": SCHEMA, "state": worst["state"], "reason": reason, "rounds": rounds}


def _round_of(record):
    value = record.get("round_id")
    return value if isinstance(value, str) and value else None


def for_rows(projected, new_rows, records, root):
    """{row id: disclosure block} for every row (frozen projection or new row) with a record that carries a round_id."""
    by_result = {}
    for ledger_records in records.values():
        for record in ledger_records:
            by_result.setdefault(record.get("result_id"), record)
    sources = [(row_id, (fed or {}).get("records") or []) for row_id, fed in projected.items()]
    sources += [(row["id"], (row.get("ledgerFed") or {}).get("records") or []) for row in new_rows]
    result = {}
    for row_id, result_ids in sources:
        rounds = sorted({_round_of(by_result[rid]) for rid in result_ids if rid in by_result} - {None})
        if rounds:
            result[row_id] = field(root, rounds)
    return dict(sorted(result.items()))
