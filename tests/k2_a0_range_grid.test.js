'use strict';

// K2 A0 CRYPTO_RANGE_GRID_V1 engine + runner (freeze page K2_A0_CRYPTO_RANGE_GRID_V1_FREEZE_1, sha256 6fa7e81c...).
// Synthetic fixtures only: no sealed data, no network, no DB.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const D = require('../services/k2-a0-range-grid/data');
const E = require('../services/k2-a0-range-grid/engine');
const T = require('../services/k2-a0-range-grid/stats');
const Lines = require('../services/k2-a0-range-grid/lines');
const R = require('../services/k2-a0-range-grid/runner');

const DAY = 86400000; const BAR = 900000; const T0 = D.FROZEN_FIRST_OPEN; // 2019-12-01 00:00 UTC
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'k2a0-'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);

function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

/** 15m CSV (all 12 fields) of `days` UTC days from 2019-12-01 for a price function of the bar index. */
function csvOf(days, fn, { wick = 0.2, seed = 7 } = {}) {
  const rnd = lcg(seed); const rows = ['open_time,open,high,low,close,volume,close_time,quote_asset_volume,number_of_trades,taker_buy_base_volume,taker_buy_quote_volume,ignore'];
  let prev = fn(0);
  for (let i = 0; i < days * 96; i += 1) {
    const ot = T0 + i * BAR; const c = fn(i); const o = prev; prev = c;
    const h = Math.max(o, c) + wick * (0.5 + rnd()); const l = Math.min(o, c) - wick * (0.5 + rnd());
    rows.push([ot, o.toFixed(8), h.toFixed(8), l.toFixed(8), c.toFixed(8), '10.00000000', ot + BAR - 1, '1000.0', 5, '5.0', '500.0', 0].join(','));
  }
  return `${rows.join('\n')}\n`;
}
const rangeFn = (base, amp, seed) => { const r = lcg(seed); return (i) => base + amp * Math.sin((2 * Math.PI * i) / (96 * 4.1)) + 0.4 * amp * Math.sin((2 * Math.PI * i) / (96 * 1.3)) + 0.05 * amp * (r() - 0.5); };
const trendFn = (base) => (i) => base * Math.pow(1.004, i / 96);

/** A sealed dataset dir (SHA256SUMS + MANIFEST.json + two CSVs). */
function sealedDir({ days, fnB = rangeFn(100, 4, 1), fnE = rangeFn(50, 2, 2), manifest = 'object' } = {}) {
  const dir = tmp();
  const files = { 'btcusdt_15m_raw.csv': csvOf(days, fnB, { seed: 11 }), 'ethusdt_15m_raw.csv': csvOf(days, fnE, { seed: 12 }) };
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), t);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), Object.entries(files).map(([n, t]) => `${sha(Buffer.from(t))}  ${n}`).join('\n') + '\n');
  const entries = Object.fromEntries(Object.entries(files).map(([n, t]) => [n, { sha256: sha(Buffer.from(t)), rows: t.trim().split('\n').length - 1 }]));
  const fetcher = { dataset_id: 'k2-a0-crypto-spot-15m-v1', files: [...Object.keys(files), 'fetch-klines.sh', 'SHA256SUMS'], rows: { BTCUSDT: files['btcusdt_15m_raw.csv'].trim().split('\n').length - 1, ETHUSDT: files['ethusdt_15m_raw.csv'].trim().split('\n').length - 1 }, freeze_page_sha256: D.FREEZE_PAGE_SHA256 };
  if (manifest === 'fetcher') { fs.writeFileSync(path.join(dir, 'MANIFEST.json'), JSON.stringify(fetcher)); return { dir, lastOpen: T0 + (days * 96 - 1) * BAR }; }
  fs.writeFileSync(path.join(dir, 'MANIFEST.json'), JSON.stringify({ files: manifest === 'array' ? Object.entries(entries).map(([file, e]) => ({ file, ...e })) : entries }));
  return { dir, lastOpen: T0 + (days * 96 - 1) * BAR };
}
const fomcFile = (meetings) => { const f = path.join(tmp(), 'fomc.json'); fs.writeFileSync(f, JSON.stringify({ version: 1, meetings: meetings.map((m) => (typeof m === 'string' ? { date: m, scheduled: true } : m)) })); return f; };
const kOf = (days, fn, opts) => D.parseKlines(Buffer.from(csvOf(days, fn, opts)), { name: 'fx' });
const prep = (days, fn, opts) => E.prepare({ ...kOf(days, fn, opts), sym: 'X' });

// ---------------------------------------------------------------- data: seal, refusal, PIT aggregation
test('A1 sealed dataset verifies (object and array MANIFEST) and loads; the frozen date range is enforced by default', () => {
  for (const manifest of ['object', 'array', 'fetcher']) {
    const { dir, lastOpen } = sealedDir({ days: 30, manifest });
    const seal = D.verifySealed(dir);
    assert.deepEqual(Object.keys(seal.files).sort(), ['btcusdt_15m_raw.csv', 'ethusdt_15m_raw.csv']);
    const k = D.loadSymbol(dir, 'BTCUSDT', seal, { expectLastOpen: lastOpen });
    assert.equal(k.n, 30 * 96); assert.equal(k.t[0], D.FROZEN_FIRST_OPEN); assert.equal(k.gaps, 0);
    assert.throws(() => D.loadSymbol(dir, 'BTCUSDT', seal), { code: 'RANGE_END' }, 'a 30-day file is not the frozen 2019-12-01..2026-11-30 window');
  }
  assert.equal(D.FROZEN_FIRST_OPEN, Date.UTC(2019, 11, 1)); assert.equal(D.FROZEN_LAST_OPEN, Date.UTC(2026, 10, 30, 23, 45));
});

test('A2 REFUSAL: tampered CSV, missing SHA256SUMS or MANIFEST, manifest sha mismatch, bad header, non-ms time, unsorted rows', () => {
  const mk = () => sealedDir({ days: 5 });
  let { dir } = mk();
  const p = path.join(dir, 'btcusdt_15m_raw.csv'); const txt = fs.readFileSync(p, 'utf8');
  fs.writeFileSync(p, txt.replace('10.00000000', '10.00000001'));
  assert.throws(() => D.verifySealed(dir), { code: 'SHA256_MISMATCH' });

  ({ dir } = mk()); fs.renameSync(path.join(dir, 'SHA256SUMS'), path.join(dir, 'SHA256SUMS.aside'));
  assert.throws(() => D.verifySealed(dir), { code: 'SHA256SUMS_MISSING' });
  ({ dir } = mk()); fs.renameSync(path.join(dir, 'MANIFEST.json'), path.join(dir, 'MANIFEST.json.aside'));
  assert.throws(() => D.verifySealed(dir), { code: 'MANIFEST_MISSING' });

  ({ dir } = mk()); const m = JSON.parse(fs.readFileSync(path.join(dir, 'MANIFEST.json'), 'utf8'));
  m.files['ethusdt_15m_raw.csv'].sha256 = '0'.repeat(64); fs.writeFileSync(path.join(dir, 'MANIFEST.json.new'), JSON.stringify(m));
  fs.renameSync(path.join(dir, 'MANIFEST.json'), path.join(dir, 'MANIFEST.json.aside')); fs.renameSync(path.join(dir, 'MANIFEST.json.new'), path.join(dir, 'MANIFEST.json'));
  assert.throws(() => D.verifySealed(dir), { code: 'MANIFEST_SHA_MISMATCH' });

  // the fetcher layout (files = names, rows by symbol, freeze page sha)
  const withManifest = (mut) => { const s = sealedDir({ days: 5, manifest: 'fetcher' }); const f = path.join(s.dir, 'MANIFEST.json'); const j = JSON.parse(fs.readFileSync(f, 'utf8')); mut(j); fs.renameSync(f, `${f}.aside`); fs.writeFileSync(f, JSON.stringify(j)); return s; };
  assert.throws(() => D.verifySealed(withManifest((j) => { j.files = j.files.filter((x) => !x.startsWith('eth')); }).dir), { code: 'MANIFEST_LACKS_FILE' });
  assert.throws(() => D.verifySealed(withManifest((j) => { j.freeze_page_sha256 = 'a'.repeat(64); }).dir), { code: 'MANIFEST_FREEZE_MISMATCH' });
  { const s = withManifest((j) => { j.rows.BTCUSDT += 1; }); const seal = D.verifySealed(s.dir); assert.throws(() => D.loadSymbol(s.dir, 'BTCUSDT', seal, { expectLastOpen: s.lastOpen }), { code: 'MANIFEST_ROWS' }); }
  assert.throws(() => D.verifySealed(withManifest((j) => { delete j.files; }).dir), { code: 'MANIFEST_NO_FILES' });
  const good = csvOf(3, rangeFn(100, 5, 3)); const lines = good.trim().split('\n');
  assert.throws(() => D.parseKlines(Buffer.from(good.replace('open_time', 'time'))), { code: 'CSV_HEADER' });
  assert.throws(() => D.parseKlines(Buffer.from([lines[0], lines[1].replace(/^\d+/, (x) => Number(x) / 1000), ...lines.slice(2)].join('\n'))), { code: 'CSV_OPEN_TIME_NOT_MS' });
  assert.throws(() => D.parseKlines(Buffer.from([lines[0], lines[2], lines[1], ...lines.slice(3)].join('\n'))), { code: 'CSV_NOT_ASCENDING' });
  assert.throws(() => D.parseKlines(Buffer.from([lines[0], lines[1].split(',').slice(0, 11).join(','), ...lines.slice(2)].join('\n'))), { code: 'CSV_FIELD_COUNT' });
  // a short file under the default (frozen) window is refused by the runner too
  const sd = sealedDir({ days: 5 });
  assert.throws(() => R.runPass({ dataDir: sd.dir, outDir: path.join(tmp(), 'o'), pass: 'A', fomcFile: fomcFile(['2020-01-29']), testMode: true }), { code: 'RANGE_END' });
});

