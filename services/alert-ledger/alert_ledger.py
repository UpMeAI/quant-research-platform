"""Alert ledger, Python twin of services/alert-ledger/index.js.

REQUIREMENT_ALERTS_ON_PAGES_V1 (sha256 35c108d6); design section 3 (monitoring) and 0.1.
Producers written in Python (the q137 sender hook, Feishu text) use this module; the Node
module serves QRP and the desk. Both are held to tests/fixtures/alert-ledger/al5-v1 by
tests/alert_ledger.test.js. Change both or neither. Format and fold rules: README.md here.

Standard library only; Python >= 3.8.
"""
import calendar
import hashlib
import json
import os
import re
from datetime import datetime, timezone

EVENT_SCHEMA = "qrp.alert_ledger.event.v1"
HEARTBEAT_SCHEMA = "qrp.alert_ledger.heartbeat.v1"
VIEW_SCHEMA = "qrp.alert_ledger.view.v1"
LEDGER_FILE = "ledger.jsonl"
HEARTBEAT_FILE = "heartbeat.jsonl"
DEFAULT_DIR = "/srv/qrp-var/alerts"

CLASSES = ("business", "data")
SEVERITIES = ("critical", "warning", "info")
MARKETS = ("CN_A", "US_EQUITY", "CRYPTO", "MULTI")
AFFECTED_KINDS = ("strategy", "book", "none")
EVENTS = ("OPEN", "SEEN", "RESOLVED")
MIN_HISTORY_DAYS = 7
MAX_LINE_BYTES = 16384

CHECK_RE = re.compile(r"^[a-z0-9][a-z0-9_.:-]{0,127}\Z")
PRODUCER_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}\Z")
TS_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z\Z")
AFFECTED_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")


class AlertLedgerInvalid(ValueError):
    pass


def _invalid(msg):
    raise AlertLedgerInvalid("ALERT_LEDGER_INVALID:" + msg)


def alert_id(check, subject):
    return "al_" + hashlib.sha256((check + "\n" + subject).encode("utf-8")).hexdigest()[:20]


def ledger_paths(dir=None):
    d = dir or os.environ.get("QRP_ALERT_LEDGER_DIR") or DEFAULT_DIR
    return {"dir": d, "ledger": os.path.join(d, LEDGER_FILE), "heartbeat": os.path.join(d, HEARTBEAT_FILE)}


def _is_str(v):
    return isinstance(v, str)


def ts_ms(s):
    """Epoch milliseconds of an ISO-8601 UTC '...Z' timestamp, or None."""
    if not _is_str(s):
        return None
    m = TS_RE.match(s)
    if not m:
        return None
    y, mo, d, h, mi, se, frac = m.groups()
    try:
        dt = datetime(int(y), int(mo), int(d), int(h), int(mi), int(se), tzinfo=timezone.utc)
    except ValueError:
        return None
    ms = int((frac or "0").ljust(3, "0"))
    return calendar.timegm(dt.timetuple()) * 1000 + ms


