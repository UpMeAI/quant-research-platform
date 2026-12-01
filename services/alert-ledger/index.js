'use strict';
/**
 * Alert ledger (REQUIREMENT_ALERTS_ON_PAGES_V1, sha256 35c108d6; design §3 监控, §0.1).
 *
 * One append-only JSONL of alert events plus one append-only JSONL of writer heartbeats.
 * Producers write here once (AL1); Feishu, desk and QRP only read and fold it (AL5).
 * The reader returns an explicit status FRESH | DEGRADED | STALE | UNREADABLE and never a bare
 * empty list (AL6). Alerts that stop firing become RESOLVED and stay in history (AL7).
 *
 * services/alert-ledger/alert_ledger.py is the Python twin; both are held to
 * tests/fixtures/alert-ledger/al5-v1 by tests/alert_ledger.test.js. Change both or neither.
 * Format and fold rules: services/alert-ledger/README.md.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const EVENT_SCHEMA = 'qrp.alert_ledger.event.v1';
const HEARTBEAT_SCHEMA = 'qrp.alert_ledger.heartbeat.v1';
const VIEW_SCHEMA = 'qrp.alert_ledger.view.v1';
const LEDGER_FILE = 'ledger.jsonl';
const HEARTBEAT_FILE = 'heartbeat.jsonl';
const DEFAULT_DIR = '/srv/qrp-var/alerts';

const CLASSES = ['business', 'data'];
const SEVERITIES = ['critical', 'warning', 'info'];
const MARKETS = ['CN_A', 'US_EQUITY', 'CRYPTO', 'MULTI'];
const AFFECTED_KINDS = ['strategy', 'book', 'none'];
const EVENTS = ['OPEN', 'SEEN', 'RESOLVED'];
const MIN_HISTORY_DAYS = 7;
const MAX_LINE_BYTES = 16384;

const CHECK_RE = /^[a-z0-9][a-z0-9_.:-]{0,127}$/;
const PRODUCER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const AFFECTED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

class AlertLedgerInvalid extends Error {}
const invalid = (msg) => { throw new AlertLedgerInvalid(`ALERT_LEDGER_INVALID:${msg}`); };

function alertId(check, subject) {
  return 'al_' + crypto.createHash('sha256').update(`${check}\n${subject}`, 'utf8').digest('hex').slice(0, 20);
}

function ledgerPaths(dir = process.env.QRP_ALERT_LEDGER_DIR || DEFAULT_DIR) {
  return { dir, ledger: path.join(dir, LEDGER_FILE), heartbeat: path.join(dir, HEARTBEAT_FILE) };
}

const isStr = (v) => typeof v === 'string';
function tsMs(s) {
  if (!isStr(s) || !TS_RE.test(s)) return NaN;
  const ms = Date.parse(s);
  // reject calendar overflow (e.g. 02-30) that Date.parse would roll forward; the Python twin rejects it too
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === s.slice(0, 19) ? ms : NaN;
}
const nowIso = () => new Date().toISOString();

function checkTs(at, what) { if (!Number.isFinite(tsMs(at))) invalid(`${what}:not ISO-8601 UTC (…Z)`); }
function checkProducer(p) { if (!isStr(p) || !PRODUCER_RE.test(p)) invalid('producer'); }
function checkCheckSubject(check, subject) {
  if (!isStr(check) || !CHECK_RE.test(check)) invalid('check');
  if (!isStr(subject) || subject.length === 0 || subject.length > 256 || /[\n\r]/.test(subject)) invalid('subject');
}

/** Validates the descriptive AL1 fields of an alert to fire. Returns the normalised copy. */
function normaliseAlert(a) {
  if (!a || typeof a !== 'object') invalid('alert');
  checkCheckSubject(a.check, a.subject);
  if (!CLASSES.includes(a.class)) invalid('class');
  if (!SEVERITIES.includes(a.severity)) invalid('severity');
  if (!MARKETS.includes(a.market)) invalid('market');
  const af = a.affected;
  if (!af || !AFFECTED_KINDS.includes(af.kind) || !Array.isArray(af.ids)) invalid('affected');
  if (af.kind === 'none' ? af.ids.length !== 0 : af.ids.length === 0) invalid('affected.ids');
  if (!af.ids.every((x) => isStr(x) && AFFECTED_ID_RE.test(x))) invalid('affected.ids');
  if (!isStr(a.title) || a.title.length === 0 || a.title.length > 200) invalid('title');
  if (!isStr(a.evidence) || a.evidence.length === 0 || a.evidence.length > 1024) invalid('evidence');
  return {
    check: a.check, subject: a.subject, class: a.class, severity: a.severity, market: a.market,
    affected: { kind: af.kind, ids: [...af.ids] }, title: a.title, evidence: a.evidence,
  };
}