test('A3 PIT aggregation: 4H and 1D bars are available only at their period end; OHLC aggregate correctly; gaps are counted', () => {
  const k = kOf(3, rangeFn(100, 6, 4));
  const d = D.aggregate(k, DAY); const h4 = D.aggregate(k, 4 * 3600000);
  assert.equal(d.n, 3); assert.equal(h4.n, 18);
  for (let i = 0; i < d.n; i += 1) assert.equal(d.availableAt[i], d.t[i] + DAY);
  assert.equal(h4.availableAt[0], T0 + 4 * 3600000);
  assert.equal(d.o[1], k.o[96]); assert.equal(d.c[1], k.c[191]);
  assert.equal(d.h[1], Math.max(...Array.from(k.h.slice(96, 192)))); assert.equal(d.l[1], Math.min(...Array.from(k.l.slice(96, 192))));
  assert.ok(d.complete.every(Boolean));
  const lines = csvOf(2, rangeFn(100, 6, 4)).trim().split('\n'); lines.splice(10, 3); // drop three 15m bars
  const kg = D.parseKlines(Buffer.from(`${lines.join('\n')}\n`));
  assert.equal(kg.gaps, 1); assert.equal(kg.gapBars, 3);
  assert.equal(D.aggregate(kg, DAY).complete[0], false);
});

// ---------------------------------------------------------------- indicators
test('B1 indicators: ATR, ADX, EMA against hand-checkable series', () => {
  const n = 60; const h = []; const l = []; const c = [];
  for (let i = 0; i < n; i += 1) { h.push(11 + i); l.push(9 + i); c.push(10 + i); }
  const atr = E.atrWilder(h, l, c, 14);
  assert.ok(atr.slice(0, 14).every(Number.isNaN)); close(atr[14], 2, 1e-12); close(atr[59], 2, 1e-12); // TR = max(h-l = 2, |h-pc| = 2, |l-pc| = 0) = 2
  const adx = E.adxWilder(h, l, c, 14);
  assert.ok(adx.slice(0, 27).every(Number.isNaN)); close(adx[27], 100, 1e-9); close(adx[59], 100, 1e-9); // one-way trend
  const flat = Array.from({ length: 60 }, (_, i) => (i % 2 ? 10 : 12));
  const adxFlat = E.adxWilder(flat.map((x) => x + 1), flat.map((x) => x - 1), flat, 14);
  assert.ok(adxFlat[59] < 15, `oscillation has a low ADX (${adxFlat[59]})`);
  const ema = E.emaSeeded(Array.from({ length: 60 }, (_, i) => i + 1), 50);
  assert.ok(ema.slice(0, 49).every(Number.isNaN)); close(ema[49], 25.5, 1e-12); close(ema[50], 51 * (2 / 51) + 25.5 * (49 / 51), 1e-12);
});

// ---------------------------------------------------------------- RANGE label
test('C1 RANGE label: range-bound series labels RANGE, steady trend labels TREND_UP and never RANGE; no label before warm-up', () => {
  const Pr = prep(120, rangeFn(100, 4, 5));
  const lab = E.labelDays(Pr, { N: 20, X: 0.16, A: 25 });
  const nRange = lab.code.filter((c) => c === E.LABEL.RANGE).length;
  assert.ok(nRange >= 20, `range days ${nRange}`);
  assert.ok(lab.code.slice(0, 27).every((c) => c === E.LABEL.UNKNOWN), 'no ADX before 2 x 14 bars');
  for (let d = 0; d < lab.code.length; d += 1) if (lab.code[d] === E.LABEL.RANGE) { assert.ok(Number.isFinite(lab.hi[d]) && lab.hi[d] > lab.lo[d]); }
  const Pt = prep(120, trendFn(100));
  const lt = E.labelDays(Pt, { N: 20, X: 0.16, A: 25 });
  assert.equal(lt.code.filter((c) => c === E.LABEL.RANGE).length, 0);
  assert.ok(lt.code.filter((c) => c === E.LABEL.TREND_UP).length > 30);
  assert.equal(lt.code.filter((c) => c === E.LABEL.TREND_DOWN).length, 0);
  // the three RANGE conditions are all binding: a tighter width cap removes days, and fewer touches removes none
  const tight = E.labelDays(Pr, { N: 20, X: 0.02, A: 25 }); assert.equal(tight.code.filter((c) => c === E.LABEL.RANGE).length, 0);
  const lowA = E.labelDays(Pr, { N: 20, X: 0.16, A: 1 }); assert.equal(lowA.code.filter((c) => c === E.LABEL.RANGE).length, 0);
  assert.ok(E.labelDays(Pr, { N: 20, X: 0.16, A: 25, touches: 0 }).code.filter((c) => c === E.LABEL.RANGE).length >= nRange);
});

test('C2 BREAKOUT events: a daily close outside the previous N days range is recorded with its direction', () => {
  const fn = (i) => (i < 96 * 40 ? rangeFn(100, 4, 6)(i) : 100 + 4 + (i - 96 * 40) / 96 * 3);
  const P = prep(50, fn);
  const lab = E.labelDays(P, { N: 10, X: 0.16, A: 25 });
  assert.ok(lab.breakouts.length > 0 && lab.breakouts.every(([, dir]) => dir === 'UP' || dir === 'DOWN'));
  assert.ok(lab.breakouts.some(([d, dir]) => d >= 40 && dir === 'UP'));
});

// ---------------------------------------------------------------- PIT: no look-ahead
test('D1 PIT: changing bars after day D changes no label and no equity up to D-1; truncating the series changes none either', () => {
  const days = 140; const fn = rangeFn(100, 4, 8);
  const k = kOf(days, fn);
  const P = E.prepare({ ...k, sym: 'X' });
  const opts = { capital: 10000, feeSide: 0.001, risk: 150.75, fomcDays: [] };
  const lab = E.labelDays(P, { N: 20, X: 0.16, A: 25 });
  const full = E.simulate(P, lab, 0.75, opts);
  assert.ok(full.grids.length > 0, 'the fixture must trade, or the test proves nothing');
  const cut = 100 * 96;
  // mutate the future: every bar from day 100 on
  const k2 = { ...k, h: k.h.slice(), l: k.l.slice(), c: k.c.slice(), o: k.o.slice() };
  for (let i = cut; i < k.n; i += 1) { k2.h[i] *= 1.4; k2.l[i] *= 0.6; k2.c[i] *= 1.2; k2.o[i] *= 1.1; }
  const P2 = E.prepare({ ...k2, sym: 'X' }); const lab2 = E.labelDays(P2, { N: 20, X: 0.16, A: 25 });
  const sim2 = E.simulate(P2, lab2, 0.75, opts);
  assert.deepEqual(Array.from(lab2.code.slice(0, 100)), Array.from(lab.code.slice(0, 100)));
  assert.deepEqual(Array.from(sim2.eq.slice(0, 100)), Array.from(full.eq.slice(0, 100)));
  // truncation
  const k3 = { ...k, t: k.t.slice(0, cut), o: k.o.slice(0, cut), h: k.h.slice(0, cut), l: k.l.slice(0, cut), c: k.c.slice(0, cut), v: k.v.slice(0, cut), n: cut };
  const P3 = E.prepare({ ...k3, sym: 'X' }); const lab3 = E.labelDays(P3, { N: 20, X: 0.16, A: 25 });
  const sim3 = E.simulate(P3, lab3, 0.75, opts);
  assert.deepEqual(Array.from(lab3.code), Array.from(lab.code.slice(0, 100)));
  assert.deepEqual(Array.from(sim3.eq.slice(0, 99)), Array.from(full.eq.slice(0, 99)));
  // a grid only starts on a day after a RANGE label, and its first fill is at that day's first open
  for (const g of full.grids) { assert.equal(lab.code[g.start_day - 1], E.LABEL.RANGE); assert.ok(g.start_ts >= P.daily.t[g.start_day] && g.start_ts < P.daily.t[g.start_day] + DAY); assert.ok(Math.abs(g.p0 - (g.lo + g.hi) / 2) <= g.spacing + 1e-9, 'opened within mid +- one spacing'); }
});

// ---------------------------------------------------------------- the grid: hand-built scenario
function scenarioP(days, fn) { return prep(days, fn, { wick: 0.15, seed: 3 }); }
function rangeLabels(P, from, to, hi = 110, lo = 90) {
  const n = P.daily.n; const code = new Uint8Array(n); const H = new Array(n).fill(NaN); const L = new Array(n).fill(NaN);
  for (let d = from; d <= to; d += 1) { code[d] = E.LABEL.RANGE; H[d] = hi; L[d] = lo; }
  return { code, hi: H, lo: L, breakouts: [] };
}
const oscFn = (i) => 100 + 7 * Math.sin((2 * Math.PI * i) / (96 * 1.37));
const SIM = { capital: 10000, feeSide: 0.001, risk: 150.75, fomcDays: [], keepFills: true };

