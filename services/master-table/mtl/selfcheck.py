"""Fail-closed validation for a generated master-table candidate."""

import re

from . import counts
from .errors import MtlError
from .newrows import NW


STATES = {"OK", "MISSING", "UNKNOWN", "CONFLICT", "STALE", "NOT_APPLICABLE"}
FED_FIELDS = counts.FED_FIELDS
FED_KEYS = ("schema", "rowClass", *FED_FIELDS, "records")
NEW_PROSE = (
    "group", "q", "form", "machine", "detail", "missing", "eta", "ok", "strength",
    "use", "next", "cutoff", "layer", "layerTopic", "layerNote",
)


def _fail(code):
    raise MtlError(f"SELF_CHECK_{code}", 3)


def _frozen_block(md_bytes, frozen_md, frozen_rev):
    """The byte check on the frozen rev: the markers occur once and what they enclose is the frozen MD, byte for byte.

    This replaces the rev-100-era sentence counts (A04 10, warm-up 2, Q0-R9 7): those described one hand-written
    revision and are absent from rev 102; byte identity covers every sentence of any frozen revision."""
    begin = f"<!-- FROZEN_REV{frozen_rev}_BEGIN -->\n".encode()
    end = f"<!-- FROZEN_REV{frozen_rev}_END -->".encode()
    if md_bytes.count(begin) != 1 or md_bytes.count(end) != 1:
        _fail("MD")
    start = md_bytes.index(begin) + len(begin)
    finish = md_bytes.index(end)
    if finish < start or md_bytes[start:finish] not in (frozen_md, frozen_md + b"\n"):
        _fail("MD")


def check(document, md_bytes, frozen_ids, registry_ids, *, frozen_md, frozen_rev):
    revision = document.get("revision")
    if not isinstance(revision, int) or f"rev {revision}".encode() not in md_bytes:
        _fail("MD")
    _frozen_block(md_bytes, frozen_md, frozen_rev)

    rows = document.get("items")
    if not isinstance(rows, list):
        _fail("ROWS")
    ids = [row.get("id") for row in rows]
    if any(not value for value in ids) or len(ids) != len(set(ids)):
        _fail("IDS")
    if ids[:len(frozen_ids)] != list(frozen_ids) or ids != list(registry_ids):
        _fail("REGISTRY")
    if any(row.get("status") not in counts.STATUSES for row in rows):
        _fail("STATUS")
    if any(row.get("market") not in counts.MARKETS for row in rows):
        _fail("MARKET")

    actual = counts.compute(rows)
    for key in ("statusCounts", "marketCounts", "layerCounts", "lists", "layerPending", "fedStatusCounts"):
        if document.get(key) != actual[key]:
            _fail("COUNTS")

    frozen = set(frozen_ids)
    for row in rows:
        fed = row.get("ledgerFed")
        if not isinstance(fed, dict) or tuple(fed) != FED_KEYS:
            _fail("LEDGER_FED")
        for name in FED_FIELDS:
            field = fed.get(name)
            if not isinstance(field, dict) or tuple(field) != ("state", "value", "reason", "src"):
                _fail("LEDGER_FED")
            if field["state"] not in STATES:
                _fail("LEDGER_FED_STATE")
            if field["state"] not in {"OK", "STALE", "UNKNOWN"} and field["value"] is not None:
                _fail("LEDGER_FED_VALUE")
        if row["id"] not in frozen:
            if not re.fullmatch(r"L-[A-Za-z0-9._-]+", row["id"]):
                _fail("NEW_ID")
            if any(row.get(key) != NW for key in NEW_PROSE):
                _fail("NEW_PROSE")
    return True