// ---------------- writer ----------------

/** One write(2) of one full line on an O_APPEND fd, then fsync. Never rewrites, never renames. */
function appendLine(file, obj) {
  const buf = Buffer.from(JSON.stringify(obj) + '\n', 'utf8');
  if (buf.length > MAX_LINE_BYTES) invalid('line too long');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o644);
  try {
    const n = fs.writeSync(fd, buf, 0, buf.length);
    if (n !== buf.length) throw new Error(`ALERT_LEDGER_SHORT_WRITE:${n}/${buf.length}`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Open ids as the writer sees them (lenient: an unreadable ledger counts as nothing open). */
function _openIds(file) {
  const r = _foldFile(file);
  return r.ok ? new Set(r.open.keys()) : new Set();
}

/** Fire (or re-fire) an alert: OPEN when not currently open, otherwise SEEN (last_seen refresh). */
function fire(dir, alert, { producer, at = nowIso() } = {}) {
  const a = normaliseAlert(alert);
  checkProducer(producer);
  checkTs(at, 'at');
  const p = ledgerPaths(dir);
  const id = alertId(a.check, a.subject);
  const event = _openIds(p.ledger).has(id) ? 'SEEN' : 'OPEN';
  appendLine(p.ledger, { schema: EVENT_SCHEMA, event, id, at, producer, ...a });
  return { id, event };
}

/** Resolve an open alert. Returns false (and writes nothing) when it is not open. */
function resolve(dir, { check, subject }, { producer, at = nowIso() } = {}) {
  checkCheckSubject(check, subject);
  checkProducer(producer);
  checkTs(at, 'at');
  const p = ledgerPaths(dir);
  const id = alertId(check, subject);
  if (!_openIds(p.ledger).has(id)) return false;
  appendLine(p.ledger, { schema: EVENT_SCHEMA, event: 'RESOLVED', id, at, producer, check, subject });
  return true;
}

const MALFORMED_CHECK = 'alert_ledger.malformed';

/** The P1 (critical) data alert a producer run appends when the ledger has bad lines. */
function malformedAlert(ledgerFile, fold) {
  return {
    check: MALFORMED_CHECK, subject: ledgerFile, class: 'data', severity: 'critical', market: 'MULTI',
    affected: { kind: 'none', ids: [] },
    title: `ALERT_LEDGER_MALFORMED: ${fold.badLines} malformed line(s), first at line ${fold.firstBadLine}`,
    evidence: `${ledgerFile}#L${fold.firstBadLine}`,
  };
}

/**
 * One run of one check: fire every alert in `firing`, resolve every open alert of the same
 * check that is not in `firing`, then stamp the producer's heartbeat.
 */
function reconcile(dir, { producer, check, at = nowIso(), firing = [] } = {}) {
  checkProducer(producer);
  checkTs(at, 'at');
  if (!isStr(check) || !CHECK_RE.test(check)) invalid('check');
  const alerts = firing.map(normaliseAlert);
  if (alerts.some((a) => a.check !== check)) invalid('firing alert of another check');
  const p = ledgerPaths(dir);
  const before = _foldFile(p.ledger);
  if (before.ok && before.badLines > 0) {
    const mal = malformedAlert(p.ledger, before);
    // one alert per ledger: written once when not open, never refreshed (dedup by id)
    if (!before.open.has(alertId(mal.check, mal.subject))) fire(dir, mal, { producer, at });
  }
  const fired = new Set();
  for (const a of alerts) fired.add(fire(dir, a, { producer, at }).id);
  const r = _foldFile(p.ledger);
  const resolved = [];
  if (r.ok) {
    for (const [id, rec] of r.open) {
      if (rec.check === check && !fired.has(id)) {
        appendLine(p.ledger, { schema: EVENT_SCHEMA, event: 'RESOLVED', id, at, producer, check, subject: rec.subject });
        resolved.push(id);
      }
    }
  }
  stamp(dir, { producer, at });
  return { fired: [...fired], resolved };
}

/** Writer heartbeat. Also creates the (possibly empty) ledger, so "fresh, nothing open" is readable. */
function stamp(dir, { producer, at = nowIso() } = {}) {
  checkProducer(producer);
  checkTs(at, 'at');
  const p = ledgerPaths(dir);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.closeSync(fs.openSync(p.ledger, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o644));
  appendLine(p.heartbeat, { schema: HEARTBEAT_SCHEMA, producer, at });
}

// ---------------- reader ----------------

/** Complete lines plus whether a trailing partial line (no newline yet) was dropped. */
function _lines(text) {
  const parts = text.split('\n');
  const tail = parts.pop();
  return { lines: parts, partialTail: tail.length > 0 };
}

function _validEvent(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  if (e.schema !== EVENT_SCHEMA || !EVENTS.includes(e.event)) return false;
  if (!Number.isFinite(tsMs(e.at)) || !isStr(e.producer) || !PRODUCER_RE.test(e.producer)) return false;
  if (!isStr(e.check) || !CHECK_RE.test(e.check) || !isStr(e.subject) || e.subject.length === 0) return false;
  if (e.id !== alertId(e.check, e.subject)) return false;
  if (e.event === 'RESOLVED') return true;
  try { normaliseAlert(e); return true; } catch (_) { return false; }
}

function _record(e, firstSeen) {
  return {
    id: e.id, check: e.check, subject: e.subject, class: e.class, severity: e.severity, market: e.market,
    affected: { kind: e.affected.kind, ids: [...e.affected.ids] }, title: e.title, evidence: e.evidence,
    producer: e.producer, first_seen: firstSeen, last_seen: e.at, state: 'OPEN', resolved_at: null,
  };
}

/**
 * Fold rules (file order):
 *   OPEN/SEEN on an id not open -> new episode (first_seen = last_seen = at);
 *   OPEN/SEEN on an open id     -> refresh: last_seen = max(last_seen, at), descriptive fields from the later event;
 *   RESOLVED on an open id      -> episode closes, resolved_at = at, moves to history;
 *   RESOLVED on an id not open  -> ignored (counted).
 * A complete line that is not a valid event (bad JSON, schema, field or id) is a bad line:
 * it is skipped and counted (badLines, firstBadLine = its 1-based line number), and the
 * well-formed events around it fold as normal. lastGoodAt = `at` of the last well-formed line.
 * Only a file that cannot be read at all is not ok.
 */
function _foldFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    return { ok: false, reason: err.code === 'ENOENT' ? 'LEDGER_MISSING' : 'LEDGER_READ_ERROR' };
  }
  const { lines, partialTail } = _lines(text);
  const open = new Map();
  const resolved = [];
  let ignored = 0;
  let badLines = 0;
  let firstBadLine = null;
  let lastGoodAt = null;
  for (let i = 0; i < lines.length; i++) {
    let e;
    try { e = JSON.parse(lines[i]); } catch (_) { e = null; }
    if (!_validEvent(e)) {
      badLines++;
      if (firstBadLine === null) firstBadLine = i + 1;
      continue;
    }
    lastGoodAt = e.at;
    const cur = open.get(e.id);
    if (e.event === 'RESOLVED') {
      if (!cur) { ignored++; continue; }
      open.delete(e.id);
      resolved.push({ ...cur, state: 'RESOLVED', resolved_at: e.at });
    } else if (!cur) {
      open.set(e.id, _record(e, e.at));
    } else if (tsMs(e.at) >= tsMs(cur.last_seen)) {
      open.set(e.id, _record(e, cur.first_seen));
    }
  }
  return { ok: true, open, resolved, ignored, partialTail, badLines, firstBadLine, lastGoodAt };
}