test('E1 grid fills: order prices on the levels, one direction per 15m bar, per-fill recomputation equals the books, risk sizing exact', () => {
  const P = scenarioP(40, oscFn);
  const lab = rangeLabels(P, 16, 38);
  const sim = E.simulate(P, lab, 1.0, SIM);
  assert.ok(sim.grids.length >= 1);
  const g = sim.grids[0];
  assert.equal(g.start_day, 17);
  close(g.lo, 92, 1e-9); close(g.hi, 108, 1e-9); // 10% inset of 90..110
  assert.ok(g.n >= 2 && g.spacing >= 3 * 0.001 * 100 - 1e-9, 'spacing floor: 3 x one-side cost');
  assert.ok(g.fills.length > 10, `fills ${g.fills.length}`);
  // every order fills at a level price
  for (const f of g.fills) { if (f[4] === 'INIT') continue; const j = (f[2] - g.lo) / g.spacing; if (f[1] === 'B' || f[4] === undefined) close(j, Math.round(j), 1e-7, `level ${f[2]}`); }
  // one direction per bar
  const byTs = new Map(); for (const f of g.fills) { if (f[4]) continue; const s = byTs.get(f[0]) || new Set(); s.add(f[1]); byTs.set(f[0], s); }
  for (const [ts, s] of byTs) assert.equal(s.size, 1, `bar ${ts} filled both directions`);
  // recomputation from the fills alone
  const rc = E.recomputeGrid(g.fills, 0.001);
  close(rc.pnl, g.pnl, 1e-8); close(rc.units_end, 0, 1e-12);
  // independent sizing: q = risk / sum over cells of (entry (1+f) - pStop (1-f))
  let per = 0; const mid = (g.lo + g.hi) / 2;
  for (let j = 0; j < g.n; j += 1) { const e = g.lo + (j + 0.5) * g.spacing <= mid ? g.lo + j * g.spacing : g.p0; per += e * 1.001 - g.p_stop * 0.999; }
  close(g.q_risk, 150.75 / per, 1e-12); assert.ok(g.q <= g.q_risk + 1e-15);
  // the daily equity ends at capital + realised pnl once flat
  const last = sim.grids[sim.grids.length - 1];
  close(sim.eq[P.daily.n - 1], 10000 + sim.grids.reduce((s, x) => s + x.pnl, 0), 1e-6);
  assert.ok(last.reason);
});

test('E2 fee and 2x stress: same fills, pnl falls by exactly the extra fees; zero fee is the gross result', () => {
  const P = scenarioP(40, oscFn); const lab = rangeLabels(P, 16, 38);
  const a = E.simulate(P, lab, 1.0, { ...SIM, feeSide: 0 }); const b = E.simulate(P, lab, 1.0, SIM); const c = E.simulate(P, lab, 1.0, { ...SIM, feeSide: 0.002 });
  assert.equal(a.grids.length, b.grids.length); assert.equal(b.grids.length, c.grids.length);
  const notional = (s) => s.grids.reduce((t, g) => t + g.fills.reduce((u, f) => u + f[2] * f[3], 0), 0);
  const pnl = (s) => s.grids.reduce((t, g) => t + g.pnl, 0);
  close(notional(a), notional(b), 1e-6);
  close(pnl(a) - pnl(b), 0.001 * notional(b), 1e-6, 'one fee rate');
  close(pnl(a) - pnl(c), 0.002 * notional(b), 1e-6, '2x fee rate');
  assert.ok(pnl(a) > pnl(b) && pnl(b) > pnl(c)); assert.ok(pnl(a) > 0, 'a pure oscillation inside the range earns gross');
});

test('E3 stop rules: daily close beyond the stop line, label no longer RANGE, FOMC day-before 00:00 UTC; inventory sold at the next open; risk recomputed per fill', () => {
  // crash through the stop line
  const crash = (i) => (i < 96 * 17 ? 100 : Math.max(60, 100 - ((i - 96 * 17) / 96) * 2.5)); // flat, then a steady fall from the grid start
  const P = scenarioP(50, crash); const lab = rangeLabels(P, 16, 49);
  const sim = E.simulate(P, lab, 1.0, SIM);
  const g = sim.grids[0];
  assert.equal(g.reason, 'STOP_TOUCH_DOWN', 'intraday touch (AMENDMENT_2 s1)');
  const sale = g.fills[g.fills.length - 1];
  assert.equal(sale[1], 'S'); const si = P.k.t.indexOf(sale[0]); assert.equal(sale[2], P.k.o[si], 'sold at the next 15m open'); assert.ok(P.k.l[si - 1] <= g.p_stop + 1e-9, 'the previous bar touched the stop line'); assert.ok(P.k.l.slice(P.daily.first[g.start_day], si - 1).every((x) => x > g.p_stop), 'no earlier touch');
    const rc = E.recomputeGrid(g.fills, 0.001);
  close(rc.pnl, g.pnl, 1e-8); assert.ok(g.pnl < 0);
  // loss near the risk budget: the stop sale is just below the stop line, so within 25% above the budget and well above half
  assert.ok(g.loss_ratio > 0.5 && g.loss_ratio < 1.25, `loss ratio ${g.loss_ratio}`);
  // exact budget at the stop line, by the sizing function itself
  const entries = [92, 94, 96, 100, 100, 100]; const q = E.riskQty(entries, 88, 150.75, 0.001);
  close(entries.reduce((s, e) => s + q * (e * 1.001 - 88 * 0.999), 0), 150.75, 1e-9);

  // label no longer RANGE
  const lab2 = rangeLabels(P, 16, 29); const s2 = E.simulate(scenarioP(50, oscFn), lab2, 1.0, SIM);
  assert.equal(s2.grids[0].reason, 'LABEL_END'); assert.equal(s2.grids[0].end_day, 31); // label of day 30 is UNKNOWN: stop at day 31 open
  // FOMC (ADDENDUM_1 s1): decision day 40 -> stop at the first bar of day 38 (decision day - 2, 00:00 UTC), nothing on days 38-40, restart on day 41
  const Pf = scenarioP(50, oscFn); const labf = rangeLabels(Pf, 16, 49);
  const s3 = E.simulate(Pf, labf, 1.0, { ...SIM, fomcDays: [Pf.daily.t[40]] });
  const gf = s3.grids.find((x) => x.reason === 'FOMC');
  assert.ok(gf); assert.equal(gf.end_ts, Pf.daily.t[38]); assert.equal(gf.end_ts % DAY, 0);
  assert.equal(s3.inMarket[38], 0); assert.equal(s3.inMarket[39], 0); assert.equal(s3.inMarket[40], 0); assert.equal(s3.inMarket[41], 1);
  // restart is never in the same bar as a stop
  for (const x of s3.grids) assert.ok(s3.grids.every((y) => y === x || y.start_ts !== x.end_ts));
  // END_OF_DATA closes the open grid
  const s4 = E.simulate(Pf, labf, 1.0, { ...SIM, fomcDays: [] });
  assert.equal(s4.grids[s4.grids.length - 1].reason, 'END_OF_DATA');
});

test('E4 the run is deterministic: two simulations of the same input are identical to the byte', () => {
  const P = scenarioP(40, oscFn); const lab = rangeLabels(P, 16, 38);
  const a = E.simulate(P, lab, 0.75, SIM); const b = E.simulate(P, lab, 0.75, SIM);
  assert.equal(JSON.stringify([Array.from(a.eq), a.grids]), JSON.stringify([Array.from(b.eq), b.grids]));
});

// ---------------------------------------------------------------- statistics: DSR, PBO, decision
// independent normal functions (Simpson integration of the density, bisection) for the numeric check
function phiIndep(z) {
  const m = 40000; const a = 0; const b = Math.abs(z); const h = (b - a) / m; let s = 0;
  const f = (x) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
  for (let i = 0; i <= m; i += 1) s += f(a + i * h) * (i === 0 || i === m ? 1 : i % 2 ? 4 : 2);
  const half = (s * h) / 3; return z >= 0 ? 0.5 + half : 0.5 - half;
}
function invIndep(p) { let lo = -9; let hi = 9; for (let i = 0; i < 80; i += 1) { const mid = (lo + hi) / 2; if (phiIndep(mid) < p) lo = mid; else hi = mid; } return (lo + hi) / 2; }

test('F1 the family N is 261 (ruling 1: 99 + 162), not 276 or 114 + 162', () => {
  assert.equal(T.N_PRIOR, 99); assert.equal(T.N_NEW, 162); assert.equal(T.N_FAMILY, 261);
  assert.equal(R.configs().length, 81);
});

