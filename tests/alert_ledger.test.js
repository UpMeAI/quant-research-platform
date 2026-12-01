'use strict';
// Alert ledger (REQUIREMENT_ALERTS_ON_PAGES_V1 35c108d6): library-level AL1 / AL6 / AL7
// and the AL5 cross-consumer fixture, for both the Node and the Python library.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const al = require('../services/alert-ledger');

const FIX = path.join(__dirname, 'fixtures', 'alert-ledger', 'al5-v1');
const PY_LIB_DIR = path.join(__dirname, '..', 'services', 'alert-ledger');
const python = spawnSync('python3', ['-c', 'import sys; print(sys.version_info >= (3, 8))']).stdout?.toString().trim() === 'True';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-al-')); }

const BASE = {
  check: 'business.plan_missing',
  subject: 'PV_CN_STOCK_BOOK_TREND_V1',
  class: 'business',
  severity: 'critical',
  market: 'CN_A',
  affected: { kind: 'strategy', ids: ['PV_CN_STOCK_BOOK_TREND_V1'] },
  title: 'No trade plan delivered for today',
  evidence: 'q137/evidence/plan_missing/20261201.json',
};

const read = (dir, now, o = {}) => al.readLedger(dir, { now, staleLimitMinutes: 30, historyDays: 7, ...o });

// ---------------- AL1 ----------------

test('AL1: a fired alert is one record with every AL1 field', () => {
  const dir = tmpDir();
  al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  const v = read(dir, '2026-12-02T01:05:00.000Z');
  assert.equal(v.status, 'FRESH');
  assert.equal(v.open.length, 1);
  const r = v.open[0];
  assert.deepEqual(Object.keys(r).sort(), ['affected', 'check', 'class', 'evidence', 'first_seen', 'id', 'last_seen',
    'market', 'producer', 'resolved_at', 'severity', 'state', 'subject', 'title'].sort());
  assert.equal(r.id, al.alertId(BASE.check, BASE.subject));
  assert.match(r.id, /^al_[0-9a-f]{20}$/);
  assert.equal(r.class, 'business');
  assert.equal(r.severity, 'critical');
  assert.equal(r.market, 'CN_A');
  assert.deepEqual(r.affected, { kind: 'strategy', ids: ['PV_CN_STOCK_BOOK_TREND_V1'] });
  assert.equal(r.first_seen, '2026-12-02T01:00:00.000Z');
  assert.equal(r.last_seen, '2026-12-02T01:00:00.000Z');
  assert.equal(r.state, 'OPEN');
  assert.equal(r.resolved_at, null);
  assert.equal(r.evidence, BASE.evidence);
});

test('AL1: id is deterministic from check + subject (sha256 prefix)', () => {
  const want = 'al_' + crypto.createHash('sha256').update('business.plan_missing\nPV_CN_STOCK_BOOK_TREND_V1').digest('hex').slice(0, 20);
  assert.equal(al.alertId('business.plan_missing', 'PV_CN_STOCK_BOOK_TREND_V1'), want);
  assert.notEqual(al.alertId('a.b', 'x'), al.alertId('a.b', 'y'));
});

test('AL1: a re-fire refreshes last_seen instead of duplicating, and the file only grows (append-only)', () => {
  const dir = tmpDir();
  al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  const before = fs.readFileSync(al.ledgerPaths(dir).ledger);
  al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02T01:10:00.000Z' });
  const after = fs.readFileSync(al.ledgerPaths(dir).ledger);
  assert.ok(after.length > before.length);
  assert.ok(after.subarray(0, before.length).equals(before), 'existing bytes must be unchanged');
  const lines = after.toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), ['OPEN', 'SEEN']);
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:10:00.000Z' });
  const v = read(dir, '2026-12-02T01:11:00.000Z');
  assert.equal(v.open.length, 1);
  assert.equal(v.open[0].first_seen, '2026-12-02T01:00:00.000Z');
  assert.equal(v.open[0].last_seen, '2026-12-02T01:10:00.000Z');
});

