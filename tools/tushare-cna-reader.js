#!/usr/bin/env node
'use strict';
/**
 * m3-cna-backfill: M1 A-share arm (R1-CROWD-FLOW-CN_A) Tushare reader.
 *
 * Token: read ONLY from the file named by env TUSHARE_TOKEN_FILE, at run time. The token value is never
 * printed, logged, written to the ledger or data files, or put in an error message: every string this
 * tool emits passes through redact(), which replaces the token with [REDACTED] (even when the API echoes it).
 *
 * Stop rule: the run stops at the FIRST non-OK response (RATE_LIMIT, AUTH_ERROR, HTTP_ERROR, API_ERROR,
 * BAD_RESPONSE, TRANSPORT_ERROR). A STOP line in <out>/ledger.jsonl records the reason and the job
 * (endpoint, trade_date) where it stopped; a rerun with the same --out skips finished jobs and resumes there.
 *
 * Usage:
 *   TUSHARE_TOKEN_FILE=<path> tushare-cna-reader.js --out <dir> --start YYYYMMDD --end YYYYMMDD
 *        [--endpoints a,b] [--min-interval-ms 650]
 *   TUSHARE_TOKEN_FILE=<path> tushare-cna-reader.js --rate-test N --out <dir> [--rate-endpoint trade_cal]
 * Exit: 0 complete, 75 stopped at RATE_LIMIT, 2 any other stop or a usage error.
 */
const fs = require('node:fs');
const path = require('node:path');

const API_URL = 'https://api.tushare.pro';
// endpoint -> page size (rows per call); every endpoint is queried by trade_date
const ENDPOINTS = {
  margin_detail: 6000, // 两融明细
  moneyflow: 6000, // 个股资金流
  moneyflow_hsgt: 300, // 沪深港通资金流（北向汇总）
  hk_hold: 3000, // 沪深股通持股明细（北向）
  top_list: 5000, // 龙虎榜每日明细
  top_inst: 5000, // 龙虎榜机构明细
  daily_basic: 6000, // 每日指标
  limit_list_d: 5000, // 涨跌停列表
};
const DEFAULT_MIN_INTERVAL_MS = 650; // about 92 calls/min: half speed against a 200/min endpoint limit

function err(code, message) { const e = new Error(message); e.code = code; return e; }

function readToken(env) {
  const file = env.TUSHARE_TOKEN_FILE;
  if (!file) throw err('TOKEN_FILE_UNSET', 'TUSHARE_TOKEN_FILE is not set');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { throw err('TOKEN_FILE_UNREADABLE', `token file unreadable (${e.code || 'error'})`); }
  const token = raw.trim();
  if (!token) throw err('TOKEN_FILE_EMPTY', 'token file is empty');
  return token;
}

function makeRedact(token) {
  return (s) => String(s).split(token).join('[REDACTED]');
}

async function defaultPost(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(60000) });
  return { status: r.status, text: await r.text() };
}

const RATE_RE = /最多访问|每分钟|每小时|每天最多|频率|too many|rate limit/i;
const AUTH_RE = /token不对|token无效|token已过期|没有接口访问权限|权限不足|积分不足/i;

// one HTTP call -> { status: OK|EMPTY|RATE_LIMIT|AUTH_ERROR|HTTP_ERROR|API_ERROR|BAD_RESPONSE|TRANSPORT_ERROR, fields, items, detail }
async function callApi({ token, post, redact }, apiName, params, fields) {
  const body = JSON.stringify({ api_name: apiName, token, params, fields: fields || '' });
  let res;
  try { res = await post(API_URL, body); } catch (e) { return { status: 'TRANSPORT_ERROR', detail: redact(e && e.message).slice(0, 200) }; }
  if (res.status === 429) return { status: 'RATE_LIMIT', detail: 'HTTP 429' };
  if (res.status !== 200) return { status: 'HTTP_ERROR', detail: `HTTP ${res.status}` };
  let j;
  try { j = JSON.parse(res.text); } catch { return { status: 'BAD_RESPONSE', detail: 'response is not JSON' }; }
  const msg = redact(j && j.msg != null ? j.msg : '').slice(0, 200);
  if (j.code !== 0) {
    if (j.code === 40203 || RATE_RE.test(msg)) return { status: 'RATE_LIMIT', detail: `code ${j.code}: ${msg}` };
    if (j.code === 40101 || j.code === 40001 || AUTH_RE.test(msg)) return { status: 'AUTH_ERROR', detail: `code ${j.code}: ${msg}` };
    return { status: 'API_ERROR', detail: `code ${j.code}: ${msg}` };
  }
  if (!j.data || !Array.isArray(j.data.fields) || !Array.isArray(j.data.items)) return { status: 'BAD_RESPONSE', detail: 'no data.fields/items' };
  return { status: j.data.items.length ? 'OK' : 'EMPTY', fields: j.data.fields, items: j.data.items };
}

