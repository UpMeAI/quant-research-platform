'use strict';

/**
 * K2 A0 CRYPTO_RANGE_GRID_V1 (freeze page K2_A0_CRYPTO_RANGE_GRID_V1_FREEZE_1, sha256 6fa7e81c...): sealed-data reader.
 * Reads the Binance SPOT 15m klines (BTCUSDT, ETHUSDT) from a sealed dataset directory. Research only, read only, no network, no DB, no clock.
 *
 * REFUSAL (freeze rulings 2, section 1): the dataset is read only after SHA256SUMS and MANIFEST.json have been verified against the bytes
 * on disk. Any mismatch, missing file, malformed row, gap in the timeline order or incomplete date range throws a RefusalError.
 * PIT (freeze section 1): a bar is usable only after its close. Aggregated 4H / 1D bars carry availableAt = the end of their UTC period.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BAR_MS = 900000;
const H4_MS = 4 * 3600000;
const DAY_MS = 86400000;
const SYMBOLS = ['BTCUSDT', 'ETHUSDT'];
// 2019-12-01 00:00:00 UTC and 2026-11-30 23:45:00 UTC (the last 15m open of the sealed window)
const FROZEN_FIRST_OPEN = 1575158400000;
const FROZEN_LAST_OPEN = 1796082300000;
const HEADER = ['open_time', 'open', 'high', 'low', 'close', 'volume', 'close_time', 'quote_asset_volume', 'number_of_trades',
  'taker_buy_base_volume', 'taker_buy_quote_volume', 'ignore'];

class RefusalError extends Error {
  constructor(code, detail) {
    super(`K2A0_REFUSED:${code}${detail ? ` ${detail}` : ''}`);
    this.name = 'RefusalError';
    this.code = code;
    this.detail = detail || '';
  }
}

// F7 (AMENDMENT_3 s4): the registered seal of the dataset (MANIFEST.json and the two CSVs), DATA_RULES_AMENDMENT_1
const DATASET_PINS = { manifest_sha256: 'c13356301cf0ca57efb29d7ee84cbd0a5e9c2eaf4086863e26beb523325c671a',
  files: { 'btcusdt_15m_raw.csv': '939e42880978bbcd3a2343b8d3fa242d1f84ab1cc17393a141187bbf467e4b2b', 'ethusdt_15m_raw.csv': '563050fa5b466f5949e0484eb250d1233745ada638eec5668935ba7c1d0959b0' } };

const sha256Buf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const csvName = (sym) => `${sym.toLowerCase()}_15m_raw.csv`;

function parseSums(text) {
  const out = {};
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (!m) throw new RefusalError('SHA256SUMS_MALFORMED', line.slice(0, 80));
    if (Object.prototype.hasOwnProperty.call(out, m[2])) throw new RefusalError('SHA256SUMS_DUPLICATE', m[2]);
    out[m[2]] = m[1];
  }
  return out;
}

/**
 * MANIFEST.json layouts accepted: the fetcher's (files = [name, ...], rows = {SYMBOL: n}, freeze_page_sha256), or per-file entries
 * ({files: {name: {sha256, rows?}}} / {files: [{file, sha256, rows?}]}). SHA256SUMS is the authority for the bytes; the manifest must name
 * each CSV, may carry a sha256 and a row count for it (which must then agree), and, if it names the freeze page sha, it must be the frozen one.
 */
const FREEZE_PAGE_SHA256 = '6fa7e81cd29711e41f9c2031ccc600047b8b5cd626fabb0786732a13d9074844';
function manifestEntries(manifest) {
  const f = manifest && manifest.files;
  const out = {};
  if (Array.isArray(f)) {
    for (const e of f) {
      if (typeof e === 'string') out[path.basename(e)] = {};
      else { const n = e && (e.file || e.name || e.path); if (n) out[path.basename(n)] = e; }
    }
  } else if (f && typeof f === 'object') {
    for (const [n, e] of Object.entries(f)) out[path.basename(n)] = typeof e === 'string' ? { sha256: e } : e || {};
  } else throw new RefusalError('MANIFEST_NO_FILES');
  return out;
}