def now_iso():
    t = datetime.now(timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (t.microsecond // 1000)


def _check_ts(at, what):
    if ts_ms(at) is None:
        _invalid(what + ":not ISO-8601 UTC (...Z)")


def _check_producer(p):
    if not _is_str(p) or not PRODUCER_RE.match(p):
        _invalid("producer")


def _check_check_subject(check, subject):
    if not _is_str(check) or not CHECK_RE.match(check):
        _invalid("check")
    if not _is_str(subject) or len(subject) == 0 or len(subject) > 256 or "\n" in subject or "\r" in subject:
        _invalid("subject")


def normalise_alert(a):
    if not isinstance(a, dict):
        _invalid("alert")
    _check_check_subject(a.get("check"), a.get("subject"))
    if a.get("class") not in CLASSES:
        _invalid("class")
    if a.get("severity") not in SEVERITIES:
        _invalid("severity")
    if a.get("market") not in MARKETS:
        _invalid("market")
    af = a.get("affected")
    if not isinstance(af, dict) or af.get("kind") not in AFFECTED_KINDS or not isinstance(af.get("ids"), list):
        _invalid("affected")
    ids = af["ids"]
    if (len(ids) != 0) if af["kind"] == "none" else (len(ids) == 0):
        _invalid("affected.ids")
    if not all(_is_str(x) and AFFECTED_ID_RE.match(x) for x in ids):
        _invalid("affected.ids")
    t = a.get("title")
    if not _is_str(t) or len(t) == 0 or len(t) > 200:
        _invalid("title")
    ev = a.get("evidence")
    if not _is_str(ev) or len(ev) == 0 or len(ev) > 1024:
        _invalid("evidence")
    return {
        "check": a["check"], "subject": a["subject"], "class": a["class"], "severity": a["severity"],
        "market": a["market"], "affected": {"kind": af["kind"], "ids": list(ids)}, "title": t, "evidence": ev,
    }


# ---------------- writer ----------------

def _append_line(path, obj):
    """One write(2) of one full line on an O_APPEND fd, then fsync. Never rewrites, never renames."""
    buf = (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    if len(buf) > MAX_LINE_BYTES:
        _invalid("line too long")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        n = os.write(fd, buf)
        if n != len(buf):
            raise OSError("ALERT_LEDGER_SHORT_WRITE:%d/%d" % (n, len(buf)))
        os.fsync(fd)
    finally:
        os.close(fd)


def _open_ids(path):
    r = _fold_file(path)
    return set(r["open"].keys()) if r["ok"] else set()


def fire(dir, alert, producer, at=None):
    """OPEN when not currently open, otherwise SEEN (last_seen refresh)."""
    at = at or now_iso()
    a = normalise_alert(alert)
    _check_producer(producer)
    _check_ts(at, "at")
    p = ledger_paths(dir)
    aid = alert_id(a["check"], a["subject"])
    event = "SEEN" if aid in _open_ids(p["ledger"]) else "OPEN"
    line = {"schema": EVENT_SCHEMA, "event": event, "id": aid, "at": at, "producer": producer}
    line.update(a)
    _append_line(p["ledger"], line)
    return {"id": aid, "event": event}


def resolve(dir, alert, producer, at=None):
    """Resolve an open alert ({check, subject}). Returns False and writes nothing when not open."""
    at = at or now_iso()
    check, subject = alert.get("check"), alert.get("subject")
    _check_check_subject(check, subject)
    _check_producer(producer)
    _check_ts(at, "at")
    p = ledger_paths(dir)
    aid = alert_id(check, subject)
    if aid not in _open_ids(p["ledger"]):
        return False
    _append_line(p["ledger"], {"schema": EVENT_SCHEMA, "event": "RESOLVED", "id": aid, "at": at,
                               "producer": producer, "check": check, "subject": subject})
    return True


MALFORMED_CHECK = "alert_ledger.malformed"


def malformed_alert(ledger_file, fold):
    """The P1 (critical) data alert a producer run appends when the ledger has bad lines."""
    return {
        "check": MALFORMED_CHECK, "subject": ledger_file, "class": "data", "severity": "critical", "market": "MULTI",
        "affected": {"kind": "none", "ids": []},
        "title": "ALERT_LEDGER_MALFORMED: %d malformed line(s), first at line %d" % (fold["bad_lines"], fold["first_bad_line"]),
        "evidence": "%s#L%d" % (ledger_file, fold["first_bad_line"]),
    }


def reconcile(dir, producer, check, firing=(), at=None):
    """One run of one check: fire `firing`, resolve open alerts of `check` not in it, stamp."""
    at = at or now_iso()
    _check_producer(producer)
    _check_ts(at, "at")
    if not _is_str(check) or not CHECK_RE.match(check):
        _invalid("check")
    alerts = [normalise_alert(a) for a in firing]
    if any(a["check"] != check for a in alerts):
        _invalid("firing alert of another check")
    p = ledger_paths(dir)
    before = _fold_file(p["ledger"])
    if before["ok"] and before["bad_lines"] > 0:
        mal = malformed_alert(p["ledger"], before)
        # one alert per ledger: written once when not open, never refreshed (dedup by id)
        if alert_id(mal["check"], mal["subject"]) not in before["open"]:
            fire(dir, mal, producer=producer, at=at)
    fired = []
    for a in alerts:
        aid = fire(dir, a, producer=producer, at=at)["id"]
        if aid not in fired:
            fired.append(aid)
    r = _fold_file(p["ledger"])
    resolved = []
    if r["ok"]:
        for aid, rec in r["open"].items():
            if rec["check"] == check and aid not in fired:
                _append_line(p["ledger"], {"schema": EVENT_SCHEMA, "event": "RESOLVED", "id": aid, "at": at,
                                           "producer": producer, "check": check, "subject": rec["subject"]})
                resolved.append(aid)
    stamp(dir, producer=producer, at=at)
    return {"fired": fired, "resolved": resolved}


def stamp(dir, producer, at=None):
    """Writer heartbeat. Also creates the (possibly empty) ledger."""
    at = at or now_iso()
    _check_producer(producer)
    _check_ts(at, "at")
    p = ledger_paths(dir)
    os.makedirs(p["dir"], exist_ok=True)
    os.close(os.open(p["ledger"], os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644))
    _append_line(p["heartbeat"], {"schema": HEARTBEAT_SCHEMA, "producer": producer, "at": at})


# ---------------- reader ----------------

def _lines(text):
    parts = text.split("\n")
    tail = parts.pop()
    return parts, len(tail) > 0


def _valid_event(e):
    if not isinstance(e, dict):
        return False
    if e.get("schema") != EVENT_SCHEMA or e.get("event") not in EVENTS:
        return False
    if ts_ms(e.get("at")) is None or not _is_str(e.get("producer")) or not PRODUCER_RE.match(e["producer"]):
        return False
    if not _is_str(e.get("check")) or not CHECK_RE.match(e["check"]) or not _is_str(e.get("subject")) or len(e["subject"]) == 0:
        return False
    if e.get("id") != alert_id(e["check"], e["subject"]):
        return False
    if e["event"] == "RESOLVED":
        return True
    try:
        normalise_alert(e)
        return True
    except AlertLedgerInvalid:
        return False


def _record(e, first_seen):
    return {
        "id": e["id"], "check": e["check"], "subject": e["subject"], "class": e["class"],
        "severity": e["severity"], "market": e["market"],
        "affected": {"kind": e["affected"]["kind"], "ids": list(e["affected"]["ids"])},
        "title": e["title"], "evidence": e["evidence"], "producer": e["producer"],
        "first_seen": first_seen, "last_seen": e["at"], "state": "OPEN", "resolved_at": None,
    }


def _fold_file(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            text = fh.read()
    except FileNotFoundError:
        return {"ok": False, "reason": "LEDGER_MISSING"}
    except (OSError, UnicodeDecodeError):
        return {"ok": False, "reason": "LEDGER_READ_ERROR"}
    lines, partial_tail = _lines(text)
    open_ = {}
    resolved = []
    ignored = 0
    bad_lines = 0
    first_bad_line = None
    last_good_at = None
    for i, line in enumerate(lines):
        try:
            e = json.loads(line)
        except ValueError:
            e = None
        if not _valid_event(e):
            # bad line: skipped and counted; the well-formed events around it fold as normal
            bad_lines += 1
            if first_bad_line is None:
                first_bad_line = i + 1
            continue
        last_good_at = e["at"]
        cur = open_.get(e["id"])
        if e["event"] == "RESOLVED":
            if cur is None:
                ignored += 1
                continue
            del open_[e["id"]]
            done = dict(cur)
            done["state"] = "RESOLVED"
            done["resolved_at"] = e["at"]
            resolved.append(done)
        elif cur is None:
            open_[e["id"]] = _record(e, e["at"])
        elif ts_ms(e["at"]) >= ts_ms(cur["last_seen"]):
            open_[e["id"]] = _record(e, cur["first_seen"])
    return {"ok": True, "open": open_, "resolved": resolved, "ignored": ignored, "partial_tail": partial_tail,
            "bad_lines": bad_lines, "first_bad_line": first_bad_line, "last_good_at": last_good_at}


def _read_stamps(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            text = fh.read()
    except FileNotFoundError:
        return {"ok": False, "reason": "HEARTBEAT_MISSING"}
    except (OSError, UnicodeDecodeError):
        return {"ok": False, "reason": "HEARTBEAT_READ_ERROR"}
    lines, _ = _lines(text)
    stamps = {}
    bad_lines = 0
    for line in lines:
        try:
            h = json.loads(line)
        except ValueError:
            h = None
        if (not isinstance(h, dict) or h.get("schema") != HEARTBEAT_SCHEMA or not _is_str(h.get("producer"))
                or not PRODUCER_RE.match(h["producer"]) or ts_ms(h.get("at")) is None):
            bad_lines += 1
            continue
        prev = stamps.get(h["producer"])
        if prev is None or ts_ms(h["at"]) > ts_ms(prev):
            stamps[h["producer"]] = h["at"]
    return {"ok": True, "stamps": stamps, "bad_lines": bad_lines}


def _newest_first(field):
    # newest first, ties by id ascending (same order as the Node reader)
    return lambda r: (-ts_ms(r[field]), r["id"])


def read_ledger_files(paths, now=None, stale_limit_minutes=30, history_days=MIN_HISTORY_DAYS, expected_producers=None):
    now = now or now_iso()
    _check_ts(now, "now")
    if not isinstance(stale_limit_minutes, int) or isinstance(stale_limit_minutes, bool) or stale_limit_minutes < 1:
        _invalid("staleLimitMinutes")
    if not isinstance(history_days, int) or isinstance(history_days, bool) or history_days < MIN_HISTORY_DAYS:
        _invalid("historyDays must be an integer >= %d" % MIN_HISTORY_DAYS)
    if expected_producers is not None and (
            not isinstance(expected_producers, list) or len(expected_producers) == 0
            or not all(_is_str(p) and PRODUCER_RE.match(p) for p in expected_producers)):
        _invalid("expectedProducers")

    base = {"schema": VIEW_SCHEMA, "stale_limit_minutes": stale_limit_minutes, "history_days": history_days, "read_at": now}

    def unreadable(reason):
        v = dict(base)
        v.update({"status": "UNREADABLE", "reason": reason, "age_minutes": None, "stamps": None, "can_say_none": False,
                  "open": None, "history": None, "ignored_resolves": None, "partial_tail": False, "degraded": None})
        return v

    if not os.path.exists(paths["ledger"]):
        return unreadable("LEDGER_MISSING")
    if not os.path.exists(paths["heartbeat"]):
        return unreadable("HEARTBEAT_MISSING")
    f = _fold_file(paths["ledger"])
    if not f["ok"]:
        return unreadable(f["reason"])
    h = _read_stamps(paths["heartbeat"])
    if not h["ok"]:
        return unreadable(h["reason"])
    st = h["stamps"]

    # A producer that never stamped is STALE with no age (plan-coord ruling 2 on #233), not UNREADABLE.
    ref_ms = None
    no_stamp = None
    if expected_producers is not None:
        missing = [p for p in expected_producers if p not in st]
        if missing:
            no_stamp = "NO_STAMP_FOR_PRODUCER:" + missing[0]
        else:
            ref_ms = min(ts_ms(st[p]) for p in expected_producers)
    elif st:
        ref_ms = max(ts_ms(v) for v in st.values())
    else:
        no_stamp = "NO_STAMPS"
    now_ms = ts_ms(now)
    age = None if ref_ms is None else max(0, (now_ms - ref_ms) // 60000)
    stale = no_stamp is not None or age > stale_limit_minutes
    if f["bad_lines"] > 0 or h["bad_lines"] > 0:
        degraded = {"badLines": f["bad_lines"], "firstBadLine": f["first_bad_line"], "lastGoodAt": f["last_good_at"],
                    "heartbeatBadLines": h["bad_lines"]}
    else:
        degraded = None
    status = "STALE" if stale else ("DEGRADED" if degraded else "FRESH")
    reason = {"STALE": no_stamp or "STALE_OVER_LIMIT", "DEGRADED": "LEDGER_MALFORMED_LINES", "FRESH": None}[status]

    open_list = sorted(f["open"].values(), key=_newest_first("first_seen"))
    cutoff = now_ms - history_days * 86400000
    history = sorted((r for r in f["resolved"] if ts_ms(r["resolved_at"]) >= cutoff), key=_newest_first("resolved_at"))

    v = dict(base)
    v.update({
        "status": status,
        "reason": reason,
        "age_minutes": age,
        "stamps": {k: st[k] for k in sorted(st)},
        "can_say_none": status == "FRESH" and len(open_list) == 0,
        "open": open_list,
        "history": history,
        "ignored_resolves": f["ignored"],
        "partial_tail": f["partial_tail"],
        "degraded": degraded,
    })
    return v


def read_ledger(dir=None, **opts):
    return read_ledger_files(ledger_paths(dir), **opts)


def consumer_view(v):
    """What every consumer (Feishu text, desk, QRP) must show for AL5: ids and states only."""
    if v["status"] == "UNREADABLE":
        return {"status": v["status"], "open": None, "history": None}
    return {
        "status": v["status"],
        "open": [[r["id"], r["state"]] for r in v["open"]],
        "history": [[r["id"], r["state"], r["resolved_at"]] for r in v["history"]],
    }