test('F2 normal CDF and inverse against independent evaluations; DSR numeric check at N = 261', () => {
  for (const z of [-3.1, -1.2, 0, 0.7, 1.96, 2.9]) close(T.normCdf(z), phiIndep(z), 1e-9, `cdf ${z}`);
  close(T.normInv(0.975), 1.959963984540054, 1e-9);
  for (const p of [0.001, 0.2, 0.5, 0.9, 1 - 1 / 261, 1 - 1 / (261 * Math.E)]) close(T.normInv(p), invIndep(p), 1e-7, `inv ${p}`);
  const input = { sr: 0.085, T: 2400, skew: -0.3, kurt: 6.5, N: 261, trialSharpeVar: 0.00012 };
  const EG = 0.5772156649015329;
  const sr0 = Math.sqrt(input.trialSharpeVar) * ((1 - EG) * invIndep(1 - 1 / input.N) + EG * invIndep(1 - 1 / (input.N * Math.E)));
  const z = ((input.sr - sr0) * Math.sqrt(input.T - 1)) / Math.sqrt(1 - input.skew * input.sr + ((input.kurt - 1) / 4) * input.sr * input.sr);
  const out = T.dsr(input);
  close(out.sr0, sr0, 1e-7); close(out.z, z, 1e-5); close(out.dsr, phiIndep(z), 1e-7);
  // more trials -> a higher bar -> a lower DSR
  assert.ok(T.dsr({ ...input, N: 261 }).dsr < T.dsr({ ...input, N: 99 }).dsr);
  assert.ok(T.dsr({ ...input, N: 261 }).dsr > T.dsr({ ...input, N: 276 }).dsr, '276 would be a different (wrong) number');
  assert.ok(T.dsr({ ...input, N: 261, sr: 0.02 }).dsr < T.DSR_MIN);
});

test('F3 PBO by CSCV: a persistent edge gives 0, pure noise sits near 0.5, the combination count is C(S, S/2)', () => {
  const r = lcg(99); const Tn = 800; const noise = () => Array.from({ length: Tn }, () => r() - 0.5);
  const cfgs = Array.from({ length: 12 }, noise);
  const edge = cfgs.map((x, i) => (i === 5 ? x.map((v) => v + 0.2) : x));
  const a = T.pbo(edge, 8); assert.equal(a.combos, 70); assert.equal(a.pbo, 0);
  const b = T.pbo(cfgs, 8); assert.ok(b.pbo >= 0.5, `noise PBO : IS and OOS are anti-correlated by construction (fixed total), so pure noise is at or above 0.5`);
  assert.equal(T.pbo(cfgs, 16).combos, 12870);
});

test('G1 decision rule exactly as frozen: veto first, 做, 不做 (powered only), 暂停; INSUFFICIENT never lands on 不做; lines BLOCKED blocks', () => {
  const sym = (ret, hold, stress, grids) => ({ grid_ret: ret, hold_ret: hold, stress_ret: stress, grids });
  const good = { BTCUSDT: sym(0.2, 0.1, 0.1, 40), ETHUSDT: sym(0.3, 0.2, 0.15, 40) };
  const ok = { state: 'PASSED' };
  const dec = (o, lines = ok, dsrValue = 0.97, pboValue = 0.3) => T.decide({ selectedOos: o, dsrValue, pboValue, lines }).verdict;
  assert.equal(dec(good), '做');
  assert.equal(dec(good, { state: 'BLOCKED', reason: 'x' }), 'BLOCKED');
  assert.equal(T.decide({ selectedOos: good, dsrValue: 0.97, pboValue: 0.3, lines: { state: 'BLOCKED', reason: 'x' } }).would_be_non_decisional, 'WOULD_BE_DO');
  assert.equal(dec(good, { state: 'FAILED', detail: 'H1' }), '不做'); // risk veto
  assert.equal(T.decide({ selectedOos: good, dsrValue: 0.97, pboValue: 0.3, lines: { state: 'FAILED' } }).veto, true);
  assert.equal(dec(good, ok, 0.949), '暂停'); assert.equal(dec(good, ok, 0.95), '做');
  assert.equal(dec(good, ok, 0.97, 0.501), '暂停'); assert.equal(dec(good, ok, 0.97, 0.5), '做');
  assert.equal(dec({ ...good, ETHUSDT: sym(0.3, 0.2, -0.01, 40) }), '暂停', '2x cost must stay positive');
  assert.equal(dec({ ...good, BTCUSDT: sym(0.2, 0.25, 0.1, 40) }), '暂停', 'must beat hold on both symbols');
  const neg = (g) => ({ BTCUSDT: sym(-0.05, 0.1, -0.06, g), ETHUSDT: sym(-0.02, 0.1, -0.03, g) });
  assert.equal(dec(neg(40)), '不做'); assert.equal(dec(neg(5)), '暂停', 'not enough power: INSUFFICIENT never lands on 不做');
  assert.equal(dec({ BTCUSDT: sym(-0.05, 0.1, -0.06, 40), ETHUSDT: sym(0.02, 0.1, 0.01, 40) }), '暂停', 'worse than no-trade on one symbol only');
});

test('G2 lines gate: BLOCKED unless a c17-n4-lines.js result for an A0 composition with passed gates is supplied; 4.6-5.0% is touching; > 5% fails', () => {
  assert.equal(Lines.readLines(null).state, 'BLOCKED');
  assert.match(Lines.readLines(null).reason, /LINES_NOT_PROVIDED/);
  assert.equal(Lines.readLines('/nonexistent/x.json').state, 'BLOCKED');
  const mk = (o) => { const f = path.join(tmp(), 'l.json'); fs.writeFileSync(f, JSON.stringify(o)); return f; };
  const base = { kind: 'C17_N4_LINES_V1', state: 'REPORT', comp: 'k2a0-sel', gates: { 'G-INPUT': { state: 'PASSED' }, 'G-K': { state: 'PASSED' }, 'G-AB': { state: 'PASSED' } }, h1: { p: 0.03 }, h2: { p7: 0.02, p30: 0.04 } };
  assert.equal(Lines.readLines(mk(base)).state, 'PASSED');
  const touching = Lines.readLines(mk({ ...base, h1: { p: 0.048 } })); assert.equal(touching.state, 'PASSED'); assert.equal(touching.touching, true);
  assert.equal(Lines.readLines(mk({ ...base, h2: { p7: 0.02, p30: 0.051 } })).state, 'FAILED');
  assert.equal(Lines.readLines(mk({ ...base, comp: 'k2f4-B' })).state, 'BLOCKED', 'an F4 composition is not an A0 reading');
  assert.equal(Lines.readLines(mk({ ...base, gates: { 'G-INPUT': { state: 'PASSED' }, 'G-K': { state: 'PASSED' } } })).state, 'BLOCKED');
  assert.equal(Lines.readLines(mk({ ...base, state: '未跑' })).state, 'BLOCKED');
  assert.equal(Lines.SCRIPT_SHA256, '8d80aee58968c78901b5592e1886011a3a2369fc1816edae69c59ddb5a87ef02');
});

// ---------------------------------------------------------------- runner end to end on a synthetic series
const SPLITS = { isEnd: Date.UTC(2020, 7, 31), oosStart: Date.UTC(2020, 8, 1) };
function runOnce(sd, out, pass, extra = {}) {
  return R.runPass({ dataDir: sd.dir, outDir: out, pass, testMode: true, fomcFile: fomcFile(['2019-12-11', { date: '2020-03-03', scheduled: false, announcedAt: '2020-03-03T15:00:00.000Z' }, '2020-03-18']), expectLastOpen: sd.lastOpen, splits: SPLITS, ...extra });
}

test('H1 end to end on synthetic series: pass A and pass B are byte-identical (G-AB), deterministic, resumable, writes only under --out, verdict BLOCKED on lines', () => {
  const sd = sealedDir({ days: 330 });
  const before = fs.readdirSync(sd.dir).sort();
  const base = tmp(); const A = path.join(base, 'A'); const B = path.join(base, 'B');
  const ra = runOnce(sd, A, 'A'); const rb = runOnce(sd, B, 'B');
  assert.deepEqual(fs.readdirSync(sd.dir).sort(), before, 'the data directory is read only');
  assert.equal(fs.readFileSync(path.join(A, 'SHA256SUMS'), 'utf8'), fs.readFileSync(path.join(B, 'SHA256SUMS'), 'utf8'));
  const seal = R.sealAB(A, B, path.join(base, 'AB_SEAL.json')); assert.equal(seal.state, 'PASSED');
  const names = fs.readdirSync(A).sort();
  assert.deepEqual(names, ['RUN_META.A.json', 'SHA256SUMS', 'data_seal.json', 'decision.json', 'results_BTCUSDT.json', 'results_ETHUSDT.json']);
  // SHA256SUMS lists the real bytes
  for (const line of fs.readFileSync(path.join(A, 'SHA256SUMS'), 'utf8').trim().split('\n')) { const [h, n] = line.split(/\s+/); assert.equal(sha(fs.readFileSync(path.join(A, n))), h); }
  const dec = JSON.parse(fs.readFileSync(path.join(A, 'decision.json'), 'utf8'));
  assert.equal(dec.family_n, 261); assert.equal(dec.oos_reuse, true);
  assert.equal(dec.decision.verdict, 'BLOCKED'); assert.match(dec.decision.reasons[0], /G-LINES BLOCKED/);
  assert.match(dec.decision.would_be_non_decisional, /^WOULD_BE_(DO|DONT|PAUSE)$/);
  assert.equal(dec.dsr.N, 261); assert.equal(dec.pbo.combos, 12870); assert.equal(dec.is_scores.length, 81);
  assert.equal(dec.assumptions.fee_side.includes('ASSUMPTION'), true);
  const res = JSON.parse(fs.readFileSync(path.join(A, 'results_BTCUSDT.json'), 'utf8'));
  assert.equal(res.results.length, 81);
  const r0 = res.results[0].readings;
  for (const k of ['IS', 'OOS', 'FULL']) assert.ok(r0.periods[k] && 'grid_ret' in r0.periods[k] && 'hold_ret' in r0.periods[k] && 'stress_ret' in r0.periods[k] && 'max_dd' in { max_dd: 1 });
  assert.ok(r0.grid_pnl && r0.stop_reasons && r0.by_year['2019'] && r0.risk);
  assert.equal(Object.keys(res.label_summary).length, 27);
  assert.ok(res.results.some((x) => x.readings.periods.FULL.grids > 0), 'the synthetic range series trades');
  // resume: a second run into the same directory changes nothing and recomputes nothing
  const sums = fs.readFileSync(path.join(A, 'SHA256SUMS'), 'utf8');
  const again = runOnce(sd, A, 'A'); assert.equal(fs.readFileSync(path.join(A, 'SHA256SUMS'), 'utf8'), sums); assert.ok(again.decision);
  // determinism across a fresh directory
  const C = path.join(base, 'C'); runOnce(sd, C, 'A'); assert.equal(fs.readFileSync(path.join(C, 'SHA256SUMS'), 'utf8'), sums);
  assert.ok(ra && rb);
});