/**
 * Verify the sealed dataset directory. Returns {files: {name: sha}, manifest_sha256, sums_sha256, symbols}.
 * Throws RefusalError on any problem. Never reads the CSV payload into the model before this passes.
 */
function verifySealed(dir, { symbols = SYMBOLS } = {}) {
  const sumsPath = path.join(dir, 'SHA256SUMS');
  const manPath = path.join(dir, 'MANIFEST.json');
  if (!fs.existsSync(sumsPath)) throw new RefusalError('SHA256SUMS_MISSING');
  if (!fs.existsSync(manPath)) throw new RefusalError('MANIFEST_MISSING');
  const sumsBuf = fs.readFileSync(sumsPath);
  const manBuf = fs.readFileSync(manPath);
  const sums = parseSums(sumsBuf.toString('utf8'));
  let manifest;
  try { manifest = JSON.parse(manBuf.toString('utf8')); } catch (e) { throw new RefusalError('MANIFEST_NOT_JSON'); }
  const entries = manifestEntries(manifest);
  if (manifest.freeze_page_sha256 !== undefined && manifest.freeze_page_sha256 !== FREEZE_PAGE_SHA256) throw new RefusalError('MANIFEST_FREEZE_MISMATCH', String(manifest.freeze_page_sha256));
  const files = {};
  for (const sym of symbols) {
    const name = csvName(sym);
    if (!sums[name]) throw new RefusalError('SHA256SUMS_LACKS_FILE', name);
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) throw new RefusalError('DATA_FILE_MISSING', name);
    const got = sha256Buf(fs.readFileSync(p));
    if (got !== sums[name]) throw new RefusalError('SHA256_MISMATCH', `${name} want ${sums[name]} got ${got}`);
    const me = entries[name];
    if (!me) throw new RefusalError('MANIFEST_LACKS_FILE', name);
    if (me.sha256 !== undefined && me.sha256 !== got) throw new RefusalError('MANIFEST_SHA_MISMATCH', name);
    files[name] = got;
  }
  return { files, manifest_sha256: sha256Buf(manBuf), sums_sha256: sha256Buf(sumsBuf), manifest, entries, symbols };
}

function checkDatasetPins(seal) {
  if (seal.manifest_sha256 !== DATASET_PINS.manifest_sha256) throw new RefusalError('DATASET_NOT_PINNED', `MANIFEST.json ${seal.manifest_sha256}`);
  for (const [n, h] of Object.entries(DATASET_PINS.files)) if (seal.files[n] !== h) throw new RefusalError('DATASET_NOT_PINNED', `${n} ${seal.files[n]}`);
}

/**
 * Parse one sealed CSV (all 12 kline fields, header row, open_time in ms). Strict: any irregularity refuses.
 * Timeline: strictly ascending, aligned to 15m; gaps are allowed and counted (a missing bar produces no fill and no price).
 */