function sleep(ms) { return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve(); }
function now() { return new Date().toISOString(); }

function openLedger(out, redact) {
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, 'ledger.jsonl');
  const done = new Set();
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const x = JSON.parse(line);
      if (x.kind === 'CALL' && (x.status === 'OK' || x.status === 'EMPTY')) done.add(`${x.endpoint}|${x.trade_date}`);
    }
  }
  return { done, append: (obj) => fs.appendFileSync(file, redact(JSON.stringify(obj)) + '\n') };
}

/** Pull endpoints x dates into <out>/<endpoint>/<trade_date>.json; returns { status: COMPLETE|STOPPED, calls, jobs, skipped, stop } */
async function run({ env = process.env, out, endpoints = Object.keys(ENDPOINTS), dates, post = defaultPost, log = (s) => process.stderr.write(s + '\n'), minIntervalMs = DEFAULT_MIN_INTERVAL_MS }) {
  const token = readToken(env); // fails closed before any call
  const redact = makeRedact(token);
  const say = (s) => log(redact(s));
  for (const ep of endpoints) if (!(ep in ENDPOINTS)) throw err('BAD_ENDPOINT', `unknown endpoint ${ep}`);
  const ledger = openLedger(out, redact);
  ledger.append({ kind: 'START', at: now(), endpoints, dates: dates.length, first: dates[0], last: dates[dates.length - 1] });
  let calls = 0; let skipped = 0; let job = 0; let first = true;
  const ctx = { token, post, redact };
  const stopWith = (r, ep, d) => {
    const stop = { reason: r.status, endpoint: ep, trade_date: d, job };
    ledger.append({ kind: 'STOP', at: now(), ...stop, detail: r.detail || '' });
    say(`STOP ${r.status} at job ${job} ${ep} ${d}: ${r.detail || ''}`);
    return { status: 'STOPPED', calls, jobs: job, skipped, stop };
  };
  for (const ep of endpoints) {
    for (const d of dates) {
      job += 1;
      const dataFile = path.join(out, ep, `${d}.json`);
      if (ledger.done.has(`${ep}|${d}`)) { skipped += 1; continue; }
      if (fs.existsSync(dataFile)) { ledger.append({ kind: 'CALL', at: now(), endpoint: ep, trade_date: d, status: 'RECOVERED_FILE' }); ledger.done.add(`${ep}|${d}`); skipped += 1; continue; }
      const limit = ENDPOINTS[ep]; let fields = null; const items = []; let offset = 0; let last;
      for (;;) {
        if (!first) await sleep(minIntervalMs);
        first = false;
        calls += 1;
        last = await callApi(ctx, ep, { trade_date: d, limit, offset }, '');
        if (last.status !== 'OK' && last.status !== 'EMPTY') return stopWith(last, ep, d);
        if (last.fields) fields = last.fields;
        items.push(...(last.items || []));
        if ((last.items || []).length < limit) break;
        offset += limit;
      }
      const status = items.length ? 'OK' : 'EMPTY';
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      fs.writeFileSync(dataFile, redact(JSON.stringify({ source: 'TUSHARE', api_name: ep, trade_date: d, fetchedAt: now(), fields, items })), { flag: 'wx' });
      ledger.append({ kind: 'CALL', at: now(), endpoint: ep, trade_date: d, status, rows: items.length });
      say(`JOB ${job} ${ep} ${d} ${status} rows=${items.length}`);
    }
  }
  ledger.append({ kind: 'COMPLETE', at: now(), calls, jobs: job, skipped });
  return { status: 'COMPLETE', calls, jobs: job, skipped, stop: null };
}