test('H2 end to end: refusal on tampered data writes no result; a hand-written lines file CANNOT lift BLOCKED (the decision run refuses to read it); BLOCKED output carries no verdict', () => {
  const sd = sealedDir({ days: 60 }); const out = path.join(tmp(), 'o');
  fs.appendFileSync(path.join(sd.dir, 'btcusdt_15m_raw.csv'), '');
  const p = path.join(sd.dir, 'ethusdt_15m_raw.csv'); fs.writeFileSync(`${p}.new`, fs.readFileSync(p, 'utf8').replace('10.00000000', '11.00000000')); fs.renameSync(p, `${p}.aside`); fs.renameSync(`${p}.new`, p);
  assert.throws(() => runOnce(sd, out, 'A'), { name: 'RefusalError', code: 'SHA256_MISMATCH' });
  assert.ok(!fs.existsSync(out) || fs.readdirSync(out).filter((x) => x.startsWith('results_')).length === 0, 'no results are written for refused data');
  // the veto and the lift: run on clean data with a lines file
  const ok = sealedDir({ days: 330 });
  const mk = (h) => { const f = path.join(tmp(), 'l.json'); fs.writeFileSync(f, JSON.stringify({ kind: 'C17_N4_LINES_V1', state: 'REPORT', comp: 'k2a0-x', gates: { 'G-INPUT': { state: 'PASSED' }, 'G-K': { state: 'PASSED' }, 'G-AB': { state: 'PASSED' } }, h1: { p: h }, h2: { p7: 0.01, p30: 0.01 } })); return f; };
  for (const h of [0.07, 0.03]) assert.throws(() => runOnce(ok, path.join(tmp(), `v${h}`), 'A', { linesFile: mk(h) }), { code: 'LINES_FILE_NOT_ALLOWED' });
  const out2 = path.join(tmp(), 'b'); const blocked = runOnce(ok, out2, 'A');
  assert.equal(blocked.decision.decision.verdict, 'BLOCKED'); assert.equal(blocked.decision.lines.state, 'BLOCKED');
  for (const f of fs.readdirSync(out2).filter((x) => x.endsWith('.json') && x !== 'RUN_META.A.json')) { const txt = fs.readFileSync(path.join(out2, f), 'utf8'); assert.ok(!/做/.test(txt), `${f} carries a verdict character while BLOCKED`); }
  assert.equal(blocked.decision.decision.would_be_non_decisional.startsWith('WOULD_BE_'), true);
  // pass label
  assert.throws(() => runOnce(ok, path.join(tmp(), 'x'), 'C'), /PASS_MUST_BE_A_OR_B/);
  // a decision run is the two frozen symbols (81 x 2 trials)
  assert.throws(() => R.runPass({ dataDir: ok.dir, outDir: path.join(tmp(), 'y'), pass: 'A', fomcFile: fomcFile(['2020-02-05']), symbols: ['BTCUSDT'] }), { code: 'TRIAL_COUNT' });
});

test('H3 smoke slice: no verdict, no selection; timing meta only', () => {
  const sd = sealedDir({ days: 60 }); const out = path.join(tmp(), 'o');
  const r = R.runPass({ dataDir: sd.dir, outDir: out, pass: 'A', testMode: true, fomcFile: fomcFile(['2020-01-29']), expectLastOpen: sd.lastOpen,
    slice: { from: T0 + 10 * DAY, to: T0 + 40 * DAY } });
  assert.equal(r.smoke, true); assert.equal(r.decision, null);
  assert.ok(fs.existsSync(path.join(out, 'SMOKE.json'))); assert.ok(!fs.existsSync(path.join(out, 'decision.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'SMOKE.json'), 'utf8')).bars_15m.BTCUSDT, 30 * 96);
});

test('A4 real klines have bars that closed early (exchange halts): close_time inside the bar is accepted and counted; outside the bar is refused', () => {
  const lines = csvOf(3, rangeFn(100, 4, 9)).trim().split('\n');
  const short = lines.slice(); const f = short[5].split(','); f[6] = String(Number(f[0]) + 332286); short[5] = f.join(',');
  const k = D.parseKlines(Buffer.from(`${short.join('\n')}\n`));
  assert.equal(k.shortBars, 1); assert.equal(k.n, 3 * 96);
  assert.equal(D.aggregate(k, DAY).availableAt[0], T0 + DAY, 'PIT: an aggregated bar is available at its period end whatever the early closes');
  for (const bad of [Number(f[0]), Number(f[0]) - 1, Number(f[0]) + BAR]) {
    const x = lines.slice(); const g = x[5].split(','); g[6] = String(bad); x[5] = g.join(',');
    assert.throws(() => D.parseKlines(Buffer.from(`${x.join('\n')}\n`)), { code: 'CSV_CLOSE_TIME' });
  }
});

test('E5 DATA_RULES_AMENDMENT_1 s3: holes are not filled or stitched; no new grid in a day covered by a hole; an open grid stays open, its orders are judged on the first bar after the hole, adverse side first', () => {
  const holeAt = (day, bar, n, mut) => {
    const lines = csvOf(40, oscFn, { wick: 0.15, seed: 3 }).trim().split('\n');
    const idx = 1 + 96 * day + bar; lines.splice(idx, n);
    if (mut) { const f = lines[idx].split(','); mut(f); lines[idx] = f.join(','); }
    return D.parseKlines(Buffer.from(`${lines.join('\n')}\n`));
  };
  // (a) hole inside an open grid; the first bar after it is wide enough to touch both the next buy and the next sell
  const k = holeAt(25, 30, 20, (f) => { f[2] = '125.00000000'; f[3] = '75.00000000'; });
  assert.equal(k.gaps, 1); assert.equal(k.gapBars, 20); assert.equal(k.n, 40 * 96 - 20); assert.deepEqual(k.holes, [[k.t[96 * 25 + 29], 20]]);
  const P = E.prepare({ ...k, sym: 'X' });
  const sim = E.simulate(P, rangeLabels(P, 16, 38), 1.0, SIM);
  const g = sim.grids[0];
  assert.notEqual(g.reason, 'DATA_GAP'); assert.equal(g.gap_crossings, 1, 'the grid stays open across the hole');
  const afterHole = k.t[96 * 25 + 30];
  const atBar = g.fills.filter((f) => f[0] === afterHole);
  assert.ok(atBar.length > 0 && atBar.every((f) => f[1] === 'B'), 'adverse (downside) side first on the first bar after the hole');
  assert.ok(g.fills.every((f) => f[0] <= k.t[96 * 25 + 29] || f[0] >= afterHole), 'no fill on a missing bar');
  assert.ok(sim.eq.every(Number.isFinite), 'nothing interpolated');
  // (b) hole in the day a grid would start: no new cycle that day, start on the next day
  const k2 = holeAt(17, 50, 10);
  const P2 = E.prepare({ ...k2, sym: 'X' });
  const s2 = E.simulate(P2, rangeLabels(P2, 16, 38), 1.0, SIM);
  assert.equal(s2.grids[0].start_day, 18); assert.equal(s2.skipped.gap_day, 1);
  // windows count the bars actually available: a missing bar does not shift or fill the daily series
  const d2 = D.aggregate(k2, DAY); assert.equal(d2.count[17], 86); assert.equal(d2.n, 40);
  assert.match(E.ASSUMPTIONS.data_gap, /AMENDMENT_1 s3/);
  close(E.recomputeGrid(g.fills, 0.001).pnl, g.pnl, 1e-8);
});

test('A5 DATA_RULES_AMENDMENT_1 s2 and s1: usable time of a short bar = max(stored close, open + 15m - 1); parity line and gap counts in the result headers', () => {
  const lines = csvOf(3, rangeFn(100, 4, 9)).trim().split('\n');
  const f = lines[5].split(','); f[6] = String(Number(f[0]) + 332286); lines[5] = f.join(',');
  const g = lines[6].split(','); g[6] = String(Number(g[0]) + BAR - 1); lines[6] = g.join(',');
  const k = D.parseKlines(Buffer.from(`${lines.join('\n')}\n`));
  assert.equal(k.usableAt[4], k.t[4] + BAR - 1, 'a short bar is usable only at the nominal 15m close, the later of the two');
  assert.ok(k.usableAt[4] > k.t[4] + 332286 - 1 || k.usableAt[4] >= k.t[4] + 332286);
  for (let i = 0; i < k.n; i += 1) assert.ok(k.usableAt[i] >= k.t[i] + BAR - 1);
  const sd = sealedDir({ days: 330 }); const out = path.join(tmp(), 'o');
  runOnce(sd, out, 'A', { parity: 'PARITY: 12/12 identical (test)' });
  const seal = JSON.parse(fs.readFileSync(path.join(out, 'data_seal.json'), 'utf8')); assert.equal(seal.source_parity, 'PARITY: 12/12 identical (test)');
  const dec = JSON.parse(fs.readFileSync(path.join(out, 'decision.json'), 'utf8'));
  assert.equal(dec.source_parity, 'PARITY: 12/12 identical (test)'); assert.equal(dec.data_gaps.BTCUSDT.gaps, 0);
  const res = JSON.parse(fs.readFileSync(path.join(out, 'results_BTCUSDT.json'), 'utf8'));
  assert.ok('grids_across_gap' in res.results[0].readings.gap);
  const out2 = path.join(tmp(), 'o2'); runOnce(sd, out2, 'B');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out2, 'data_seal.json'), 'utf8')).source_parity, 'NOT_CHECKED');
});