function parseKlines(buf, { name = 'klines' } = {}) {
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) throw new RefusalError('CSV_EMPTY', name);
  const hdr = lines[0].replace(/\r$/, '').split(',');
  if (hdr.length !== HEADER.length || hdr.some((h, i) => h !== HEADER[i])) throw new RefusalError('CSV_HEADER', name);
  const n = lines.length - 1;
  const closeT = new Float64Array(n); const t = new Float64Array(n); const o = new Float64Array(n); const h = new Float64Array(n); const l = new Float64Array(n);
  const c = new Float64Array(n); const v = new Float64Array(n);
  let gaps = 0; let gapBars = 0; let shortBars = 0; const holes = [];
  for (let i = 0; i < n; i += 1) {
    const f = lines[i + 1].replace(/\r$/, '').split(',');
    if (f.length !== 12) throw new RefusalError('CSV_FIELD_COUNT', `${name} row ${i + 2}`);
    const ot = Number(f[0]); const ct = Number(f[6]);
    if (!Number.isInteger(ot) || ot < 1e12 || ot >= 1e14) throw new RefusalError('CSV_OPEN_TIME_NOT_MS', `${name} row ${i + 2}`);
    if (ot % BAR_MS !== 0) throw new RefusalError('CSV_NOT_ALIGNED', `${name} row ${i + 2}`);
    // Binance halts (maintenance) leave a bar that closed early: ot < close_time <= ot + 15m - 1. Anything else is refused.
    if (!(ct > ot && ct <= ot + BAR_MS - 1)) throw new RefusalError('CSV_CLOSE_TIME', `${name} row ${i + 2}`);
    if (ct !== ot + BAR_MS - 1) shortBars += 1;
    const oo = Number(f[1]); const hh = Number(f[2]); const ll = Number(f[3]); const cc = Number(f[4]); const vv = Number(f[5]);
    if (![oo, hh, ll, cc, vv].every(Number.isFinite) || ll <= 0 || hh < Math.max(oo, cc, ll) || ll > Math.min(oo, cc, hh)) {
      throw new RefusalError('CSV_BAD_OHLC', `${name} row ${i + 2}`);
    }
    if (i > 0) {
      if (ot <= t[i - 1]) throw new RefusalError('CSV_NOT_ASCENDING', `${name} row ${i + 2}`);
      if (ot !== t[i - 1] + BAR_MS) { gaps += 1; gapBars += (ot - t[i - 1]) / BAR_MS - 1; holes.push([t[i - 1], (ot - t[i - 1]) / BAR_MS - 1]); }
    }
    closeT[i] = ct; t[i] = ot; o[i] = oo; h[i] = hh; l[i] = ll; c[i] = cc; v[i] = vv;
  }
  // DATA_RULES_AMENDMENT_1 s2: usable time of a bar = max(stored close_time, open + 15m - 1 ms), the later
  const usableAt = new Float64Array(n); for (let i = 0; i < n; i += 1) usableAt[i] = Math.max(closeT[i], t[i] + BAR_MS - 1);
  return { t, o, h, l, c, v, n, gaps, gapBars, shortBars, holes, usableAt };
}

/**
 * Load one symbol after the seal verification. opts.expectFirstOpen / expectLastOpen default to the frozen window
 * (2019-12-01 00:00 UTC .. 2026-11-30 23:45 UTC); a shorter file is refused. opts.slice = {from, to} (ms, open_time inclusive/exclusive)
 * is applied AFTER verification and marks the run as a smoke run (the runner never emits a decision for a slice).
 */
function loadSymbol(dir, sym, seal, opts = {}) {
  const name = csvName(sym);
  if (!seal || !seal.files || !seal.files[name]) throw new RefusalError('NOT_VERIFIED', name);
  const buf = fs.readFileSync(path.join(dir, name));
  if (sha256Buf(buf) !== seal.files[name]) throw new RefusalError('SHA256_MISMATCH', `${name} changed after verification`);
  const k = parseKlines(buf, { name });
  const first = opts.expectFirstOpen === undefined ? FROZEN_FIRST_OPEN : opts.expectFirstOpen;
  const last = opts.expectLastOpen === undefined ? FROZEN_LAST_OPEN : opts.expectLastOpen;
  if (k.n === 0 || k.t[0] !== first) throw new RefusalError('RANGE_START', `${name} first open ${k.n ? k.t[0] : 'none'} want ${first}`);
  if (k.t[k.n - 1] < last) throw new RefusalError('RANGE_END', `${name} last open ${k.t[k.n - 1]} want >= ${last}`);
  const me = seal.entries[name];
  const want = me && Number.isInteger(me.rows) ? me.rows : seal.manifest.rows && Number.isInteger(seal.manifest.rows[sym]) ? seal.manifest.rows[sym] : null;
  if (want !== null && want !== k.n) throw new RefusalError('MANIFEST_ROWS', `${name} rows ${k.n} manifest ${want}`);
  if (!opts.slice) return { ...k, sha256: seal.files[name], sym, sliced: false };
  const lo = opts.slice.from; const hi = opts.slice.to;
  let a = 0; while (a < k.n && k.t[a] < lo) a += 1;
  let b = a; while (b < k.n && k.t[b] < hi) b += 1;
  const cut = (x) => x.slice(a, b);
  return { t: cut(k.t), o: cut(k.o), h: cut(k.h), l: cut(k.l), c: cut(k.c), v: cut(k.v), n: b - a, gaps: k.gaps, gapBars: k.gapBars, shortBars: k.shortBars, holes: k.holes, usableAt: cut(k.usableAt),
    sha256: seal.files[name], sym, sliced: true };
}

