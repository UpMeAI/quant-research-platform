#!/usr/bin/env node
'use strict';
/**
 * m3-cna-backfill: bounded Tushare reader for R1-CROWD-FLOW-CN_A.
 *
 * The token is accepted only from the regular 0600-style file named by
 * TUSHARE_TOKEN_FILE. Provider and local-integrity failures stop the pull at
 * the first affected job. Job files are immutable, hash-bound and validated
 * before resume.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const API_URL = 'https://api.tushare.pro';
const JOB_SCHEMA_VERSION = 'TUSHARE_CNA_JOB_V1';
const DEFAULT_MIN_INTERVAL_MS = 650;
const RATE_TEST_ENDPOINT = 'trade_cal';
const FLAGS = fs.constants;

const LIMITS = Object.freeze({
  maxTokenBytes: 4096,
  maxResponseBytes: 32 * 1024 * 1024,
  maxLedgerBytes: 16 * 1024 * 1024,
  maxDataBytes: 128 * 1024 * 1024,
  maxPagesPerJob: 64,
  maxRowsPerJob: 250000,
  maxRateTestCalls: 50,
});

const ENDPOINT_SPECS = Object.freeze({
  margin_detail: { pageSize: 6000, required: ['trade_date', 'ts_code'], identity: ['trade_date', 'ts_code'], allowEmpty: false },
  moneyflow: { pageSize: 6000, required: ['trade_date', 'ts_code'], identity: ['trade_date', 'ts_code'], allowEmpty: false },
  moneyflow_hsgt: { pageSize: 300, required: ['trade_date'], identity: ['trade_date'], allowEmpty: false },
  hk_hold: { pageSize: 3000, required: ['trade_date', 'ts_code'], identity: ['trade_date', 'ts_code'], allowEmpty: false },
  top_list: { pageSize: 5000, required: ['trade_date', 'ts_code', 'reason'], identity: ['trade_date', 'ts_code', 'reason'], allowEmpty: true },
  top_inst: { pageSize: 5000, required: ['trade_date', 'ts_code', 'exalter', 'side', 'reason'], identity: ['trade_date', 'ts_code', 'exalter', 'side', 'reason'], allowEmpty: true },
  daily_basic: { pageSize: 6000, required: ['trade_date', 'ts_code'], identity: ['trade_date', 'ts_code'], allowEmpty: false },
  limit_list_d: { pageSize: 2500, required: ['trade_date', 'ts_code', 'limit'], identity: ['trade_date', 'ts_code', 'limit'], allowEmpty: true },
});
const ENDPOINTS = Object.freeze(Object.fromEntries(Object.entries(ENDPOINT_SPECS).map(([name, spec]) => [name, spec.pageSize])));

function err(code, message) { const e = new Error(message); e.code = code; return e; }
function now() { return new Date().toISOString(); }
function sleep(ms) { return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve(); }
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function validateSecretStat(st, expectedUid, limits = LIMITS) {
  if (!st || typeof st.isFile !== 'function' || !st.isFile()) throw err('TOKEN_FILE_NOT_REGULAR', 'token file must be a regular file');
  if (Number.isInteger(expectedUid) && st.uid !== expectedUid) throw err('TOKEN_FILE_WRONG_OWNER', 'token file owner is not the current user');
  if ((st.mode & 0o077) !== 0) throw err('TOKEN_FILE_UNSAFE_MODE', 'token file permissions must deny group and other access');
  if (!Number.isSafeInteger(st.size) || st.size < 1) throw err('TOKEN_FILE_EMPTY', 'token file is empty');
  if (st.size > limits.maxTokenBytes) throw err('TOKEN_FILE_TOO_LARGE', 'token file is too large');
}

function openNoFollow(file, flags, mode) {
  return fs.openSync(file, flags | (FLAGS.O_NOFOLLOW || 0) | (FLAGS.O_NONBLOCK || 0), mode);
}

function readFdBounded(fd, maxBytes, label) {
  const chunks = []; let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
    const count = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (count === 0) break;
    total += count;
    if (total > maxBytes) throw err(label === 'token file' ? 'TOKEN_FILE_TOO_LARGE' : 'LOCAL_DATA_ERROR', `${label} is too large`);
    chunks.push(chunk.subarray(0, count));
  }
  return Buffer.concat(chunks, total);
}

function readToken(env, limits = LIMITS) {
  const file = env.TUSHARE_TOKEN_FILE;
  if (!file) throw err('TOKEN_FILE_UNSET', 'TUSHARE_TOKEN_FILE is not set');
  let fd;
  try {
    fd = openNoFollow(file, FLAGS.O_RDONLY);
  } catch (e) {
    throw err('TOKEN_FILE_UNREADABLE', `token file unreadable (${e.code || 'error'})`);
  }
  try {
    validateSecretStat(fs.fstatSync(fd), typeof process.getuid === 'function' ? process.getuid() : undefined, limits);
    const bytes = readFdBounded(fd, limits.maxTokenBytes, 'token file');
    const token = bytes.toString('utf8').trim();
    if (!token) throw err('TOKEN_FILE_EMPTY', 'token file is empty');
    return token;
  } finally {
    fs.closeSync(fd);
  }
}

function makeRedact(token) {
  return (value) => String(value).split(token).join('[REDACTED]');
}

async function defaultPost(url, body, limits = LIMITS) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
  });
  const contentLength = Number(response.headers && response.headers.get && response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > limits.maxResponseBytes) throw err('RESPONSE_TOO_LARGE', 'provider response is too large');
  let bytes;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader(); const chunks = []; let total = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = Buffer.from(part.value);
      total += chunk.length;
      if (total > limits.maxResponseBytes) {
        if (typeof reader.cancel === 'function') await reader.cancel();
        throw err('RESPONSE_TOO_LARGE', 'provider response is too large');
      }
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks, total);
  } else {
    bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > limits.maxResponseBytes) throw err('RESPONSE_TOO_LARGE', 'provider response is too large');
  }
  return { status: response.status, text: bytes.toString('utf8') };
}

const RATE_RE = /最多访问|每分钟|每小时|每天最多|频率|too many|rate limit/i;
const AUTH_RE = /token不对|token无效|token已过期|没有接口访问权限|权限不足|积分不足/i;

async function callApi({ token, post, redact, limits = LIMITS }, apiName, params, fields) {
  const body = JSON.stringify({ api_name: apiName, token, params, fields: fields || '' });
  let response;
  try {
    response = post === defaultPost ? await post(API_URL, body, limits) : await post(API_URL, body);
  } catch (e) {
    const status = e && e.code === 'RESPONSE_TOO_LARGE' ? 'BOUNDS_EXCEEDED' : 'TRANSPORT_ERROR';
    return { status, detail: redact(e && e.message).slice(0, 200) };
  }
  if (!response || typeof response.status !== 'number' || typeof response.text !== 'string') return { status: 'BAD_RESPONSE', detail: 'invalid HTTP response shape' };
  if (Buffer.byteLength(response.text) > limits.maxResponseBytes) return { status: 'BOUNDS_EXCEEDED', detail: 'provider response is too large' };
  if (response.status === 429) return { status: 'RATE_LIMIT', detail: 'HTTP 429' };
  if (response.status !== 200) return { status: 'HTTP_ERROR', detail: `HTTP ${response.status}` };
  let parsed;
  try { parsed = JSON.parse(response.text); } catch { return { status: 'BAD_RESPONSE', detail: 'response is not JSON' }; }
  const msg = redact(parsed && parsed.msg != null ? parsed.msg : '').slice(0, 200);
  if (parsed.code !== 0) {
    if (parsed.code === 40203 || RATE_RE.test(msg)) return { status: 'RATE_LIMIT', detail: `code ${parsed.code}: ${msg}` };
    if (parsed.code === 40101 || parsed.code === 40001 || AUTH_RE.test(msg)) return { status: 'AUTH_ERROR', detail: `code ${parsed.code}: ${msg}` };
    return { status: 'API_ERROR', detail: `code ${parsed.code}: ${msg}` };
  }
  if (!parsed.data || !Array.isArray(parsed.data.fields) || !Array.isArray(parsed.data.items)) return { status: 'BAD_RESPONSE', detail: 'no data.fields/items' };
  return { status: parsed.data.items.length ? 'OK' : 'EMPTY', fields: parsed.data.fields, items: parsed.data.items };
}

function isRealDate8(value) {
  if (!/^\d{8}$/.test(value || '')) return false;
  const y = Number(value.slice(0, 4)); const m = Number(value.slice(4, 6)); const d = Number(value.slice(6, 8));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function assertNoSymlinkComponents(target) {
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let st;
    try { st = fs.lstatSync(current); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (st.isSymbolicLink()) throw err('LOCAL_PATH_UNSAFE', 'output path contains a symbolic link');
  }
}

function ensureSafeDir(dir) {
  assertNoSymlinkComponents(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoSymlinkComponents(dir);
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw err('LOCAL_PATH_UNSAFE', 'output path must be a real directory');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw err('LOCAL_PATH_UNSAFE', 'output directory has the wrong owner');
  if ((st.mode & 0o022) !== 0) throw err('LOCAL_PATH_UNSAFE', 'output directory is writable by group or others');
}

function readBoundedRegular(file, maxBytes, label) {
  let fd;
  try { fd = openNoFollow(file, FLAGS.O_RDONLY); } catch (e) { throw err('LOCAL_DATA_ERROR', `${label} unreadable (${e.code || 'error'})`); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw err('LOCAL_DATA_ERROR', `${label} is not a regular file`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw err('LOCAL_DATA_ERROR', `${label} has the wrong owner`);
    if ((st.mode & 0o022) !== 0) throw err('LOCAL_DATA_ERROR', `${label} is writable by group or others`);
    if (st.size > maxBytes) throw err('LOCAL_DATA_ERROR', `${label} is too large`);
    return readFdBounded(fd, maxBytes, label);
  } finally { fs.closeSync(fd); }
}

function safeLstat(file) {
  try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function appendJsonLine(file, obj, redact, limits = LIMITS) {
  const line = Buffer.from(redact(JSON.stringify(obj)) + '\n');
  if (line.length > limits.maxLedgerBytes) throw err('LOCAL_DATA_ERROR', 'ledger entry is too large');
  let fd;
  try { fd = openNoFollow(file, FLAGS.O_WRONLY | FLAGS.O_APPEND | FLAGS.O_CREAT, 0o600); } catch (e) { throw err('LOCAL_DATA_ERROR', `ledger append refused (${e.code || 'error'})`); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw err('LOCAL_DATA_ERROR', 'ledger is not a regular file');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw err('LOCAL_DATA_ERROR', 'ledger has the wrong owner');
    if ((st.mode & 0o022) !== 0) throw err('LOCAL_DATA_ERROR', 'ledger is writable by group or others');
    if (st.size + line.length > limits.maxLedgerBytes) throw err('LOCAL_DATA_ERROR', 'ledger is too large');
    let written = 0;
    while (written < line.length) written += fs.writeSync(fd, line, written, line.length - written, null);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function openLedger(out, redact, limits = LIMITS) {
  ensureSafeDir(out);
  const file = path.join(out, 'ledger.jsonl');
  const done = new Map();
  if (safeLstat(file)) {
    const bytes = readBoundedRegular(file, limits.maxLedgerBytes, 'ledger');
    const lines = bytes.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      let record;
      try { record = JSON.parse(lines[i]); } catch { throw err('LOCAL_DATA_ERROR', `ledger line ${i + 1} is invalid JSON`); }
      if (record.kind === 'CALL' && ['OK', 'EMPTY', 'RECOVERED_FILE'].includes(record.status)) {
        if (!ENDPOINT_SPECS[record.endpoint] || !isRealDate8(record.trade_date) || !Number.isSafeInteger(record.rows) || record.rows < 0 || !Number.isSafeInteger(record.bytes) || record.bytes < 1 || !/^[a-f0-9]{64}$/.test(record.sha256 || '')) {
          throw err('LOCAL_DATA_ERROR', `ledger line ${i + 1} has an invalid terminal record`);
        }
        done.set(`${record.endpoint}|${record.trade_date}`, record);
      }
    }
  }
  return { done, append: (obj) => appendJsonLine(file, obj, redact, limits) };
}

function validateFieldsAndRows(endpoint, tradeDate, fields, items, seen, limits = LIMITS) {
  const spec = ENDPOINT_SPECS[endpoint];
  if (!Array.isArray(fields) || fields.some((field) => typeof field !== 'string' || !field) || new Set(fields).size !== fields.length) throw err('BAD_RESPONSE', 'fields are invalid or duplicated');
  for (const field of [...spec.required, ...spec.identity]) if (!fields.includes(field)) throw err('BAD_RESPONSE', `missing required field ${field}`);
  if (!Array.isArray(items)) throw err('BAD_RESPONSE', 'items is not an array');
  if (items.length > limits.maxRowsPerJob) throw err('BOUNDS_EXCEEDED', 'row limit exceeded');
  const dateIndex = fields.indexOf('trade_date');
  const identityIndexes = spec.identity.map((field) => fields.indexOf(field));
  for (const row of items) {
    if (!Array.isArray(row) || row.length !== fields.length) throw err('BAD_RESPONSE', 'row width does not match fields');
    if (String(row[dateIndex]) !== tradeDate) throw err('BAD_RESPONSE', 'row trade_date does not match requested date');
    const identity = identityIndexes.map((index) => row[index]);
    if (identity.some((value) => value == null || value === '')) throw err('BAD_RESPONSE', 'row identity is missing');
    const key = JSON.stringify(identity);
    if (seen.has(key)) throw err('BAD_RESPONSE', 'duplicate row identity');
    seen.add(key);
  }
}

function validateJobBytes(bytes, endpoint, tradeDate, expected, limits = LIMITS) {
  if (bytes.length > limits.maxDataBytes) throw err('LOCAL_DATA_ERROR', 'job file is too large');
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw err('LOCAL_DATA_ERROR', 'job file is not valid JSON'); }
  if (!value || value.schemaVersion !== JOB_SCHEMA_VERSION || value.source !== 'TUSHARE' || value.api_name !== endpoint || value.trade_date !== tradeDate || !Number.isFinite(Date.parse(value.fetchedAt))) {
    throw err('LOCAL_DATA_ERROR', 'job file envelope does not match the job');
  }
  const seen = new Set();
  try { validateFieldsAndRows(endpoint, tradeDate, value.fields, value.items, seen, limits); } catch (e) { throw err('LOCAL_DATA_ERROR', `job file semantic check failed (${e.message})`); }
  const spec = ENDPOINT_SPECS[endpoint];
  if (value.items.length === 0 && !spec.allowEmpty) throw err('LOCAL_DATA_ERROR', 'job file has an invalid empty result');
  const metadata = { status: value.items.length ? 'OK' : 'EMPTY', rows: value.items.length, bytes: bytes.length, sha256: sha256(bytes) };
  if (expected && (expected.status !== metadata.status && expected.status !== 'RECOVERED_FILE')) throw err('LOCAL_DATA_ERROR', 'ledger status does not match the job file');
  if (expected && (expected.rows !== metadata.rows || expected.bytes !== metadata.bytes || expected.sha256 !== metadata.sha256)) throw err('LOCAL_DATA_ERROR', 'ledger hash or size does not match the job file');
  return metadata;
}

function readAndValidateJob(file, endpoint, tradeDate, expected, limits = LIMITS) {
  const bytes = readBoundedRegular(file, limits.maxDataBytes, 'job file');
  return validateJobBytes(bytes, endpoint, tradeDate, expected, limits);
}

function publishExclusive(file, bytes) {
  ensureSafeDir(path.dirname(file));
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  const fd = openNoFollow(tmp, FLAGS.O_WRONLY | FLAGS.O_CREAT | FLAGS.O_EXCL, 0o600);
  try {
    let written = 0;
    while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written, written);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  let failure = null;
  try {
    fs.linkSync(tmp, file);
    const dirFd = fs.openSync(path.dirname(file), FLAGS.O_RDONLY);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (e) {
    failure = e;
  }
  try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT' && !failure) failure = e; }
  if (failure) throw err('LOCAL_DATA_ERROR', `job publish refused (${failure.code || 'error'})`);
}

function validateRunInputs(endpoints, dates, minIntervalMs) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) throw err('BAD_ENDPOINT', 'at least one endpoint is required');
  for (const endpoint of endpoints) if (!ENDPOINT_SPECS[endpoint]) throw err('BAD_ENDPOINT', `unknown endpoint ${endpoint}`);
  if (!Array.isArray(dates) || dates.length === 0) throw err('BAD_DATE_RANGE', 'at least one open trading date is required');
  if (dates.some((date) => !isRealDate8(date))) throw err('BAD_DATE_RANGE', 'every trading date must be a real YYYYMMDD date');
  if (new Set(dates).size !== dates.length) throw err('BAD_DATE_RANGE', 'trading dates must be unique');
  if (!(Number.isFinite(minIntervalMs) && minIntervalMs >= 0)) throw err('BAD_INTERVAL', 'min interval must be a finite number >= 0');
}

async function run({ env = process.env, out, endpoints = Object.keys(ENDPOINTS), dates, post = defaultPost, log = (line) => process.stderr.write(line + '\n'), minIntervalMs = DEFAULT_MIN_INTERVAL_MS, limits = LIMITS }) {
  if (typeof out !== 'string' || !out) throw err('LOCAL_PATH_UNSAFE', 'output directory is required');
  validateRunInputs(endpoints, dates, minIntervalMs);
  const token = readToken(env, limits);
  const redact = makeRedact(token);
  const say = (value) => log(redact(value));
  const ledger = openLedger(out, redact, limits);
  ledger.append({ kind: 'START', at: now(), endpoints, dates: dates.length, first: dates[0], last: dates[dates.length - 1] });
  let calls = 0; let skipped = 0; let job = 0; let first = true;
  const context = { token, post, redact, limits };
  const stopWith = (result, endpoint, tradeDate) => {
    const stop = { reason: result.status, endpoint, trade_date: tradeDate, job };
    const detail = redact(result.detail || '').slice(0, 200);
    ledger.append({ kind: 'STOP', at: now(), ...stop, detail });
    say(`STOP ${result.status} at job ${job} ${endpoint} ${tradeDate}: ${detail}`);
    return { status: 'STOPPED', calls, jobs: job, skipped, stop };
  };

  for (const endpoint of endpoints) {
    const spec = ENDPOINT_SPECS[endpoint];
    for (const tradeDate of dates) {
      job += 1;
      const dataDir = path.join(out, endpoint);
      ensureSafeDir(dataDir);
      const dataFile = path.join(dataDir, `${tradeDate}.json`);
      const key = `${endpoint}|${tradeDate}`;
      const terminal = ledger.done.get(key);
      if (terminal) {
        try { readAndValidateJob(dataFile, endpoint, tradeDate, terminal, limits); } catch (e) { return stopWith({ status: 'LOCAL_DATA_ERROR', detail: e.message }, endpoint, tradeDate); }
        skipped += 1;
        continue;
      }
      if (safeLstat(dataFile)) {
        let recovered;
        try { recovered = readAndValidateJob(dataFile, endpoint, tradeDate, null, limits); } catch (e) { return stopWith({ status: 'LOCAL_DATA_ERROR', detail: e.message }, endpoint, tradeDate); }
        ledger.append({ kind: 'CALL', at: now(), endpoint, trade_date: tradeDate, ...recovered, status: 'RECOVERED_FILE' });
        ledger.done.set(key, { endpoint, trade_date: tradeDate, ...recovered, status: 'RECOVERED_FILE' });
        skipped += 1;
        continue;
      }

      let fields = null; const items = []; const seen = new Set(); let offset = 0; let page = 0; let accumulatedBytes = 0;
      for (;;) {
        page += 1;
        if (page > limits.maxPagesPerJob) return stopWith({ status: 'BOUNDS_EXCEEDED', detail: 'page limit exceeded' }, endpoint, tradeDate);
        if (!first) await sleep(minIntervalMs);
        first = false;
        calls += 1;
        const result = await callApi(context, endpoint, { trade_date: tradeDate, limit: spec.pageSize, offset }, '');
        if (result.status !== 'OK' && result.status !== 'EMPTY') return stopWith(result, endpoint, tradeDate);
        if (fields && JSON.stringify(fields) !== JSON.stringify(result.fields)) return stopWith({ status: 'BAD_RESPONSE', detail: 'fields changed between pages' }, endpoint, tradeDate);
        fields = fields || result.fields;
        try { validateFieldsAndRows(endpoint, tradeDate, result.fields, result.items, seen, limits); } catch (e) { return stopWith({ status: e.code || 'BAD_RESPONSE', detail: e.message }, endpoint, tradeDate); }
        accumulatedBytes += Buffer.byteLength(JSON.stringify({ fields: result.fields, items: result.items }));
        if (accumulatedBytes > limits.maxDataBytes) return stopWith({ status: 'BOUNDS_EXCEEDED', detail: 'accumulated output is too large' }, endpoint, tradeDate);
        for (const row of result.items) items.push(row);
        if (items.length > limits.maxRowsPerJob) return stopWith({ status: 'BOUNDS_EXCEEDED', detail: 'row limit exceeded' }, endpoint, tradeDate);
        if (result.items.length < spec.pageSize) break;
        if (page >= limits.maxPagesPerJob) return stopWith({ status: 'BOUNDS_EXCEEDED', detail: 'page limit exceeded' }, endpoint, tradeDate);
        offset += spec.pageSize;
      }
      if (items.length === 0 && !spec.allowEmpty) return stopWith({ status: 'DATA_QUALITY_ERROR', detail: 'empty result is not valid for this endpoint on an open day' }, endpoint, tradeDate);
      const envelope = { schemaVersion: JOB_SCHEMA_VERSION, source: 'TUSHARE', api_name: endpoint, trade_date: tradeDate, fetchedAt: now(), fields, items };
      const bytes = Buffer.from(redact(JSON.stringify(envelope)));
      if (bytes.length > limits.maxDataBytes) return stopWith({ status: 'BOUNDS_EXCEEDED', detail: 'job output is too large' }, endpoint, tradeDate);
      try { publishExclusive(dataFile, bytes); } catch (e) { return stopWith({ status: 'LOCAL_DATA_ERROR', detail: e.message }, endpoint, tradeDate); }
      const metadata = validateJobBytes(bytes, endpoint, tradeDate, null, limits);
      ledger.append({ kind: 'CALL', at: now(), endpoint, trade_date: tradeDate, ...metadata });
      say(`JOB ${job} ${endpoint} ${tradeDate} ${metadata.status} rows=${metadata.rows}`);
    }
  }
  ledger.append({ kind: 'COMPLETE', at: now(), calls, jobs: job, skipped });
  return { status: 'COMPLETE', calls, jobs: job, skipped, stop: null };
}

async function rateTest({ env = process.env, n, out, endpoint = RATE_TEST_ENDPOINT, post = defaultPost, log = (line) => process.stderr.write(line + '\n'), minIntervalMs = 0, limits = LIMITS }) {
  if (!Number.isInteger(n) || n < 1 || n > limits.maxRateTestCalls) throw err('USAGE', `--rate-test needs an integer from 1 to ${limits.maxRateTestCalls}`);
  if (endpoint !== RATE_TEST_ENDPOINT) throw err('USAGE', `--rate-endpoint must be ${RATE_TEST_ENDPOINT}`);
  if (!(Number.isFinite(minIntervalMs) && minIntervalMs >= 0)) throw err('USAGE', 'rate-test interval must be a finite number >= 0');
  if (typeof out !== 'string' || !out) throw err('LOCAL_PATH_UNSAFE', 'output directory is required');
  const token = readToken(env, limits);
  const redact = makeRedact(token);
  ensureSafeDir(out);
  const ledgerFile = path.join(out, 'rate-test-ledger.jsonl');
  const append = (value) => appendJsonLine(ledgerFile, value, redact, limits);
  const params = { exchange: 'SSE', start_date: '20261124', end_date: '20261130' };
  const result = { requested: n, endpoint, calls: 0, ok: 0, rateLimited: 0, authError: 0, otherError: 0, stop: null, startedAt: now(), elapsedMs: 0, callsPerMin: null };
  const started = Date.now();
  append({ kind: 'RATE_TEST_START', at: result.startedAt, n, endpoint });
  for (let call = 1; call <= n; call++) {
    if (call > 1) await sleep(minIntervalMs);
    result.calls += 1;
    const response = await callApi({ token, post, redact, limits }, endpoint, params, '');
    append({ kind: 'CALL', at: now(), call, status: response.status, ms: Date.now() - started });
    if (response.status === 'OK' || response.status === 'EMPTY') { result.ok += 1; continue; }
    if (response.status === 'RATE_LIMIT') result.rateLimited += 1;
    else if (response.status === 'AUTH_ERROR') result.authError += 1;
    else result.otherError += 1;
    result.stop = { reason: response.status, call, detail: response.detail || '' };
    break;
  }
  result.elapsedMs = Date.now() - started;
  result.callsPerMin = result.elapsedMs > 0 ? Math.round((result.calls * 60000 / result.elapsedMs) * 10) / 10 : null;
  append({ kind: 'RATE_TEST_END', at: now(), ...result });
  log(redact(`RATE_TEST ${JSON.stringify(result)}`));
  return JSON.parse(redact(JSON.stringify(result)));
}

function parseArgs(argv) {
  const args = { endpoints: Object.keys(ENDPOINTS), minIntervalMs: DEFAULT_MIN_INTERVAL_MS, rateEndpoint: RATE_TEST_ENDPOINT };
  const take = (index, flag) => {
    const value = argv[index + 1];
    if (value == null || String(value).startsWith('--')) throw err('USAGE', `missing value for ${flag}`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case '--out': args.out = take(i, flag); i += 1; break;
      case '--start': args.start = take(i, flag); i += 1; break;
      case '--end': args.end = take(i, flag); i += 1; break;
      case '--endpoints': args.endpoints = String(take(i, flag)).split(',').filter(Boolean); i += 1; break;
      case '--min-interval-ms': args.minIntervalMs = Number(take(i, flag)); i += 1; break;
      case '--rate-test': args.rateTest = Number(take(i, flag)); i += 1; break;
      case '--rate-endpoint': args.rateEndpoint = take(i, flag); i += 1; break;
      default: throw err('USAGE', `unknown argument ${flag}`);
    }
  }
  if (args.rateTest !== undefined) {
    if (!(Number.isInteger(args.rateTest) && args.rateTest > 0 && args.rateTest <= LIMITS.maxRateTestCalls)) throw err('USAGE', `--rate-test needs a positive integer at most ${LIMITS.maxRateTestCalls}`);
  }
  if (!args.out) throw err('USAGE', '--out is required');
  if (!Array.isArray(args.endpoints) || args.endpoints.length === 0) throw err('USAGE', 'at least one endpoint is required');
  for (const endpoint of args.endpoints) if (!ENDPOINT_SPECS[endpoint]) throw err('USAGE', `unknown endpoint ${endpoint}`);
  if (!(Number.isFinite(args.minIntervalMs) && args.minIntervalMs >= 0)) throw err('USAGE', '--min-interval-ms needs a finite number >= 0');
  if (args.rateEndpoint !== RATE_TEST_ENDPOINT) throw err('USAGE', `--rate-endpoint must be ${RATE_TEST_ENDPOINT}`);
  if (args.rateTest === undefined) {
    if (!isRealDate8(args.start || '') || !isRealDate8(args.end || '')) throw err('USAGE', '--start and --end must be real YYYYMMDD dates');
    if (args.start > args.end) throw err('USAGE', '--start must be <= --end');
  }
  return args;
}

async function openDates({ env, start, end, post = defaultPost, limits = LIMITS }) {
  if (!isRealDate8(start) || !isRealDate8(end) || start > end) return { stop: { status: 'BAD_DATE_RANGE', detail: 'invalid calendar range' } };
  const token = readToken(env, limits);
  const redact = makeRedact(token);
  const response = await callApi({ token, post, redact, limits }, RATE_TEST_ENDPOINT, { exchange: 'SSE', start_date: start, end_date: end, is_open: '1' }, 'cal_date,is_open');
  if (response.status !== 'OK' && response.status !== 'EMPTY') return { stop: response };
  if (!response.fields.includes('cal_date') || !response.fields.includes('is_open') || new Set(response.fields).size !== response.fields.length) return { stop: { status: 'BAD_RESPONSE', detail: 'calendar fields are missing or duplicated' } };
  const dateIndex = response.fields.indexOf('cal_date'); const openIndex = response.fields.indexOf('is_open');
  const seen = new Set(); const dates = [];
  for (const row of response.items) {
    if (!Array.isArray(row) || row.length !== response.fields.length) return { stop: { status: 'BAD_RESPONSE', detail: 'calendar row width is invalid' } };
    const date = String(row[dateIndex]); const isOpen = String(row[openIndex]);
    if (!isRealDate8(date) || date < start || date > end || !['0', '1'].includes(isOpen) || seen.has(date)) return { stop: { status: 'BAD_RESPONSE', detail: 'calendar row is invalid or duplicated' } };
    seen.add(date);
    if (isOpen === '1') dates.push(date);
  }
  dates.sort();
  if (dates.length === 0) return { stop: { status: 'DATA_QUALITY_ERROR', detail: 'calendar returned no open trading dates' } };
  return { dates };
}

async function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) { process.stderr.write(`${e.message}\n`); return 2; }
  try {
    if (args.rateTest !== undefined) {
      const result = await rateTest({ n: args.rateTest, out: args.out, endpoint: args.rateEndpoint, minIntervalMs: 0 });
      process.stdout.write(JSON.stringify(result) + '\n');
      return result.stop ? (result.stop.reason === 'RATE_LIMIT' ? 75 : 2) : 0;
    }
    const calendar = await openDates({ env: process.env, start: args.start, end: args.end });
    if (calendar.stop) { process.stderr.write(`STOP ${calendar.stop.status} at trade_cal: ${calendar.stop.detail || ''}\n`); return calendar.stop.status === 'RATE_LIMIT' ? 75 : 2; }
    const result = await run({ out: args.out, endpoints: args.endpoints, dates: calendar.dates, minIntervalMs: args.minIntervalMs });
    process.stdout.write(JSON.stringify(result) + '\n');
    return result.status === 'COMPLETE' ? 0 : (result.stop.reason === 'RATE_LIMIT' ? 75 : 2);
  } catch (e) {
    process.stderr.write(`${e.code || 'ERROR'}: ${e.message}\n`);
    return 2;
  }
}

module.exports = {
  ENDPOINTS,
  ENDPOINT_SPECS,
  LIMITS,
  JOB_SCHEMA_VERSION,
  validateSecretStat,
  readToken,
  defaultPost,
  callApi,
  run,
  rateTest,
  parseArgs,
  openDates,
  main,
};
if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