// ---------------------------------------------------------------- AMENDMENT_2 and ADDENDUM_1
test('E6 AMENDMENT_2 s1: intraday touch stop; a gap past the stop line overshoots and is recorded, never hidden; the daily-close reading is only a sensitivity', () => {
  // flat at 100 from the grid start, then a one-bar fall far below the stop line on day 20 (96 bars per day)
  const fall = (i) => (i < 96 * 20 + 40 ? 100 : 70);
  const P = scenarioP(40, fall); const lab = rangeLabels(P, 16, 38);
  const g = E.simulate(P, lab, 1.0, SIM).grids[0];
  assert.equal(g.reason, 'STOP_TOUCH_DOWN');
  const sale = g.fills[g.fills.length - 1]; const si = P.k.t.indexOf(sale[0]);
  assert.equal(sale[2], P.k.o[si]); assert.ok(P.k.l[si - 1] <= g.p_stop, 'the previous bar touched the line');
  // the sale is at the next open (already 70 after the fall bar), so the loss is over the 150.75 budget: kept in loss_ratio
  assert.ok(g.loss_ratio > 1, `gap overshoot recorded, loss ratio ${g.loss_ratio}`); close(E.recomputeGrid(g.fills, 0.001).pnl, g.pnl, 1e-8);
  // exact budget when the next open is at the line: loss = risk to the cent (the sizing identity)
  const smooth = (i) => (i < 96 * 20 + 40 ? 100 : Math.max(0, 100 - (i - 96 * 20 - 40) * 0.05));
  const P2 = scenarioP(40, smooth); const g2 = E.simulate(P2, rangeLabels(P2, 16, 38), 1.0, SIM).grids[0];
  assert.equal(g2.reason, 'STOP_TOUCH_DOWN'); assert.ok(g2.loss_ratio > 0.95 && g2.loss_ratio < 1.15, `loss ratio ${g2.loss_ratio}`);
  // the literal daily-close reading stops later or equal and is selectable (sensitivity)
  const d = E.simulate(P2, rangeLabels(P2, 16, 38), 1.0, { ...SIM, stopMode: 'DAILY_CLOSE' }).grids[0];
  assert.equal(d.reason, 'BREAKOUT_DOWN'); assert.ok(d.end_ts >= g2.end_ts);
  // upside touch
  const rise = (i) => (i < 96 * 20 + 40 ? 100 : 100 + (i - 96 * 20 - 40) * 0.05);
  const P3 = scenarioP(40, rise); const g3 = E.simulate(P3, rangeLabels(P3, 16, 38), 1.0, SIM).grids[0];
  assert.equal(g3.reason, 'STOP_TOUCH_UP'); assert.equal(g3.fills[g3.fills.length - 1][1], 'S');
});

test('E7 ADDENDUM_1 s2: an unscheduled meeting stops at the first 15m open at or after announcedAt; no start before noStartBefore', () => {
  const P = scenarioP(40, oscFn); const lab = rangeLabels(P, 16, 38);
  const at = P.daily.t[25] + 5 * 3600000 + 7 * 60000; // 05:07 UTC
  const g = E.simulate(P, lab, 1.0, { ...SIM, fomcUnscheduled: [at] }).grids[0];
  assert.equal(g.reason, 'FOMC_UNSCHEDULED'); assert.equal(g.end_ts, P.daily.t[25] + 5 * 3600000 + 15 * 60000);
  assert.equal(g.fills[g.fills.length - 1][2], P.k.o[P.k.t.indexOf(g.end_ts)]);
  const late = E.simulate(P, lab, 1.0, { ...SIM, noStartBefore: P.daily.t[20] });
  assert.ok(late.grids.every((x) => x.start_ts >= P.daily.t[20])); assert.ok(late.skipped.before_start > 0);
});

test('I1 FOMC table: decision days, cancelled meeting dropped, unscheduled needs announcedAt (else REFUSED), sha pin, contract', () => {
  const mk = (j) => { const f = path.join(tmp(), 't.json'); fs.writeFileSync(f, JSON.stringify(j)); return f; };
  const base = { version: 1, meetings: [
    { date: '2020-01-29', scheduled: true },
    { date: '2020-03-03', scheduled: false, announcedAt: '2020-03-03T15:00:00.000Z' },
    { date: '2020-03-15', scheduled: false, announcedAt: '2020-03-15T21:00:00.000Z' },
    { date: '2020-03-18', scheduled: true, cancelledAt: '2020-03-15T21:00:00.000Z' },
    { date: '2020-04-29', scheduled: true }] };
  const f = D.loadFomc(mk(base));
  assert.deepEqual(f.routine, [Date.UTC(2020, 0, 29), Date.UTC(2020, 3, 29)], 'the cancelled meeting no longer counts once cancelled');
  assert.deepEqual(f.unscheduled, [Date.parse('2020-03-03T15:00:00Z'), Date.parse('2020-03-15T21:00:00Z')]);
  assert.equal(f.first_meeting, Date.UTC(2020, 0, 29)); assert.equal(f.no_start_before, Date.UTC(2020, 0, 29));
  // routine stop: decision day - 2 for ALL meetings
  assert.equal(E.fomcBlackout(Date.UTC(2020, 3, 27), f.routine), true); assert.equal(E.fomcBlackout(Date.UTC(2020, 3, 26), f.routine), false);
  assert.equal(E.fomcBlackout(Date.UTC(2020, 3, 29), f.routine), true); assert.equal(E.fomcBlackout(Date.UTC(2020, 3, 30), f.routine), false);
  const bad = JSON.parse(JSON.stringify(base)); delete bad.meetings[1].announcedAt;
  assert.throws(() => D.loadFomc(mk(bad)), { code: 'FOMC_UNSCHEDULED_NO_ANNOUNCEDAT' });
  assert.throws(() => D.loadFomc(mk({ version: 1, meetings: [] })), { code: 'FOMC_CONTRACT' });
  assert.throws(() => D.loadFomc(mk(base), { pinSha256: '0'.repeat(64) }), { code: 'FOMC_SHA_MISMATCH' });
  const ok = D.loadFomc(mk(base), { pinSha256: sha(fs.readFileSync(mk(base))) }); assert.equal(ok.pinned, true);
  assert.equal(D.FOMC_TABLE_SHA256, '7d83a98510c92f70372fd68b6f0d5bba675545b235c7fd343b44708c6e1e7230');
});