/**
 * Aggregate 15m bars to a UTC period (4H or 1D). PIT: availableAt = period end (the close of the last 15m bar of the period).
 * A period with a missing 15m bar is kept and flagged incomplete; its availableAt is still the period end.
 */
function aggregate(k, periodMs) {
  const per = periodMs / BAR_MS;
  const out = { t: [], o: [], h: [], l: [], c: [], availableAt: [], count: [], first: [] };
  let cur = -1;
  for (let i = 0; i < k.n; i += 1) {
    const p = Math.floor(k.t[i] / periodMs) * periodMs;
    if (p !== cur) {
      cur = p;
      out.t.push(p); out.o.push(k.o[i]); out.h.push(k.h[i]); out.l.push(k.l[i]); out.c.push(k.c[i]); out.availableAt.push(p + periodMs);
      out.count.push(1); out.first.push(i);
    } else {
      const j = out.t.length - 1;
      if (k.h[i] > out.h[j]) out.h[j] = k.h[i];
      if (k.l[i] < out.l[j]) out.l[j] = k.l[i];
      out.c[j] = k.c[i]; out.count[j] += 1;
    }
  }
  out.complete = out.count.map((x) => x === per);
  out.n = out.t.length;
  return out;
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * FOMC table (AMENDMENT_2 ADDENDUM_1): the smartflow repository FOMC table (pinned by sha256, 7d83a985...; this module reads a pinned copy and produces nothing), `date` = decision day,
 * unscheduled meetings count from `announcedAt` (missing -> REFUSED), a cancelled meeting counts until `cancelledAt`. The table starts 2020-01-29: a
 * named supplement file {source, meetings: [{date, scheduled?, announcedAt?}]} with its own pinned sha256 adds the 2019-12-11 meeting.
 * Returns {routine: [decision day ms], unscheduled: [announcedAt ms], sha256, pinned, first_meeting, supplement, no_start_before}.
 */
const SUPPLEMENT_DATE = '2019-12-11';
const FOMC_TABLE_SHA256 = '7d83a98510c92f70372fd68b6f0d5bba675545b235c7fd343b44708c6e1e7230';
function loadFomc(file, { pinSha256 = null, supplementFile = null, supplementSha256 = null, supplementVerified = null, supplementRecordFile = null } = {}) {
  const buf = fs.readFileSync(file);
  const sha = sha256Buf(buf);
  if (pinSha256 && pinSha256 !== sha) throw new RefusalError('FOMC_SHA_MISMATCH', `want ${pinSha256} got ${sha}`);
  let t;
  try { t = JSON.parse(buf.toString('utf8')); } catch (e) { throw new RefusalError('FOMC_NOT_JSON', file); }
  if (!t || !Array.isArray(t.meetings) || t.meetings.length === 0) throw new RefusalError('FOMC_CONTRACT', file);
  const day = (s) => { const ms = Date.parse(`${s}T00:00:00Z`); if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s)) || !Number.isFinite(ms)) throw new RefusalError('FOMC_BAD_DATE', String(s)); return ms; };
  const routine = []; const unscheduled = []; const DAYMS = 86400000;
  const take = (m) => {
    if (m.scheduled === false) {
      const a = Date.parse(m.announcedAt);
      if (m.announcedAt === undefined || m.announcedAt === null || !Number.isFinite(a)) throw new RefusalError('FOMC_UNSCHEDULED_NO_ANNOUNCEDAT', String(m.date));
      unscheduled.push(a); return;
    }
    const d = day(m.date);
    if (m.cancelledAt) { const c = Date.parse(m.cancelledAt); if (!Number.isFinite(c)) throw new RefusalError('FOMC_BAD_CANCELLEDAT', String(m.date)); if (d - 2 * DAYMS >= c) return; }
    routine.push(d);
  };
  for (const m of t.meetings) take(m);
  const first = Math.min(...t.meetings.filter((m) => m.scheduled !== false).map((m) => day(m.date)));
  let supplement = null;
  if (supplementFile) {
    const sb = fs.readFileSync(supplementFile); const ssha = sha256Buf(sb);
    if (!supplementSha256) throw new RefusalError('FOMC_SUPPLEMENT_UNPINNED', supplementFile);
    if (supplementSha256 !== ssha) throw new RefusalError('FOMC_SUPPLEMENT_SHA_MISMATCH', `want ${supplementSha256} got ${ssha}`);
    let s; try { s = JSON.parse(sb.toString('utf8')); } catch (e) { throw new RefusalError('FOMC_SUPPLEMENT_NOT_JSON'); }
    if (!s || typeof s.source !== 'string' || !s.source || !Array.isArray(s.meetings) || !s.meetings.length) throw new RefusalError('FOMC_SUPPLEMENT_CONTRACT');
    // F6: the supplement adds the 2019-12-11 meeting and nothing else
    for (const m of s.meetings) { if (m.date !== SUPPLEMENT_DATE || m.scheduled === false || m.cancelledAt) throw new RefusalError('FOMC_SUPPLEMENT_ROW', JSON.stringify(m)); }
    for (const m of s.meetings) take(m);
    // F3: one exact token binds the supplement sha256 and the verification record sha256; anything else is a refusal (an unverified supplement passes no token)
    let verified = null;
    if (supplementVerified !== null && supplementVerified !== undefined) {
      const mt = /^FOMC_SUPPLEMENT_VERIFIED supplement=([0-9a-f]{64}) record=([0-9a-f]{64})$/.exec(String(supplementVerified));
      if (!mt) throw new RefusalError('FOMC_SUPPLEMENT_VERIFIED_TOKEN', 'not the exact token');
      if (mt[1] !== ssha) throw new RefusalError('FOMC_SUPPLEMENT_VERIFIED_TOKEN', 'supplement sha256 differs');
      if (!supplementRecordFile) throw new RefusalError('FOMC_SUPPLEMENT_VERIFIED_TOKEN', 'the verification record file is missing');
      if (sha256Buf(fs.readFileSync(supplementRecordFile)) !== mt[2]) throw new RefusalError('FOMC_SUPPLEMENT_VERIFIED_TOKEN', 'record sha256 differs');
      verified = { token: String(supplementVerified), record_sha256: mt[2] };
    }
    supplement = { source: s.source, sha256: ssha, meetings: s.meetings.map((m) => m.date), verified };
  }
  routine.sort((a, b) => a - b); unscheduled.sort((a, b) => a - b);
  // ADDENDUM_1 s3: without a verified supplement the table start (2020-01-29) is the earliest start of any grid and of the in-sample window
  const noStartBefore = supplement && supplement.verified ? 0 : first;
  return { routine: [...new Set(routine)], unscheduled, sha256: sha, pinned: !!pinSha256, first_meeting: first, supplement, no_start_before: noStartBefore, days: routine.map(isoDay) };
}

module.exports = { DATASET_PINS, checkDatasetPins, FOMC_TABLE_SHA256, FREEZE_PAGE_SHA256, BAR_MS, H4_MS, DAY_MS, SYMBOLS, FROZEN_FIRST_OPEN, FROZEN_LAST_OPEN, HEADER, RefusalError, sha256Buf, csvName,
  verifySealed, parseKlines, loadSymbol, aggregate, loadFomc, isoDay };