test('AL1: the writer rejects records missing or violating AL1 fields', () => {
  const dir = tmpDir();
  const bad = [
    { ...BASE, class: 'infra' },
    { ...BASE, severity: 'loud' },
    { ...BASE, market: 'MARS' },
    { ...BASE, evidence: '' },
    { ...BASE, title: undefined },
    { ...BASE, check: 'Has Spaces' },
    { ...BASE, affected: { kind: 'strategy', ids: [] } },
    { ...BASE, affected: { kind: 'none', ids: ['X'] } },
  ];
  for (const b of bad) assert.throws(() => al.fire(dir, b, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' }), /ALERT_LEDGER_INVALID/);
  assert.throws(() => al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02 01:00' }), /ALERT_LEDGER_INVALID/);
  assert.throws(() => al.fire(dir, BASE, { producer: 'Bad Producer', at: '2026-12-02T01:00:00.000Z' }), /ALERT_LEDGER_INVALID/);
  assert.equal(fs.existsSync(al.ledgerPaths(dir).ledger), false, 'nothing written for invalid input');
});

test('AL1: a ledger line whose id does not match check + subject is a bad line (DEGRADED), never folded', () => {
  const dir = tmpDir();
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  const line = { schema: 'qrp.alert_ledger.event.v1', event: 'OPEN', id: 'al_00000000000000000000', at: '2026-12-02T01:00:00.000Z',
    producer: 'q137', ...BASE };
  fs.appendFileSync(al.ledgerPaths(dir).ledger, JSON.stringify(line) + '\n');
  const v = read(dir, '2026-12-02T01:01:00.000Z');
  assert.equal(v.status, 'DEGRADED');
  assert.equal(v.reason, 'LEDGER_MALFORMED_LINES');
  assert.deepEqual(v.open, []);
  assert.deepEqual(v.degraded, { badLines: 1, firstBadLine: 1, lastGoodAt: null, heartbeatBadLines: 0 });
  assert.equal(v.can_say_none, false);
});

// ---------------- malformed lines: DEGRADED, not fail-closed (plan-coord ruling on #233) ----------------

const OTHER = { ...BASE, check: 'data.export_late', subject: 'v6.post_close_export', class: 'data', affected: { kind: 'book', ids: ['CN_STOCK_BOOK'] } };

function ledgerWithBadLine() {
  const dir = tmpDir();
  al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  fs.appendFileSync(al.ledgerPaths(dir).ledger, '{"schema":"qrp.alert_ledger.event.v1","event":"OPEN"\n');
  al.fire(dir, OTHER, { producer: 'freshness-sweep', at: '2026-12-02T01:05:00.000Z' });
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:05:00.000Z' });
  return dir;
}

test('DEGRADED: one malformed line among valid ones lists every valid alert and never says none', () => {
  const dir = ledgerWithBadLine();
  const v = read(dir, '2026-12-02T01:06:00.000Z');
  assert.equal(v.status, 'DEGRADED');
  assert.equal(v.reason, 'LEDGER_MALFORMED_LINES');
  assert.equal(v.age_minutes, 1);
  assert.deepEqual(v.open.map((r) => r.check), ['data.export_late', 'business.plan_missing']);
  assert.deepEqual(v.degraded, { badLines: 1, firstBadLine: 2, lastGoodAt: '2026-12-02T01:05:00.000Z', heartbeatBadLines: 0 });
  assert.equal(v.can_say_none, false);
  // all alerts resolved: still no "none" while a bad line exists
  al.resolve(dir, BASE, { producer: 'q137', at: '2026-12-02T01:07:00.000Z' });
  al.resolve(dir, OTHER, { producer: 'freshness-sweep', at: '2026-12-02T01:07:00.000Z' });
  const w = read(dir, '2026-12-02T01:08:00.000Z');
  assert.equal(w.status, 'DEGRADED');
  assert.deepEqual(w.open, []);
  assert.equal(w.can_say_none, false);
});

test('DEGRADED: a malformed heartbeat line is skipped and counted, other stamps still count', () => {
  const dir = tmpDir();
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  fs.appendFileSync(al.ledgerPaths(dir).heartbeat, 'garbage\n');
  const v = read(dir, '2026-12-02T01:02:00.000Z');
  assert.equal(v.status, 'DEGRADED');
  assert.deepEqual(v.degraded, { badLines: 0, firstBadLine: null, lastGoodAt: null, heartbeatBadLines: 1 });
  assert.equal(v.age_minutes, 2);
  assert.equal(v.can_say_none, false);
});

test('DEGRADED + old stamp -> STALE wins the status, the degraded block is still reported', () => {
  const dir = ledgerWithBadLine();
  const v = read(dir, '2026-12-02T02:00:00.000Z');
  assert.equal(v.status, 'STALE');
  assert.equal(v.degraded.badLines, 1);
  assert.equal(v.open.length, 2);
});

test('UNREADABLE is only for an unreadable file (here: the ledger path is a directory)', () => {
  const dir = tmpDir();
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  const p = al.ledgerPaths(dir).ledger;
  fs.renameSync(p, `${p}.aside-test`);
  fs.mkdirSync(p);
  const v = read(dir, '2026-12-02T01:01:00.000Z');
  assert.equal(v.status, 'UNREADABLE');
  assert.equal(v.reason, 'LEDGER_READ_ERROR');
  assert.equal(v.open, null);
  assert.equal(v.degraded, null);
});

test('reconcile appends one ALERT_LEDGER_MALFORMED alert when it sees bad lines (deduplicated by id)', () => {
  const dir = ledgerWithBadLine();
  const p = al.ledgerPaths(dir).ledger;
  al.reconcile(dir, { producer: 'q137', check: BASE.check, at: '2026-12-02T01:10:00.000Z', firing: [BASE] });
  al.reconcile(dir, { producer: 'freshness-sweep', check: OTHER.check, at: '2026-12-02T01:11:00.000Z', firing: [OTHER] });
  const lines = fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch (_) { return null; } });
  const mal = lines.filter((l) => l && l.check === 'alert_ledger.malformed');
  assert.equal(mal.length, 1, 'exactly one malformed-ledger event across two producer runs');
  assert.equal(mal[0].event, 'OPEN');
  assert.equal(mal[0].subject, p);
  assert.equal(mal[0].id, al.alertId('alert_ledger.malformed', p));
  assert.equal(mal[0].class, 'data');
  assert.equal(mal[0].severity, 'critical');
  assert.equal(mal[0].market, 'MULTI');
  assert.deepEqual(mal[0].affected, { kind: 'none', ids: [] });
  const v = read(dir, '2026-12-02T01:12:00.000Z');
  assert.equal(v.status, 'DEGRADED');
  assert.deepEqual(v.open.map((r) => r.check).sort(), ['alert_ledger.malformed', 'business.plan_missing', 'data.export_late']);
  // a clean ledger never gets one
  const clean = tmpDir();
  al.reconcile(clean, { producer: 'q137', check: BASE.check, at: '2026-12-02T01:10:00.000Z', firing: [BASE] });
  assert.equal(read(clean, '2026-12-02T01:11:00.000Z').open.some((r) => r.check === 'alert_ledger.malformed'), false);
});

// ---------------- AL6 ----------------

test('AL6: fresh with nothing open -> FRESH, open [] and can_say_none', () => {
  const dir = tmpDir();
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  const v = read(dir, '2026-12-02T01:20:00.000Z');
  assert.equal(v.status, 'FRESH');
  assert.equal(v.age_minutes, 20);
  assert.deepEqual(v.open, []);
  assert.equal(v.can_say_none, true);
});

test('AL6: an old stamp -> STALE with minutes; never can_say_none', () => {
  const dir = tmpDir();
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  const v = read(dir, '2026-12-02T01:45:00.000Z');
  assert.equal(v.status, 'STALE');
  assert.equal(v.age_minutes, 45);
  assert.equal(v.can_say_none, false);
  assert.deepEqual(v.open, []);
});

test('AL6: missing ledger dir, missing stamp, or a never-stamped expected producer -> UNREADABLE with nulls', () => {
  const none = read(path.join(tmpDir(), 'does-not-exist'), '2026-12-02T01:00:00.000Z');
  assert.equal(none.status, 'UNREADABLE');
  assert.equal(none.reason, 'LEDGER_MISSING');
  assert.equal(none.open, null);
  assert.equal(none.history, null);
  assert.equal(none.can_say_none, false);

  const dir = tmpDir();
  al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  const noStamp = read(dir, '2026-12-02T01:01:00.000Z');
  assert.equal(noStamp.status, 'UNREADABLE');
  assert.equal(noStamp.reason, 'HEARTBEAT_MISSING');

});

test('AL6 (plan-coord ruling 2): a never-stamped expected producer -> STALE, age null, reason kept, alerts still listed', () => {
  const dir = tmpDir();
  al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  const v = read(dir, '2026-12-02T01:01:00.000Z', { expectedProducers: ['q137', 'freshness-sweep'] });
  assert.equal(v.status, 'STALE');
  assert.equal(v.reason, 'NO_STAMP_FOR_PRODUCER:freshness-sweep');
  assert.equal(v.age_minutes, null);
  assert.equal(v.can_say_none, false);
  assert.deepEqual(v.stamps, { q137: '2026-12-02T01:00:00.000Z' });
  assert.deepEqual(v.open.map((r) => r.id), [al.alertId(BASE.check, BASE.subject)]);
});

test('AL6 (plan-coord ruling 2): a heartbeat file with no stamps -> STALE NO_STAMPS, never "none"', () => {
  const dir = tmpDir();
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  // an empty heartbeat file beside an empty ledger: move the real one aside, create an empty one
  const hb = al.ledgerPaths(dir).heartbeat;
  fs.renameSync(hb, `${hb}.aside-test`);
  fs.closeSync(fs.openSync(hb, 'wx'));
  const v = read(dir, '2026-12-02T01:01:00.000Z');
  assert.equal(v.status, 'STALE');
  assert.equal(v.reason, 'NO_STAMPS');
  assert.equal(v.age_minutes, null);
  assert.equal(v.can_say_none, false);
  assert.deepEqual(v.stamps, {});
  assert.deepEqual(v.open, []);
  assert.equal(v.degraded, null);
  // only malformed heartbeat lines: still NO_STAMPS, plus the degraded block
  fs.appendFileSync(hb, 'garbage\n');
  const w = read(dir, '2026-12-02T01:01:00.000Z');
  assert.equal(w.status, 'STALE');
  assert.equal(w.reason, 'NO_STAMPS');
  assert.deepEqual(w.degraded, { badLines: 0, firstBadLine: null, lastGoodAt: null, heartbeatBadLines: 1 });
});

test('AL6: the stamp alone creates an empty ledger, so a fresh writer with no alerts reads FRESH', () => {
  const dir = path.join(tmpDir(), 'alerts');
  al.stamp(dir, { producer: 'freshness-sweep', at: '2026-12-02T01:00:00.000Z' });
  assert.equal(fs.statSync(al.ledgerPaths(dir).ledger).size, 0);
  assert.equal(read(dir, '2026-12-02T01:00:30.000Z').status, 'FRESH');
});

// ---------------- AL7 ----------------

test('AL7: reconcile resolves alerts that stopped firing, with resolved_at; they leave OPEN and stay in history', () => {
  const dir = tmpDir();
  const other = { ...BASE, subject: 'PV_US_ETF_V1', affected: { kind: 'strategy', ids: ['PV_US_ETF_V1'] }, market: 'US_EQUITY' };
  al.reconcile(dir, { producer: 'q137', check: BASE.check, at: '2026-12-02T01:00:00.000Z', firing: [BASE, other] });
  let v = read(dir, '2026-12-02T01:01:00.000Z');
  assert.equal(v.open.length, 2);
  al.reconcile(dir, { producer: 'q137', check: BASE.check, at: '2026-12-02T02:00:00.000Z', firing: [other] });
  v = read(dir, '2026-12-02T02:01:00.000Z');
  assert.deepEqual(v.open.map((r) => r.subject), ['PV_US_ETF_V1']);
  assert.equal(v.history.length, 1);
  assert.equal(v.history[0].id, al.alertId(BASE.check, BASE.subject));
  assert.equal(v.history[0].state, 'RESOLVED');
  assert.equal(v.history[0].resolved_at, '2026-12-02T02:00:00.000Z');
  assert.equal(v.history[0].last_seen, '2026-12-02T01:00:00.000Z');
});

test('AL7: reconcile only resolves its own check; a firing alert of another check is untouched', () => {
  const dir = tmpDir();
  const otherCheck = { ...BASE, check: 'data.export_late', subject: 'v6.post_close_export', class: 'data', affected: { kind: 'book', ids: ['CN_STOCK_BOOK'] } };
  al.fire(dir, otherCheck, { producer: 'freshness-sweep', at: '2026-12-02T01:00:00.000Z' });
  al.reconcile(dir, { producer: 'q137', check: BASE.check, at: '2026-12-02T01:30:00.000Z', firing: [] });
  al.stamp(dir, { producer: 'freshness-sweep', at: '2026-12-02T01:30:00.000Z' });
  const v = read(dir, '2026-12-02T01:31:00.000Z');
  assert.deepEqual(v.open.map((r) => r.check), ['data.export_late']);
  assert.throws(() => al.reconcile(dir, { producer: 'q137', check: BASE.check, at: '2026-12-02T01:40:00.000Z', firing: [otherCheck] }), /ALERT_LEDGER_INVALID/);
});

test('AL7: history keeps >= 7 days; older resolutions drop out; a window under 7 days is refused', () => {
  const dir = tmpDir();
  al.fire(dir, BASE, { producer: 'q137', at: '2026-11-20T00:00:00.000Z' });
  al.resolve(dir, BASE, { producer: 'q137', at: '2026-11-24T00:00:00.000Z' });
  const b = { ...BASE, subject: 'S2', affected: { kind: 'none', ids: [] } };
  al.fire(dir, b, { producer: 'q137', at: '2026-11-25T00:00:00.000Z' });
  al.resolve(dir, b, { producer: 'q137', at: '2026-11-26T00:00:00.000Z' });
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T00:00:00.000Z' });
  const v = read(dir, '2026-12-02T00:10:00.000Z');
  assert.deepEqual(v.history.map((r) => r.subject), ['S2']);
  assert.throws(() => read(dir, '2026-12-02T00:10:00.000Z', { historyDays: 6 }), /ALERT_LEDGER_INVALID/);
  assert.equal(read(dir, '2026-12-02T00:10:00.000Z', { historyDays: 9 }).history.length, 2);
});

test('AL7: resolve of a non-open alert writes nothing; a re-fire after resolve opens a new episode', () => {
  const dir = tmpDir();
  assert.equal(al.resolve(dir, BASE, { producer: 'q137', at: '2026-12-02T00:00:00.000Z' }), false);
  assert.equal(fs.existsSync(al.ledgerPaths(dir).ledger), false);
  al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  assert.equal(al.resolve(dir, BASE, { producer: 'q137', at: '2026-12-02T02:00:00.000Z' }), true);
  al.fire(dir, BASE, { producer: 'q137', at: '2026-12-02T03:00:00.000Z' });
  al.stamp(dir, { producer: 'q137', at: '2026-12-02T03:00:00.000Z' });
  const v = read(dir, '2026-12-02T03:01:00.000Z');
  assert.equal(v.open.length, 1);
  assert.equal(v.open[0].first_seen, '2026-12-02T03:00:00.000Z');
  assert.equal(v.history.length, 1);
  assert.equal(v.history[0].resolved_at, '2026-12-02T02:00:00.000Z');
});

// ---------------- AL5 fixture ----------------

const FIXTURE = JSON.parse(fs.readFileSync(path.join(FIX, 'expected.json'), 'utf8'));

function expectedView(c) {
  const e = c.view;
  const expand = (keys) => (keys === null ? null : keys.map((k) => FIXTURE.records[k]));
  return {
    schema: 'qrp.alert_ledger.view.v1',
    status: e.status,
    reason: e.reason,
    age_minutes: e.age_minutes,
    stale_limit_minutes: c.input.stale_limit_minutes,
    history_days: c.input.history_days,
    read_at: c.input.now,
    stamps: e.stamps,
    can_say_none: e.can_say_none,
    open: expand(e.open),
    history: expand(e.history),
    ignored_resolves: e.ignored_resolves,
    partial_tail: e.partial_tail,
    degraded: e.degraded,
  };
}

function nodeView(c) {
  return al.readLedgerFiles(
    { ledger: path.join(FIX, c.input.ledger), heartbeat: path.join(FIX, c.input.heartbeat) },
    { now: c.input.now, staleLimitMinutes: c.input.stale_limit_minutes, historyDays: c.input.history_days, expectedProducers: c.input.expected_producers },
  );
}

test('AL5: fixture SHA256SUMS matches every fixture file (pin by sha)', () => {
  const lines = fs.readFileSync(path.join(FIX, 'SHA256SUMS'), 'utf8').split('\n').filter(Boolean);
  const listed = new Set();
  for (const line of lines) {
    const m = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line);
    assert.ok(m, `malformed ${line}`);
    listed.add(m[2]);
    const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(FIX, m[2]))).digest('hex');
    assert.equal(got, m[1], m[2]);
  }
  const onDisk = fs.readdirSync(FIX).filter((f) => f !== 'SHA256SUMS' && f !== 'README.md').sort();
  assert.deepEqual([...listed].sort(), onDisk);
});