/** Make n calls and report counts; stops at the first non-OK response. Writes only <out>/rate-test-ledger.jsonl. */
async function rateTest({ env = process.env, n, out, endpoint = 'trade_cal', post = defaultPost, log = (s) => process.stderr.write(s + '\n'), minIntervalMs = 0 }) {
  const token = readToken(env);
  const redact = makeRedact(token);
  fs.mkdirSync(out, { recursive: true });
  const lf = path.join(out, 'rate-test-ledger.jsonl');
  const append = (o) => fs.appendFileSync(lf, redact(JSON.stringify(o)) + '\n');
  const params = endpoint === 'trade_cal' ? { exchange: 'SSE', start_date: '20261124', end_date: '20261130' } : { trade_date: '20261124', limit: 1 };
  const r = { requested: n, endpoint, calls: 0, ok: 0, rateLimited: 0, authError: 0, otherError: 0, stop: null, startedAt: now(), elapsedMs: 0, callsPerMin: null };
  const t0 = Date.now();
  append({ kind: 'RATE_TEST_START', at: r.startedAt, n, endpoint });
  for (let i = 1; i <= n; i++) {
    if (i > 1) await sleep(minIntervalMs);
    r.calls += 1;
    const x = await callApi({ token, post, redact }, endpoint, params, '');
    append({ kind: 'CALL', at: now(), call: i, status: x.status, ms: Date.now() - t0 });
    if (x.status === 'OK' || x.status === 'EMPTY') { r.ok += 1; continue; }
    if (x.status === 'RATE_LIMIT') r.rateLimited += 1; else if (x.status === 'AUTH_ERROR') r.authError += 1; else r.otherError += 1;
    r.stop = { reason: x.status, call: i, detail: x.detail || '' };
    break;
  }
  r.elapsedMs = Date.now() - t0;
  r.callsPerMin = r.elapsedMs > 0 ? Math.round((r.calls * 60000 / r.elapsedMs) * 10) / 10 : null;
  append({ kind: 'RATE_TEST_END', at: now(), ...r });
  log(redact(`RATE_TEST ${JSON.stringify(r)}`));
  return JSON.parse(redact(JSON.stringify(r)));
}

function parseArgs(argv) {
  const a = { endpoints: Object.keys(ENDPOINTS), minIntervalMs: DEFAULT_MIN_INTERVAL_MS, rateEndpoint: 'trade_cal' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]; const v = argv[i + 1];
    switch (k) {
      case '--out': a.out = v; i++; break;
      case '--start': a.start = v; i++; break;
      case '--end': a.end = v; i++; break;
      case '--endpoints': a.endpoints = String(v).split(',').filter(Boolean); i++; break;
      case '--min-interval-ms': a.minIntervalMs = Number(v); i++; break;
      case '--rate-test': a.rateTest = Number(v); i++; break;
      case '--rate-endpoint': a.rateEndpoint = v; i++; break;
      default: throw err('USAGE', `unknown argument ${k}`);
    }
  }
  if (a.rateTest !== undefined && !(Number.isInteger(a.rateTest) && a.rateTest > 0)) throw err('USAGE', '--rate-test needs a positive integer');
  if (!a.out) throw err('USAGE', '--out is required');
  if (!(Number.isFinite(a.minIntervalMs) && a.minIntervalMs >= 0)) throw err('USAGE', '--min-interval-ms needs a number >= 0');
  for (const ep of a.endpoints) if (!(ep in ENDPOINTS)) throw err('USAGE', `unknown endpoint ${ep}`);
  if (a.rateTest === undefined && !(/^\d{8}$/.test(a.start || '') && /^\d{8}$/.test(a.end || ''))) throw err('USAGE', '--start and --end (YYYYMMDD) are required for a pull');
  return a;
}

async function openDates({ env, start, end, post }) {
  const token = readToken(env);
  const redact = makeRedact(token);
  const r = await callApi({ token, post, redact }, 'trade_cal', { exchange: 'SSE', start_date: start, end_date: end, is_open: '1' }, 'cal_date,is_open');
  if (r.status !== 'OK') return { stop: r };
  const ci = r.fields.indexOf('cal_date'); const oi = r.fields.indexOf('is_open');
  return { dates: r.items.filter((x) => String(x[oi]) === '1').map((x) => String(x[ci])).sort() };
}

async function main(argv) {
  let a;
  try { a = parseArgs(argv); } catch (e) { process.stderr.write(`${e.message}\n`); return 2; }
  try {
    if (a.rateTest !== undefined) {
      const r = await rateTest({ n: a.rateTest, out: a.out, endpoint: a.rateEndpoint, minIntervalMs: 0 });
      process.stdout.write(JSON.stringify(r) + '\n');
      return r.stop ? (r.stop.reason === 'RATE_LIMIT' ? 75 : 2) : 0;
    }
    const cal = await openDates({ env: process.env, start: a.start, end: a.end, post: defaultPost });
    if (cal.stop) { process.stderr.write(`STOP ${cal.stop.status} at trade_cal: ${cal.stop.detail || ''}\n`); return cal.stop.status === 'RATE_LIMIT' ? 75 : 2; }
    const r = await run({ out: a.out, endpoints: a.endpoints, dates: cal.dates, minIntervalMs: a.minIntervalMs });
    process.stdout.write(JSON.stringify(r) + '\n');
    return r.status === 'COMPLETE' ? 0 : (r.stop.reason === 'RATE_LIMIT' ? 75 : 2);
  } catch (e) { process.stderr.write(`${e.code || 'ERROR'}: ${e.message}\n`); return 2; }
}

module.exports = { ENDPOINTS, readToken, callApi, run, rateTest, parseArgs, openDates, main };
if (require.main === module) main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
