"""F11: the review-finding -> master-table coverage join (loop diagnosis 11-30, RULING_LOOP_1130).

Each finding of a compiled review week whose trigger names a loss cause lists the rows that cover it, or NO_COVER. A cover is
declared, never inferred: REVIEW_COVERAGE_MAP_V1 names, per master-table row, the ledger ids (finding.ledgerId = strategy_ref)
and the trigger ids it covers. No map is UNKNOWN (COVERAGE_MAP_ABSENT), not NO_COVER. A NO_COVER loss finding feeds F4.
The output holds no clock: the same inputs give the same bytes.
"""

import hashlib
import json
from pathlib import Path

from .errors import MtlError

SCHEMA = "REVIEW_COVERAGE_V1"
MAP_SCHEMA = "REVIEW_COVERAGE_MAP_V1"
# Triggers whose finding states a loss cause (REVIEW_LOOP_FINDING_RULES@v4): F04 negative expectancy, F05 new version below old,
# F06 one exit reason concentrates the loss, F07 stop/take-profit reversal, F10 swaps net negative, F13 costs eat the gross,
# F16 role trails its benchmark with a deeper drawdown, F18 experiment beyond its own loss or stop line, F22 loss attribution.
# F01 (the review verdict) is deliberately not a loss cause (plan-coord 11-30).
LOSS_CAUSE_TRIGGERS = ("F04", "F05", "F06", "F07", "F10", "F13", "F16", "F18", "F22")


def _sha(raw):
    return hashlib.sha256(raw).hexdigest()


def _load_map(path, row_ids):
    try:
        raw = Path(path).read_bytes()
    except FileNotFoundError:
        return None, None
    except OSError:
        raise MtlError("COVERAGE_MAP_INVALID", 4) from None
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeError, ValueError):
        raise MtlError("COVERAGE_MAP_INVALID", 4) from None
    if not isinstance(doc, dict) or doc.get("schema") != MAP_SCHEMA or not isinstance(doc.get("rows"), dict):
        raise MtlError("COVERAGE_MAP_INVALID", 4)
    for row_id, spec in doc["rows"].items():
        if row_id not in row_ids:
            raise MtlError(f"COVERAGE_MAP_UNKNOWN_ROW:{row_id}", 4)
        if (not isinstance(spec, dict) or not isinstance(spec.get("ledgerIds"), list)
                or not isinstance(spec.get("triggerIds"), list)):
            raise MtlError("COVERAGE_MAP_INVALID", 4)
    canonical = json.dumps(doc, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return doc, _sha(canonical)


def build(week_path, map_path, row_ids):
    row_ids = set(row_ids)
    doc = {"schema": SCHEMA, "state": "OK", "reason": None, "source": None, "map": None,
           "lossTriggers": list(LOSS_CAUSE_TRIGGERS), "counts": None, "findings": []}
    try:
        week_raw = Path(week_path).read_bytes()
        week = json.loads(week_raw.decode("utf-8"))
        findings = week["findings"]
        if not isinstance(findings, list):
            raise ValueError("findings")
        source = {"weekId": week["weekId"], "revision": week.get("revision"), "weekHash": week.get("hash"),
                  "fileSha256": _sha(week_raw)}
    except (OSError, UnicodeError, ValueError, KeyError, TypeError):
        doc.update(state="UNREADABLE", reason="COVERAGE_WEEK_UNREADABLE")
        return doc
    doc["source"] = source
    cover, map_sha = _load_map(map_path, row_ids)
    if cover is None:
        doc.update(state="MISSING", reason="COVERAGE_MAP_ABSENT")
    else:
        doc["map"] = {"canonicalSha256": map_sha}
    loss = sorted((f for f in findings if isinstance(f, dict) and f.get("triggerId") in LOSS_CAUSE_TRIGGERS),
                  key=lambda f: str(f.get("findingId")))
    for finding in loss:
        out = {"findingId": finding.get("findingId"), "triggerId": finding.get("triggerId"),
               "market": finding.get("market"), "ledgerId": finding.get("ledgerId"),
               "state": None, "rows": [], "reason": None}
        if not finding.get("ledgerId"):
            out.update(state="UNKNOWN", reason="FINDING_LEDGER_MISSING")
        elif cover is None:
            out.update(state="UNKNOWN", reason="COVERAGE_MAP_ABSENT")
        else:
            rows = sorted(row_id for row_id, spec in cover["rows"].items()
                          if finding["ledgerId"] in spec["ledgerIds"] and finding["triggerId"] in spec["triggerIds"])
            out.update(state="COVERED" if rows else "NO_COVER", rows=rows)
        doc["findings"].append(out)
    states = [f["state"] for f in doc["findings"]]
    doc["counts"] = {"COVERED": states.count("COVERED"), "NO_COVER": states.count("NO_COVER"),
                     "UNKNOWN": states.count("UNKNOWN"), "lossFindings": len(loss),
                     "nonLossFindings": len(findings) - len(loss)}
    return doc


def serialize(document):
    return json.dumps(document, ensure_ascii=False, sort_keys=True, indent=1).encode("utf-8") + b"\n"