for (const c of FIXTURE.cases) {
  test(`AL5 node reader: fixture case ${c.name}`, () => {
    const v = nodeView(c);
    assert.deepEqual(v, expectedView(c));
    assert.deepEqual(al.consumerView(v), c.consumer);
  });
}

test('AL5 python reader: every fixture case gives the same view and consumer ids/states', { skip: !python && 'python3 (>= 3.8) not on PATH' }, () => {
  const script = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import alert_ledger as al',
    'fx = json.load(open(sys.argv[2] + "/expected.json"))',
    'out = {}',
    'for c in fx["cases"]:',
    '    i = c["input"]',
    '    v = al.read_ledger_files({"ledger": sys.argv[2] + "/" + i["ledger"], "heartbeat": sys.argv[2] + "/" + i["heartbeat"]},',
    '        now=i["now"], stale_limit_minutes=i["stale_limit_minutes"], history_days=i["history_days"], expected_producers=i["expected_producers"])',
    '    out[c["name"]] = {"view": v, "consumer": al.consumer_view(v)}',
    'print(json.dumps(out))',
  ].join('\n');
  const r = spawnSync('python3', ['-I', '-B', '-c', script, PY_LIB_DIR, FIX], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  for (const c of FIXTURE.cases) {
    assert.deepEqual(out[c.name].view, expectedView(c), c.name);
    assert.deepEqual(out[c.name].consumer, c.consumer, c.name);
  }
});