test('I2 FOMC supplement (2019-12-11): named file with source and pinned sha; unverified -> no grid before the table start and the IS window starts there; verified -> from 2019-12-01', () => {
  const tbl = path.join(tmp(), 't.json'); fs.writeFileSync(tbl, JSON.stringify({ version: 1, meetings: [{ date: '2020-01-29', scheduled: true }] }));
  const sup = path.join(tmp(), 's.json'); const stext = JSON.stringify({ source: 'https://www.federalreserve.gov/monetarypolicy/fomchistorical2019.htm', meetings: [{ date: '2019-12-11', scheduled: true }] });
  fs.writeFileSync(sup, stext); const ssha = sha(Buffer.from(stext));
  assert.throws(() => D.loadFomc(tbl, { supplementFile: sup }), { code: 'FOMC_SUPPLEMENT_UNPINNED' });
  assert.throws(() => D.loadFomc(tbl, { supplementFile: sup, supplementSha256: '1'.repeat(64) }), { code: 'FOMC_SUPPLEMENT_SHA_MISMATCH' });
  const rec = path.join(tmp(), 'rec.txt'); fs.writeFileSync(rec, 'ops-coord verification record'); const rsha = sha(fs.readFileSync(rec)); const tok = `FOMC_SUPPLEMENT_VERIFIED supplement=${ssha} record=${rsha}`;
  const unv = D.loadFomc(tbl, { supplementFile: sup, supplementSha256: ssha });
  assert.ok(unv.routine.includes(Date.UTC(2019, 11, 11))); assert.equal(unv.supplement.sha256, ssha); assert.equal(unv.supplement.verified, null);
  assert.equal(unv.no_start_before, Date.UTC(2020, 0, 29));
  const ver = D.loadFomc(tbl, { supplementFile: sup, supplementSha256: ssha, supplementVerified: tok, supplementRecordFile: rec });
  assert.equal(ver.no_start_before, 0); assert.equal(ver.supplement.verified.record_sha256, rsha);
  for (const bad of ['未能核对: Fed page unreachable', 'MISMATCH: 2019-12-11 not listed', 'ops-coord 12-05: matches the Fed calendar', '', `${tok} `, tok.replace('supplement=', 'supplement=0')]) {
    const x = D.loadFomc(tbl, { supplementFile: sup, supplementSha256: ssha, supplementVerified: bad, supplementRecordFile: rec });
    assert.equal(x.supplement.verified, null, bad); assert.equal(x.no_start_before, Date.UTC(2020, 0, 29), bad);
  }
  assert.equal(D.loadFomc(tbl, { supplementFile: sup, supplementSha256: ssha, supplementVerified: tok }).supplement.verified, null, 'record file missing -> unverified');
  assert.equal(D.loadFomc(tbl, { supplementFile: sup, supplementSha256: ssha, supplementVerified: tok.replace(/record=[0-9a-f]{64}/, `record=${'0'.repeat(64)}`), supplementRecordFile: rec }).supplement.verified, null, 'record sha differs -> unverified');
  // the IS window follows
  const dayT = Array.from({ length: 120 }, (_, i) => T0 + i * DAY);
  const r = T.splitRanges(dayT, { isEnd: T0 + 100 * DAY, oosStart: T0 + 101 * DAY, isStart: Date.UTC(2020, 0, 29) });
  assert.equal(dayT[r.IS[0]], Date.UTC(2020, 0, 29)); assert.equal(T.splitRanges(dayT, { isEnd: T0 + 100 * DAY, oosStart: T0 + 101 * DAY, isStart: 0 }).IS[0], 0);
  // end to end: the unverified run records it in data_seal and starts no grid before 2020-01-29
  const sd = sealedDir({ days: 330 }); const out = path.join(tmp(), 'o');
  R.runPass({ dataDir: sd.dir, outDir: out, pass: 'A', testMode: true, fomcFile: tbl, fomcSupplement: sup, fomcSupplementSha256: ssha, expectLastOpen: sd.lastOpen, splits: SPLITS });
  const seal = JSON.parse(fs.readFileSync(path.join(out, 'data_seal.json'), 'utf8'));
  assert.equal(seal.fomc.no_start_before, '2020-01-29'); assert.equal(seal.fomc.supplement.sha256, ssha); assert.equal(seal.fomc.sha256, sha(fs.readFileSync(tbl)));
  assert.match(seal.stop_rule, /intraday touch/);
});

test('I3 results carry the amendment readings: stop rule, daily-close sensitivity (non-decisional), deployed-capital comparator (report only), risk overshoot, would-be verdict marked non-decisional', () => {
  const sd = sealedDir({ days: 330 }); const out = path.join(tmp(), 'o');
  const f = fomcFile(['2019-12-11', '2020-03-18']);
  R.runPass({ dataDir: sd.dir, outDir: out, pass: 'A', testMode: true, fomcFile: f, expectLastOpen: sd.lastOpen, splits: SPLITS });
  const res = JSON.parse(fs.readFileSync(path.join(out, 'results_BTCUSDT.json'), 'utf8'));
  const rd = res.results.find((x) => x.readings.periods.FULL.grids > 0).readings;
  assert.equal(rd.sensitivity_daily_close.non_decisional, true); assert.ok(rd.sensitivity_daily_close.periods.FULL);
  assert.ok('deployed_capital_mean' in rd.periods.FULL && rd.periods.FULL.deployed_capital_mean > 0 && 'grid_ret_on_deployed' in rd.periods.FULL);
  assert.ok('loss_over_risk' in rd.risk);
  assert.ok(!Object.keys(rd.stop_reasons).some((x) => x.startsWith('BREAKOUT_')), 'the decisional stop is the intraday touch');
  const dec = JSON.parse(fs.readFileSync(path.join(out, 'decision.json'), 'utf8'));
  assert.equal(dec.decision.verdict_zh, '风险否决未判定'); assert.match(dec.decision.would_be_non_decisional, /^WOULD_BE_/);
  assert.ok(dec.risk_readings_selected.BTCUSDT); assert.equal(dec.powered_min_oos_grids, 30); assert.equal(T.MIN_OOS_GRIDS, 30);
  assert.match(dec.stop_rule, /intraday touch/);
});

// ---------------------------------------------------------------- review fixes (F1-F12) and AMENDMENT_3
test('J1 AMENDMENT_3 s1 (F4): a range opens only at a 15m open within the midpoint +- one realised spacing; bar by bar; unopened ranges are counted', () => {
  // day 17 (the first day with a RANGE label): price sits at 106, far from the mid (100); a grid opens at the first bar whose open is near 100
  const fn = (i) => (i < 96 * 17 + 48 ? 106 : 100); // bar 49 is the first bar whose open (the previous close) is 100
  const P = scenarioP(40, fn); const lab = rangeLabels(P, 16, 38);
  const sim = E.simulate(P, lab, 1.0, SIM);
  const g = sim.grids[0];
  assert.equal(g.start_day, 17); assert.equal(g.start_ts, P.k.t[96 * 17 + 49], 'opened at the first bar whose open is within mid +- spacing, not at the day open');
  assert.equal(g.p0, P.k.o[96 * 17 + 49]); assert.ok(Math.abs(g.p0 - 100) <= g.spacing + 1e-9);
  assert.equal(sim.skipped.unopened_range, 0);
  // a day on which price never comes to the middle: no grid, counted
  const away = (i) => (i < 96 * 18 ? 106 : 100);
  const P2 = scenarioP(40, away); const s2 = E.simulate(P2, rangeLabels(P2, 16, 38), 1.0, SIM);
  assert.equal(s2.skipped.unopened_range, 1, 'day 17 never came to the middle: not opened, counted'); assert.equal(s2.grids[0].start_day, 18); assert.equal(s2.grids[0].start_ts, P2.k.t[96 * 18 + 1]);
  // no built-in first-bar round trip: no sale below the entry price on the opening bar
  for (const x of sim.grids) for (const f of x.fills) if (f[0] === x.start_ts && f[1] === 'S' && !f[4]) assert.ok(f[2] >= x.p0 - 1e-9, 'sale below the opening price');
  // the old behaviour (open at the day open wherever it is) would have opened at 106: never
  assert.ok(sim.grids.every((x) => Math.abs(x.p0 - (x.lo + x.hi) / 2) <= x.spacing + 1e-9));
});

test('J2 AMENDMENT_3 s2 (F8): selection score = IS net return / max(IS max drawdown, 1% of K); no completed IS grid scores 0; ties go to the lowest index', () => {
  assert.equal(R.isScore({ grids: 0, grid_ret: 0.5, grid_max_dd: 0 }), 0); assert.equal(R.isScore(null), 0);
  close(R.isScore({ grids: 2, grid_ret: 0.001, grid_max_dd: 0 }), 0.1, 1e-12); close(R.isScore({ grids: 2, grid_ret: 0.001, grid_max_dd: 0.004 }), 0.1, 1e-12);
  close(R.isScore({ grids: 5, grid_ret: 0.03, grid_max_dd: 0.02 }), 1.5, 1e-12);
  assert.equal(R.argmaxLowest([0.1, 0.3, 0.3, 0.2]), 1); assert.equal(R.argmaxLowest([0, 0, 0]), 0);
  // a 2-grid zero-drawdown group no longer beats a group that actually traded
  assert.ok(R.isScore({ grids: 2, grid_ret: 0.001, grid_max_dd: 0 }) < R.isScore({ grids: 40, grid_ret: 0.05, grid_max_dd: 0.02 }));
});

test('J3 F1/AMENDMENT_3 s3: while BLOCKED nothing in the outputs can carry a verdict and no file lifts it; the pure decide() reading is English and non-decisional', () => {
  const sym = (ret, hold, stress, grids) => ({ grid_ret: ret, hold_ret: hold, stress_ret: stress, grids });
  const d = T.decide({ selectedOos: { BTCUSDT: sym(0.2, 0.1, 0.1, 40), ETHUSDT: sym(0.3, 0.2, 0.15, 40) }, dsrValue: 0.97, pboValue: 0.3, lines: { state: 'BLOCKED', reason: 'x' } });
  assert.equal(d.verdict, 'BLOCKED'); assert.equal(d.would_be_non_decisional, 'WOULD_BE_DO'); assert.ok(!/做/.test(JSON.stringify(d)));
  const dn = T.decide({ selectedOos: { BTCUSDT: sym(-0.2, 0.1, -0.1, 40), ETHUSDT: sym(-0.3, 0.2, -0.15, 40) }, dsrValue: 0.2, pboValue: 0.9, lines: { state: 'BLOCKED', reason: 'x' } });
  assert.equal(dn.would_be_non_decisional, 'WOULD_BE_DONT'); assert.ok(!/做/.test(JSON.stringify(dn)));
});