function _readStamps(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    return { ok: false, reason: err.code === 'ENOENT' ? 'HEARTBEAT_MISSING' : 'HEARTBEAT_READ_ERROR' };
  }
  const { lines } = _lines(text);
  const stamps = {};
  let badLines = 0;
  for (let i = 0; i < lines.length; i++) {
    let h;
    try { h = JSON.parse(lines[i]); } catch (_) { h = null; }
    if (!h || h.schema !== HEARTBEAT_SCHEMA || !isStr(h.producer) || !PRODUCER_RE.test(h.producer) || !Number.isFinite(tsMs(h.at))) {
      badLines++;
      continue;
    }
    if (!stamps[h.producer] || tsMs(h.at) > tsMs(stamps[h.producer])) stamps[h.producer] = h.at;
  }
  return { ok: true, stamps, badLines };
}

const _byNewest = (field) => (a, b) => (tsMs(b[field]) - tsMs(a[field])) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Read and fold. opts: now (ISO, required for determinism; defaults to the clock),
 * staleLimitMinutes (default 30), historyDays (default 7, at least 7),
 * expectedProducers (array or null). With expectedProducers the age is that of the oldest
 * expected producer's last stamp; without, the newest stamp of any producer.
 */
function readLedgerFiles(paths, { now = nowIso(), staleLimitMinutes = 30, historyDays = MIN_HISTORY_DAYS, expectedProducers = null } = {}) {
  checkTs(now, 'now');
  if (!Number.isInteger(staleLimitMinutes) || staleLimitMinutes < 1) invalid('staleLimitMinutes');
  if (!Number.isInteger(historyDays) || historyDays < MIN_HISTORY_DAYS) invalid(`historyDays must be an integer >= ${MIN_HISTORY_DAYS}`);
  if (expectedProducers !== null && (!Array.isArray(expectedProducers) || expectedProducers.length === 0 || !expectedProducers.every((p) => isStr(p) && PRODUCER_RE.test(p)))) invalid('expectedProducers');

  const base = { schema: VIEW_SCHEMA, stale_limit_minutes: staleLimitMinutes, history_days: historyDays, read_at: now };
  const unreadable = (reason) => ({
    ...base, status: 'UNREADABLE', reason, age_minutes: null, stamps: null, can_say_none: false,
    open: null, history: null, ignored_resolves: null, partial_tail: false, degraded: null,
  });

  if (!fs.existsSync(paths.ledger)) return unreadable('LEDGER_MISSING');
  if (!fs.existsSync(paths.heartbeat)) return unreadable('HEARTBEAT_MISSING');
  const f = _foldFile(paths.ledger);
  if (!f.ok) return unreadable(f.reason);
  const h = _readStamps(paths.heartbeat);
  if (!h.ok) return unreadable(h.reason);

  // A producer that never stamped is STALE with no age (plan-coord ruling 2 on #233), not UNREADABLE.
  let refMs = null;
  let noStamp = null;
  if (expectedProducers !== null) {
    const missing = expectedProducers.find((p) => !h.stamps[p]);
    if (missing !== undefined) noStamp = `NO_STAMP_FOR_PRODUCER:${missing}`;
    else refMs = Math.min(...expectedProducers.map((p) => tsMs(h.stamps[p])));
  } else {
    const all = Object.values(h.stamps).map(tsMs);
    if (all.length === 0) noStamp = 'NO_STAMPS';
    else refMs = Math.max(...all);
  }
  const nowMs = tsMs(now);
  const ageMinutes = refMs === null ? null : Math.max(0, Math.floor((nowMs - refMs) / 60000));
  const stale = noStamp !== null || ageMinutes > staleLimitMinutes;
  const degraded = f.badLines > 0 || h.badLines > 0
    ? { badLines: f.badLines, firstBadLine: f.firstBadLine, lastGoodAt: f.lastGoodAt, heartbeatBadLines: h.badLines }
    : null;
  const status = stale ? 'STALE' : degraded ? 'DEGRADED' : 'FRESH';
  const reason = status === 'STALE' ? (noStamp || 'STALE_OVER_LIMIT') : status === 'DEGRADED' ? 'LEDGER_MALFORMED_LINES' : null;

  const open = [...f.open.values()].sort(_byNewest('first_seen'));
  const cutoff = nowMs - historyDays * 86400000;
  const history = f.resolved.filter((r) => tsMs(r.resolved_at) >= cutoff).sort(_byNewest('resolved_at'));
  const stamps = {};
  for (const k of Object.keys(h.stamps).sort()) stamps[k] = h.stamps[k];

  return {
    ...base,
    status,
    reason,
    age_minutes: ageMinutes,
    stamps,
    can_say_none: status === 'FRESH' && open.length === 0,
    open,
    history,
    ignored_resolves: f.ignored,
    partial_tail: f.partialTail,
    degraded,
  };
}

function readLedger(dir, opts) { return readLedgerFiles(ledgerPaths(dir), opts); }

/** What every consumer (Feishu text, desk, QRP) must show for AL5: ids and states only. */
function consumerView(v) {
  if (v.status === 'UNREADABLE') return { status: v.status, open: null, history: null };
  return {
    status: v.status,
    open: v.open.map((r) => [r.id, r.state]),
    history: v.history.map((r) => [r.id, r.state, r.resolved_at]),
  };
}

module.exports = {
  EVENT_SCHEMA, HEARTBEAT_SCHEMA, VIEW_SCHEMA, DEFAULT_DIR, CLASSES, SEVERITIES, MARKETS, AFFECTED_KINDS, MIN_HISTORY_DAYS,
  MALFORMED_CHECK, AlertLedgerInvalid, alertId, ledgerPaths, fire, resolve, reconcile, stamp, readLedger, readLedgerFiles, consumerView,
};