test('AL1/AL5: the python writer and the node writer produce ledgers each reader folds identically', { skip: !python && 'python3 (>= 3.8) not on PATH' }, () => {
  const pyDir = tmpDir();
  const script = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import alert_ledger as al',
    'd = sys.argv[2]; base = json.loads(sys.argv[3])',
    'al.fire(d, base, producer="q137", at="2026-12-02T01:00:00.000Z")',
    'al.fire(d, base, producer="q137", at="2026-12-02T01:10:00.000Z")',
    'other = dict(base, subject="S2", affected={"kind": "none", "ids": []})',
    'al.reconcile(d, producer="q137", check=base["check"], at="2026-12-02T01:20:00.000Z", firing=[other])',
    'al.stamp(d, producer="q137", at="2026-12-02T01:20:00.000Z")',
    'print(al.alert_id(base["check"], base["subject"]))',
  ].join('\n');
  const r = spawnSync('python3', ['-I', '-B', '-c', script, PY_LIB_DIR, pyDir, JSON.stringify(BASE)], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), al.alertId(BASE.check, BASE.subject));

  const jsDir = tmpDir();
  al.fire(jsDir, BASE, { producer: 'q137', at: '2026-12-02T01:00:00.000Z' });
  al.fire(jsDir, BASE, { producer: 'q137', at: '2026-12-02T01:10:00.000Z' });
  al.reconcile(jsDir, { producer: 'q137', check: BASE.check, at: '2026-12-02T01:20:00.000Z', firing: [{ ...BASE, subject: 'S2', affected: { kind: 'none', ids: [] } }] });
  al.stamp(jsDir, { producer: 'q137', at: '2026-12-02T01:20:00.000Z' });

  const parse = (d) => fs.readFileSync(al.ledgerPaths(d).ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(parse(pyDir), parse(jsDir));
  const now = '2026-12-02T01:21:00.000Z';
  const vPy = read(pyDir, now);
  assert.deepEqual(vPy, read(jsDir, now));
  assert.deepEqual(vPy.open.map((x) => x.subject), ['S2']);
  assert.deepEqual(vPy.history.map((x) => [x.subject, x.first_seen, x.last_seen, x.resolved_at]),
    [['PV_CN_STOCK_BOOK_TREND_V1', '2026-12-02T01:00:00.000Z', '2026-12-02T01:10:00.000Z', '2026-12-02T01:20:00.000Z']]);
});