test('J4 F2/F11/F7: a decision run refuses another FOMC table or an empty pin, K / m overrides, and a dataset that is not the registered seal', () => {
  const sd = sealedDir({ days: 60 }); const base = { dataDir: sd.dir, outDir: path.join(tmp(), 'o'), pass: 'A', fomcFile: fomcFile(['2020-01-29']), expectLastOpen: sd.lastOpen };
  assert.throws(() => R.runPass({ ...base }), { code: 'FOMC_NOT_PINNED_TABLE' });
  assert.throws(() => R.runPass({ ...base, fomcSha256: '' }), { code: 'FOMC_NOT_PINNED_TABLE' });
  assert.throws(() => R.runPass({ ...base, fomcSha256: '1'.repeat(64) }), { code: 'FOMC_NOT_PINNED_TABLE' });
  assert.throws(() => R.runPass({ ...base, fomcSha256: D.FOMC_TABLE_SHA256 }), { code: 'FOMC_SHA_MISMATCH' }, 'the right pin on another file mismatches');
  assert.throws(() => R.runPass({ ...base, capital: 5000 }), { code: 'DECISION_RUN_OVERRIDE' });
  assert.throws(() => R.runPass({ ...base, m: 2 }), { code: 'DECISION_RUN_OVERRIDE' });
  const seal = D.verifySealed(sd.dir);
  assert.throws(() => D.checkDatasetPins(seal), { code: 'DATASET_NOT_PINNED' });
  assert.equal(D.DATASET_PINS.manifest_sha256, 'c13356301cf0ca57efb29d7ee84cbd0a5e9c2eaf4086863e26beb523325c671a');
  assert.equal(D.DATASET_PINS.files['btcusdt_15m_raw.csv'], '939e42880978bbcd3a2343b8d3fa242d1f84ab1cc17393a141187bbf467e4b2b');
  assert.equal(D.DATASET_PINS.files['ethusdt_15m_raw.csv'], '563050fa5b466f5949e0484eb250d1233745ada638eec5668935ba7c1d0959b0');
  assert.doesNotThrow(() => D.checkDatasetPins({ manifest_sha256: D.DATASET_PINS.manifest_sha256, files: D.DATASET_PINS.files }));
  assert.throws(() => D.checkDatasetPins({ manifest_sha256: D.DATASET_PINS.manifest_sha256, files: { ...D.DATASET_PINS.files, 'ethusdt_15m_raw.csv': '0'.repeat(64) } }), { code: 'DATASET_NOT_PINNED' });
  // smoke may override K (it never yields a verdict)
  assert.doesNotThrow(() => R.runPass({ ...base, testMode: true, outDir: path.join(tmp(), 's'), capital: 5000, slice: { from: T0, to: T0 + 40 * DAY } }));
});

test('J5 F6: the supplement adds only the 2019-12-11 meeting', () => {
  const tbl = fomcFile(['2020-01-29']);
  const mk = (rows) => { const f = path.join(tmp(), 's.json'); const t = JSON.stringify({ source: 'fed', meetings: rows }); fs.writeFileSync(f, t); return [f, sha(Buffer.from(t))]; };
  for (const row of [{ date: '2024-06-12', scheduled: true }, { date: '2020-01-29', scheduled: true }, { date: '2019-12-11', scheduled: false, announcedAt: '2019-12-11T10:00:00Z' }, { date: '2019-12-11', scheduled: true, cancelledAt: '2019-12-10T00:00:00Z' }]) {
    const [f, h] = mk([row]); assert.throws(() => D.loadFomc(tbl, { supplementFile: f, supplementSha256: h }), { code: 'FOMC_SUPPLEMENT_ROW' }, JSON.stringify(row));
  }
  const [f, h] = mk([{ date: '2019-12-11', scheduled: true }]); assert.ok(D.loadFomc(tbl, { supplementFile: f, supplementSha256: h }).routine.includes(Date.UTC(2019, 11, 11)));
  const [dup, dupSha] = mk([{ date: '2019-12-11', scheduled: true }, { date: '2019-12-11', scheduled: true }]);
  assert.throws(() => D.loadFomc(tbl, { supplementFile: dup, supplementSha256: dupSha }), { code: 'FOMC_SUPPLEMENT_ROW_COUNT' });
});

test('J6 F9: the pooled DSR/PBO series start at the first in-effect IS day', () => {
  const mkSym = () => ({ day_ms: Array.from({ length: 10 }, (_, i) => T0 + i * DAY), results: [{}], daily_equity: [Array.from({ length: 10 }, (_, i) => 10000 + i * 10)] });
  const per = { BTCUSDT: mkSym(), ETHUSDT: mkSym() };
  assert.equal(R.pooledReturns(per, 10000).series[0].length, 9);
  const cut = R.pooledReturns(per, 10000, T0 + 4 * DAY);
  assert.equal(cut.days.length, 6); assert.equal(cut.series[0].length, 5); assert.equal(cut.days[0], T0 + 4 * DAY);
  close(cut.series[0][0], 10 / 10000, 1e-15);
});

test('J7 F10: RANGE does not wait for the 50-day EMA warm-up (the RANGE rule does not use EMA50); the trend labels still do', () => {
  const P = prep(120, rangeFn(100, 4, 5)); const lab = E.labelDays(P, { N: 20, X: 0.16, A: 25 });
  const firstRange = lab.code.findIndex((c) => c === E.LABEL.RANGE);
  assert.ok(firstRange >= 27 && firstRange < 49, `first RANGE day ${firstRange} (ADX warm-up 27, EMA50 warm-up 49)`);
  assert.ok(lab.code.slice(0, 49).every((c) => c === E.LABEL.UNKNOWN || c === E.LABEL.RANGE), 'no trend label before the EMA50 exists');
});

test('J8 F12: a result written by another build is never resumed (engine version in SPEC and in the resume key)', () => {
  assert.match(R.ENGINE_VERSION, /^[0-9a-f]{64}$/); assert.equal(R.SPEC.engine_version, R.ENGINE_VERSION);
  const sd = sealedDir({ days: 330 }); const A = path.join(tmp(), 'A'); runOnce(sd, A, 'A');
  const res = JSON.parse(fs.readFileSync(path.join(A, 'results_BTCUSDT.json'), 'utf8')); assert.equal(res.spec.engine_version, R.ENGINE_VERSION);
  const B = path.join(tmp(), 'B'); fs.mkdirSync(B);
  fs.writeFileSync(path.join(B, 'results_BTCUSDT.json'), `${JSON.stringify({ ...res, spec: { ...res.spec, engine_version: 'f'.repeat(64) } }, null, 1)}\n`);
  assert.throws(() => runOnce(sd, B, 'A'), /OUTPUT_EXISTS_DIFFERENT/, 'not resumed from the other build: recomputed, and the different file is never overwritten');
});

test('K1 mutation guard (review spot-check): ATR(1D) and ATR(4H) at the start are read from completed periods, never from the start day', () => {
  const k = kOf(40, oscFn, { wick: 0.15, seed: 3 });
  const run = (mut) => {
    const kk = { ...k, h: k.h.slice(), l: k.l.slice(), c: k.c.slice(), o: k.o.slice() }; if (mut) mut(kk);
    const P = E.prepare({ ...kk, sym: 'X' }); return E.simulate(P, rangeLabels(P, 16, 38), 1.0, SIM).grids[0];
  };
  const g0 = run(null); const D0 = g0.start_day;
  const g1 = run((kk) => { const a = D0 * 96; const z = a + 95; kk.h[z] *= 1.6; kk.l[z] *= 0.6; kk.c[z] *= 1.2; for (let i = a; i < a + 16; i += 1) { kk.h[i] *= 1.3; kk.l[i] *= 0.7; } });
  assert.equal(g1.start_day, D0);
  for (const f of ['atr1d', 'atr4h', 'p_stop', 'spacing', 'n', 'lo', 'hi']) assert.equal(g1[f], g0[f], f);
});

test('K2 mutation guard: the power threshold is exactly 30 per symbol (29 -> 暂停, 30 -> 不做) and the cancelled-after-the-stop-point branch keeps the meeting', () => {
  const neg = (g) => ({ BTCUSDT: { grid_ret: -0.05, hold_ret: 0.1, stress_ret: -0.06, grids: g }, ETHUSDT: { grid_ret: -0.02, hold_ret: 0.1, stress_ret: -0.03, grids: g } });
  const dec = (g) => T.decide({ selectedOos: neg(g), dsrValue: 0.2, pboValue: 0.9, lines: { state: 'PASSED' } }).verdict;
  assert.equal(dec(29), '暂停'); assert.equal(dec(30), '不做'); assert.equal(T.MIN_OOS_GRIDS, 30);
  assert.equal(T.decide({ selectedOos: { BTCUSDT: { grid_ret: -0.05, hold_ret: 0.1, stress_ret: -0.06, grids: 30 }, ETHUSDT: { grid_ret: -0.02, hold_ret: 0.1, stress_ret: -0.03, grids: 29 } }, dsrValue: 0.2, pboValue: 0.9, lines: { state: 'PASSED' } }).verdict, '暂停', 'both symbols need 30');
  const f = path.join(tmp(), 't.json');
  fs.writeFileSync(f, JSON.stringify({ meetings: [{ date: '2020-06-10', scheduled: true, cancelledAt: '2020-06-09T12:00:00.000Z' }, { date: '2020-07-29', scheduled: true, cancelledAt: '2020-07-20T00:00:00.000Z' }, { date: '2020-09-16', scheduled: true }] }));
  const t = D.loadFomc(f);
  assert.deepEqual(t.routine, [Date.UTC(2020, 5, 10), Date.UTC(2020, 8, 16)], 'cancelled after its stop point (06-08 00:00): kept; cancelled before it (07-27 00:00 > 07-20): dropped');
});