test('DEGRADED: python reconcile on a ledger with a bad line writes the same malformed alert as node, once', { skip: !python && 'python3 (>= 3.8) not on PATH' }, () => {
  const jsDir = ledgerWithBadLine();
  const pyDir = ledgerWithBadLine();
  const script = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import alert_ledger as al',
    'd = sys.argv[2]; base = json.loads(sys.argv[3])',
    'al.reconcile(d, producer="q137", check=base["check"], at="2026-12-02T01:10:00.000Z", firing=[base])',
    'al.reconcile(d, producer="q137", check=base["check"], at="2026-12-02T01:11:00.000Z", firing=[base])',
    'v = al.read_ledger(d, now="2026-12-02T01:12:00.000Z")',
    'print(json.dumps({"status": v["status"], "degraded": v["degraded"]}))',
  ].join('\n');
  const r = spawnSync('python3', ['-I', '-B', '-c', script, PY_LIB_DIR, pyDir, JSON.stringify(BASE)], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { status: 'DEGRADED', degraded: { badLines: 1, firstBadLine: 2, lastGoodAt: '2026-12-02T01:11:00.000Z', heartbeatBadLines: 0 } });
  al.reconcile(jsDir, { producer: 'q137', check: BASE.check, at: '2026-12-02T01:10:00.000Z', firing: [BASE] });
  al.reconcile(jsDir, { producer: 'q137', check: BASE.check, at: '2026-12-02T01:11:00.000Z', firing: [BASE] });
  // same events except the subject, which is each ledger's own path
  const parse = (d) => fs.readFileSync(al.ledgerPaths(d).ledger, 'utf8').trim().split('\n')
    .map((l) => { try { return JSON.parse(l); } catch (_) { return 'BAD'; } })
    .map((e) => (e !== 'BAD' && e.check === 'alert_ledger.malformed' ? { ...e, id: 'X', subject: 'X', title: 'X', evidence: 'X' } : e));
  assert.deepEqual(parse(pyDir), parse(jsDir));
  assert.equal(parse(pyDir).filter((e) => e !== 'BAD' && e.check === 'alert_ledger.malformed').length, 1);
  assert.deepEqual(read(pyDir, '2026-12-02T01:12:00.000Z').open.map((x) => x.check).sort(), read(jsDir, '2026-12-02T01:12:00.000Z').open.map((x) => x.check).sort());
});
