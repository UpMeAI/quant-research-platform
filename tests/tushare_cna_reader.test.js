'use strict';
// m3-cna-backfill: M1 A-share (R1-CROWD-FLOW-CN_A) Tushare reader.
// Every test uses a FAKE token file in a temp dir and a stubbed HTTP layer; no network, no real token.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const reader = require('../tools/tushare-cna-reader.js');

const FAKE = 'FAKE-TOKEN-' + 'q7x2z9';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tsr-')); }
function tokenFile(dir, value = FAKE) { const p = path.join(dir, 'tok'); fs.writeFileSync(p, value + '\n', { mode: 0o600 }); return p; }
function ok(fields = ['trade_date', 'ts_code'], items = [['20261124', '000001.SZ']]) { return { status: 200, text: JSON.stringify({ code: 0, msg: '', data: { fields, items } }) }; }
function rate() { return { status: 200, text: JSON.stringify({ code: 40203, msg: '抱歉，您每分钟最多访问该接口200次', data: null }) }; }
// stub HTTP layer: replies[i] answers call i; records every request body
function stub(replies) {
  const calls = [];
  const post = async (url, body) => { calls.push({ url, body: JSON.parse(body) }); const r = replies[Math.min(calls.length - 1, replies.length - 1)]; return typeof r === 'function' ? r(calls.length - 1) : r; };
  return { post, calls };
}
function logs() { const lines = []; return { log: (s) => lines.push(String(s)), lines }; }
function allText(dir) {
  let s = '';
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    s += e.isDirectory() ? allText(p) : fs.readFileSync(p, 'utf8');
  }
  return s;
}
function envelope(endpoint, tradeDate, fields = ['trade_date', 'ts_code'], items = [[tradeDate, '000001.SZ']]) {
  return { schemaVersion: 'TUSHARE_CNA_JOB_V1', source: 'TUSHARE', api_name: endpoint, trade_date: tradeDate, fetchedAt: '2026-12-02T00:00:00.000Z', fields, items };
}
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
const DATES = ['20261124', '20261125'];

test('token is read only from the file named by TUSHARE_TOKEN_FILE, at run time', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out'); const h = stub([ok()]);
  const env = { TUSHARE_TOKEN_FILE: tf, TUSHARE_TOKEN: 'MUST-NOT-BE-USED' };
  await reader.run({ env, out, endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(h.calls[0].body.token, FAKE);
  fs.writeFileSync(tf, 'FAKE-TOKEN-rotated\n');
  const h2 = stub([ok()]);
  await reader.run({ env, out: path.join(d, 'out2'), endpoints: ['daily_basic'], dates: ['20261124'], post: h2.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(h2.calls[0].body.token, 'FAKE-TOKEN-rotated');
});

test('missing TUSHARE_TOKEN_FILE or unreadable file fails closed with no call and no token text', async () => {
  const d = tmp(); const h = stub([ok()]);
  await assert.rejects(reader.run({ env: { TUSHARE_TOKEN: FAKE }, out: path.join(d, 'o'), endpoints: ['daily_basic'], dates: DATES, post: h.post, log: () => {}, minIntervalMs: 0 }),
    (e) => e.code === 'TOKEN_FILE_UNSET' && !e.message.includes(FAKE));
  await assert.rejects(reader.run({ env: { TUSHARE_TOKEN_FILE: path.join(d, 'nope') }, out: path.join(d, 'o2'), endpoints: ['daily_basic'], dates: DATES, post: h.post, log: () => {}, minIntervalMs: 0 }),
    (e) => e.code === 'TOKEN_FILE_UNREADABLE');
  const empty = path.join(d, 'empty'); fs.writeFileSync(empty, '\n', { mode: 0o600 });
  await assert.rejects(reader.run({ env: { TUSHARE_TOKEN_FILE: empty }, out: path.join(d, 'o3'), endpoints: ['daily_basic'], dates: DATES, post: h.post, log: () => {}, minIntervalMs: 0 }),
    (e) => e.code === 'TOKEN_FILE_EMPTY');
  assert.strictEqual(h.calls.length, 0);
});

test('token never reaches logs, ledger, data files or error messages, even when the API echoes it', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out'); const L = logs();
  const echo = { status: 200, text: JSON.stringify({ code: 50000, msg: 'bad request token=' + FAKE, data: null }) };
  const h = stub([ok(['trade_date', 'ts_code', 'note'], [['20261124', '000001.SZ', 'x' + FAKE]]), echo]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['daily_basic'], dates: DATES, post: h.post, log: L.log, minIntervalMs: 0 });
  assert.strictEqual(r.status, 'STOPPED');
  assert.strictEqual(r.stop.reason, 'API_ERROR');
  assert.ok(!JSON.stringify(r).includes(FAKE), 'result object');
  assert.ok(!L.lines.join('\n').includes(FAKE), 'log lines');
  assert.ok(!allText(out).includes(FAKE), 'files under out/');
  const h3 = stub([{ status: 500, text: 'server error ' + FAKE }]);
  const r3 = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out: path.join(d, 'o3'), endpoints: ['daily_basic'], dates: DATES, post: h3.post, log: L.log, minIntervalMs: 0 });
  assert.ok(!JSON.stringify(r3).includes(FAKE));
  const h4 = stub([() => { throw new Error('socket hang up ' + FAKE); }]);
  const r4 = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out: path.join(d, 'o4'), endpoints: ['daily_basic'], dates: DATES, post: h4.post, log: L.log, minIntervalMs: 0 });
  assert.strictEqual(r4.stop.reason, 'TRANSPORT_ERROR');
  assert.ok(!JSON.stringify(r4).includes(FAKE) && !L.lines.join('\n').includes(FAKE) && !allText(path.join(d, 'o4')).includes(FAKE));
});

test('stops at the FIRST RATE_LIMIT, records where it stopped, and resumes from there', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out');
  const eps = ['daily_basic', 'moneyflow'];
  const h = stub([ok(), ok(['trade_date', 'ts_code'], [['20261125', '000001.SZ']]), rate(), ok()]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: eps, dates: DATES, post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(h.calls.length, 3, 'no call after the first RATE_LIMIT');
  assert.strictEqual(r.status, 'STOPPED');
  assert.deepStrictEqual(r.stop, { reason: 'RATE_LIMIT', endpoint: 'moneyflow', trade_date: '20261124', job: 3 });
  const ledger = fs.readFileSync(path.join(out, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const last = ledger[ledger.length - 1];
  assert.strictEqual(last.kind, 'STOP'); assert.strictEqual(last.reason, 'RATE_LIMIT');
  assert.strictEqual(last.endpoint, 'moneyflow'); assert.strictEqual(last.trade_date, '20261124');
  // resume: done jobs are skipped, the stopped job is retried first
  const h2 = stub([ok(), ok(['trade_date', 'ts_code'], [['20261125', '000001.SZ']])]);
  const r2 = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: eps, dates: DATES, post: h2.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r2.status, 'COMPLETE');
  assert.deepStrictEqual(h2.calls.map((c) => [c.body.api_name, c.body.params.trade_date]), [['moneyflow', '20261124'], ['moneyflow', '20261125']]);
  assert.ok(fs.existsSync(path.join(out, 'moneyflow', '20261125.json')));
  const rows = JSON.parse(fs.readFileSync(path.join(out, 'daily_basic', '20261124.json'), 'utf8'));
  assert.deepStrictEqual(rows.fields, ['trade_date', 'ts_code']); assert.strictEqual(rows.source, 'TUSHARE');
});

test('HTTP 429 and auth errors stop at once too (distinct reasons)', async () => {
  const d = tmp(); const tf = tokenFile(d);
  const h = stub([{ status: 429, text: 'Too Many Requests' }]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out: path.join(d, 'a'), endpoints: ['daily_basic'], dates: DATES, post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r.stop.reason, 'RATE_LIMIT'); assert.strictEqual(h.calls.length, 1);
  const h2 = stub([{ status: 200, text: JSON.stringify({ code: 40101, msg: '您的token不对，请确认。', data: null }) }]);
  const r2 = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out: path.join(d, 'b'), endpoints: ['daily_basic'], dates: DATES, post: h2.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r2.stop.reason, 'AUTH_ERROR'); assert.strictEqual(h2.calls.length, 1);
});

test('an empty item list is recorded as EMPTY, not as missing or zero rows of an error', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out');
  const h = stub([ok(['trade_date', 'ts_code', 'reason'], [])]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['top_list'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r.status, 'COMPLETE');
  const l = fs.readFileSync(path.join(out, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find((x) => x.kind === 'CALL');
  assert.strictEqual(l.status, 'EMPTY'); assert.strictEqual(l.rows, 0);
});

test('--rate-test N makes exactly N calls and reports counts; it stops early at the first RATE_LIMIT', async () => {
  const d = tmp(); const tf = tokenFile(d);
  const h = stub([ok()]);
  const r = await reader.rateTest({ env: { TUSHARE_TOKEN_FILE: tf }, n: 5, out: path.join(d, 'rt'), post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(h.calls.length, 5);
  assert.deepStrictEqual({ requested: r.requested, calls: r.calls, ok: r.ok, rateLimited: r.rateLimited, authError: r.authError, otherError: r.otherError, stop: r.stop },
    { requested: 5, calls: 5, ok: 5, rateLimited: 0, authError: 0, otherError: 0, stop: null });
  assert.ok(Number.isFinite(r.elapsedMs));
  const h2 = stub([ok(), ok(), rate()]);
  const r2 = await reader.rateTest({ env: { TUSHARE_TOKEN_FILE: tf }, n: 50, out: path.join(d, 'rt2'), post: h2.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(h2.calls.length, 3);
  assert.strictEqual(r2.calls, 3); assert.strictEqual(r2.ok, 2); assert.strictEqual(r2.rateLimited, 1);
  assert.strictEqual(r2.stop.reason, 'RATE_LIMIT'); assert.strictEqual(r2.stop.call, 3);
  assert.ok(!JSON.stringify(r2).includes(FAKE));
});

test('CLI parses --rate-test and refuses a pull without --out / dates', () => {
  assert.deepStrictEqual(reader.parseArgs(['--rate-test', '50', '--out', '/x']).rateTest, 50);
  assert.throws(() => reader.parseArgs(['--rate-test', '0']), /rate-test/);
  assert.throws(() => reader.parseArgs(['--start', '20261101']), /--out/);
  const a = reader.parseArgs(['--out', '/x', '--start', '20261101', '--end', '20261130', '--endpoints', 'moneyflow,top_list', '--min-interval-ms', '700']);
  assert.deepStrictEqual(a.endpoints, ['moneyflow', 'top_list']); assert.strictEqual(a.minIntervalMs, 700);
  assert.throws(() => reader.parseArgs(['--out', '/x', '--start', '20261101', '--end', '20261130', '--endpoints', 'stock_basic']), /unknown endpoint/);
});

test('source reads no token from any env var other than TUSHARE_TOKEN_FILE', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'tushare-cna-reader.js'), 'utf8');
  const envReads = [...src.matchAll(/env\.([A-Z_]+)|env\[['"]([A-Z_]+)['"]\]/g)].map((m) => m[1] || m[2]);
  assert.deepStrictEqual([...new Set(envReads)].filter((n) => /TOKEN/.test(n)), ['TUSHARE_TOKEN_FILE']);
  assert.ok(!/console\.(log|error)\([^)]*token\b/i.test(src), 'no console output of the token variable');
});

test('a full page is followed by the next offset; the job file holds all pages', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out');
  const full = Array.from({ length: reader.ENDPOINTS.daily_basic }, (_, i) => ['20261124', `${i}.SZ`]);
  const h = stub([ok(['trade_date', 'ts_code'], full), ok(['trade_date', 'ts_code'], [['20261124', 'a.SZ'], ['20261124', 'b.SZ']])]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r.status, 'COMPLETE');
  assert.deepStrictEqual(h.calls.map((c) => c.body.params.offset), [0, reader.ENDPOINTS.daily_basic]);
  const f = JSON.parse(fs.readFileSync(path.join(out, 'daily_basic', '20261124.json'), 'utf8'));
  assert.strictEqual(f.items.length, reader.ENDPOINTS.daily_basic + 2);
});

test('remediation CNA-R1: token file rejects symlink, FIFO, directory, oversized, unsafe mode and wrong owner before HTTP', async () => {
  const d = tmp(); const safe = tokenFile(d); const paths = [];
  const symlink = path.join(d, 'token-link'); fs.symlinkSync(safe, symlink); paths.push(symlink);
  const fifo = path.join(d, 'token-fifo'); execFileSync('mkfifo', [fifo]); paths.push(fifo);
  paths.push(d);
  const oversized = path.join(d, 'token-big'); fs.writeFileSync(oversized, 'x'.repeat(4097), { mode: 0o600 }); paths.push(oversized);
  const publicFile = path.join(d, 'token-public'); fs.writeFileSync(publicFile, FAKE, { mode: 0o644 }); paths.push(publicFile);
  for (const p of paths) {
    const h = stub([ok()]);
    await assert.rejects(reader.run({ env: { TUSHARE_TOKEN_FILE: p }, out: path.join(d, `out-${paths.indexOf(p)}`), endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 }),
      (e) => /^TOKEN_FILE_/.test(e.code));
    assert.strictEqual(h.calls.length, 0);
  }
  assert.throws(() => reader.validateSecretStat({ isFile: () => true, uid: 999999, mode: 0o100600, size: 10 }, process.getuid()), /owner/i);
});

test('remediation CNA-R2: HTTP transport refuses redirects and bounds response bytes', async () => {
  const oldFetch = global.fetch; let observed;
  global.fetch = async (_url, opts) => { observed = opts; return { status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from('{"code":0}') }; };
  try {
    const r = await reader.defaultPost('https://api.tushare.pro', '{"token":"fake"}');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(observed.redirect, 'error');
  } finally { global.fetch = oldFetch; }
  const huge = { status: 200, text: 'x'.repeat(101) };
  const got = await reader.callApi({ token: FAKE, post: async () => huge, redact: (s) => s, limits: { ...reader.LIMITS, maxResponseBytes: 100 } }, 'daily_basic', { trade_date: '20261124' }, '');
  assert.strictEqual(got.status, 'BOUNDS_EXCEEDED');
});

test('remediation CNA-R3/R5: corrupt or missing resume artifacts stop closed instead of being skipped', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out'); const epDir = path.join(out, 'daily_basic');
  fs.mkdirSync(epDir, { recursive: true });
  fs.writeFileSync(path.join(epDir, '20261124.json'), '{broken', { mode: 0o600 });
  const h = stub([ok()]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r.stop.reason, 'LOCAL_DATA_ERROR'); assert.strictEqual(h.calls.length, 0);

  const out2 = path.join(d, 'out2'); fs.mkdirSync(out2, { recursive: true });
  fs.writeFileSync(path.join(out2, 'ledger.jsonl'), JSON.stringify({ kind: 'CALL', endpoint: 'daily_basic', trade_date: '20261124', status: 'OK', rows: 1, bytes: 10, sha256: '0'.repeat(64) }) + '\n', { mode: 0o600 });
  const h2 = stub([ok()]);
  const r2 = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out: out2, endpoints: ['daily_basic'], dates: ['20261124'], post: h2.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r2.stop.reason, 'LOCAL_DATA_ERROR'); assert.strictEqual(h2.calls.length, 0);
});

test('remediation CNA-R4/R5: a valid orphan file is hash-bound and recovered without a provider call', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out'); const epDir = path.join(out, 'daily_basic');
  fs.mkdirSync(epDir, { recursive: true });
  const bytes = Buffer.from(JSON.stringify(envelope('daily_basic', '20261124')));
  fs.writeFileSync(path.join(epDir, '20261124.json'), bytes, { mode: 0o600 });
  const h = stub([ok()]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r.status, 'COMPLETE'); assert.strictEqual(h.calls.length, 0);
  const recovered = fs.readFileSync(path.join(out, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find((x) => x.status === 'RECOVERED_FILE');
  assert.strictEqual(recovered.bytes, bytes.length); assert.strictEqual(recovered.sha256, sha(bytes)); assert.strictEqual(recovered.rows, 1);
});

test('remediation CNA-R6: calendar schema, date range and zero-open-day results fail closed', async () => {
  const d = tmp(); const tf = tokenFile(d); const env = { TUSHARE_TOKEN_FILE: tf };
  const missing = stub([ok(['wrong'], [['20261124']])]);
  assert.strictEqual((await reader.openDates({ env, start: '20261124', end: '20261125', post: missing.post })).stop.status, 'BAD_RESPONSE');
  const traversal = stub([ok(['cal_date', 'is_open'], [['../../x', '1']])]);
  assert.strictEqual((await reader.openDates({ env, start: '20261124', end: '20261125', post: traversal.post })).stop.status, 'BAD_RESPONSE');
  const empty = stub([ok(['cal_date', 'is_open'], [])]);
  assert.strictEqual((await reader.openDates({ env, start: '20261124', end: '20261125', post: empty.post })).stop.status, 'DATA_QUALITY_ERROR');
  await assert.rejects(reader.run({ env, out: path.join(d, 'out'), endpoints: ['daily_basic'], dates: [], post: stub([ok()]).post, log: () => {}, minIntervalMs: 0 }), /open trading date/i);
});

test('remediation CNA-R7: endpoint schema/date/identity and empty policy are validated', async () => {
  const d = tmp(); const tf = tokenFile(d); const env = { TUSHARE_TOKEN_FILE: tf };
  const cases = [
    ok(['ts_code'], [['000001.SZ']]),
    ok(['trade_date', 'ts_code'], [['20261123', '000001.SZ']]),
    ok(['trade_date', 'ts_code'], [['20261124', '000001.SZ'], ['20261124', '000001.SZ']]),
  ];
  for (let i = 0; i < cases.length; i++) {
    const h = stub([cases[i]]);
    const r = await reader.run({ env, out: path.join(d, `bad-${i}`), endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
    assert.strictEqual(r.stop.reason, 'BAD_RESPONSE');
  }
  const noDaily = await reader.run({ env, out: path.join(d, 'empty-daily'), endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok(['trade_date', 'ts_code'], [])]).post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(noDaily.stop.reason, 'DATA_QUALITY_ERROR');
  const noEvent = await reader.run({ env, out: path.join(d, 'empty-event'), endpoints: ['top_list'], dates: ['20261124'], post: stub([ok(['trade_date', 'ts_code', 'reason'], [])]).post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(noEvent.status, 'COMPLETE');
});

test('remediation CNA-R8: pagination and ledger reads have hard limits', async () => {
  const d = tmp(); const tf = tokenFile(d); const env = { TUSHARE_TOKEN_FILE: tf };
  const full = Array.from({ length: reader.ENDPOINTS.daily_basic }, (_, i) => ['20261124', `${i}.SZ`]);
  const p = await reader.run({ env, out: path.join(d, 'pages'), endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok(['trade_date', 'ts_code'], full)]).post, log: () => {}, minIntervalMs: 0, limits: { ...reader.LIMITS, maxPagesPerJob: 1 } });
  assert.strictEqual(p.stop.reason, 'BOUNDS_EXCEEDED');
  const out = path.join(d, 'ledger'); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, 'ledger.jsonl'), 'x'.repeat(101), { mode: 0o600 });
  await assert.rejects(reader.run({ env, out, endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok()]).post, log: () => {}, minIntervalMs: 0, limits: { ...reader.LIMITS, maxLedgerBytes: 100 } }), /ledger.*large/i);
});

test('remediation CNA-R9: CLI bounds quota probes and validates values and periods', () => {
  assert.throws(() => reader.parseArgs(['--rate-test', '51', '--out', '/x']), /at most 50/);
  assert.throws(() => reader.parseArgs(['--rate-test', '1', '--rate-endpoint', 'daily_basic', '--out', '/x']), /rate-endpoint/);
  assert.throws(() => reader.parseArgs(['--out', '/x', '--start', '20260230', '--end', '20260301']), /real YYYYMMDD/);
  assert.throws(() => reader.parseArgs(['--out', '/x', '--start', '20261202', '--end', '20261201']), /start.*end/);
  assert.throws(() => reader.parseArgs(['--out']), /missing value/);
  assert.throws(() => reader.parseArgs(['--out', '/x', '--start', '20261101', '--end', '20261102', '--endpoints', '']), /endpoint/);
});

test('remediation CNA-R2/R8: the real transport stops while streaming past the byte cap', async () => {
  const oldFetch = global.fetch; let cancelled = false; let reads = 0;
  global.fetch = async () => ({
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () => (++reads <= 2 ? { done: false, value: Buffer.alloc(60, 120) } : { done: true }),
        cancel: async () => { cancelled = true; },
      }),
    },
    arrayBuffer: async () => { throw new Error('streaming path was not used'); },
  });
  try {
    await assert.rejects(reader.defaultPost('https://api.tushare.pro', '{}', { ...reader.LIMITS, maxResponseBytes: 100 }), (e) => e.code === 'RESPONSE_TOO_LARGE');
    assert.strictEqual(cancelled, true);
  } finally { global.fetch = oldFetch; }
});

test('remediation CNA-R8: accumulated output bytes stop before another provider page', async () => {
  const d = tmp(); const tf = tokenFile(d); const full = Array.from({ length: reader.ENDPOINTS.daily_basic }, (_, i) => ['20261124', `${i}.SZ`]);
  const h = stub([ok(['trade_date', 'ts_code'], full), ok(['trade_date', 'ts_code'], [])]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out: path.join(d, 'out'), endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0, limits: { ...reader.LIMITS, maxDataBytes: 100 } });
  assert.strictEqual(r.stop.reason, 'BOUNDS_EXCEEDED');
  assert.strictEqual(h.calls.length, 1);
});

test('remediation CNA-R3: output, ledger and job positions reject symlink, FIFO and wrong file type', async () => {
  const d = tmp(); const tf = tokenFile(d); const env = { TUSHARE_TOKEN_FILE: tf };
  const realOut = path.join(d, 'real-out'); fs.mkdirSync(realOut, { mode: 0o700 });
  const linkedOut = path.join(d, 'linked-out'); fs.symlinkSync(realOut, linkedOut);
  await assert.rejects(reader.run({ env, out: linkedOut, endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok()]).post, log: () => {}, minIntervalMs: 0 }), /symbolic link/);
  const fifoOut = path.join(d, 'fifo-out'); execFileSync('mkfifo', [fifoOut]);
  await assert.rejects(reader.run({ env, out: fifoOut, endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok()]).post, log: () => {}, minIntervalMs: 0 }));
  const fileOut = path.join(d, 'file-out'); fs.writeFileSync(fileOut, 'x', { mode: 0o600 });
  await assert.rejects(reader.run({ env, out: fileOut, endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok()]).post, log: () => {}, minIntervalMs: 0 }));

  for (const type of ['symlink', 'fifo', 'directory']) {
    const out = path.join(d, `ledger-${type}`); fs.mkdirSync(out, { mode: 0o700 }); const ledger = path.join(out, 'ledger.jsonl');
    if (type === 'symlink') { const target = path.join(d, 'ledger-target'); fs.writeFileSync(target, '', { mode: 0o600 }); fs.symlinkSync(target, ledger); }
    if (type === 'fifo') execFileSync('mkfifo', [ledger]);
    if (type === 'directory') fs.mkdirSync(ledger, { mode: 0o700 });
    await assert.rejects(reader.run({ env, out, endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok()]).post, log: () => {}, minIntervalMs: 0 }), /ledger/);
  }

  for (const type of ['symlink', 'fifo', 'directory']) {
    const out = path.join(d, `job-${type}`); const ep = path.join(out, 'daily_basic'); fs.mkdirSync(ep, { recursive: true, mode: 0o700 }); const job = path.join(ep, '20261124.json');
    if (type === 'symlink') { const target = path.join(d, 'job-target'); fs.writeFileSync(target, JSON.stringify(envelope('daily_basic', '20261124')), { mode: 0o600 }); fs.symlinkSync(target, job); }
    if (type === 'fifo') execFileSync('mkfifo', [job]);
    if (type === 'directory') fs.mkdirSync(job, { mode: 0o700 });
    const h = stub([ok()]);
    const result = await reader.run({ env, out, endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
    assert.strictEqual(result.stop.reason, 'LOCAL_DATA_ERROR'); assert.strictEqual(h.calls.length, 0);
  }
});

test('remediation CNA-R4: exclusive publication failure removes only its temp and stops closed', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out'); const original = fs.linkSync;
  fs.linkSync = () => { const e = new Error('simulated target race'); e.code = 'EEXIST'; throw e; };
  let result;
  try { result = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok()]).post, log: () => {}, minIntervalMs: 0 }); }
  finally { fs.linkSync = original; }
  assert.strictEqual(result.stop.reason, 'LOCAL_DATA_ERROR');
  const names = fs.readdirSync(path.join(out, 'daily_basic'));
  assert.deepStrictEqual(names.filter((name) => name.includes('.tmp-')), []);
  assert.strictEqual(fs.existsSync(path.join(out, 'daily_basic', '20261124.json')), false);
});

test('remediation CNA-R4/R5: failure after publication leaves a valid orphan which the next run recovers', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out'); const original = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).isDirectory()) { const e = new Error('simulated directory fsync failure'); e.code = 'EIO'; throw e; }
    return original(fd);
  };
  let first;
  try { first = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['daily_basic'], dates: ['20261124'], post: stub([ok()]).post, log: () => {}, minIntervalMs: 0 }); }
  finally { fs.fsyncSync = original; }
  assert.strictEqual(first.stop.reason, 'LOCAL_DATA_ERROR');
  assert.strictEqual(fs.existsSync(path.join(out, 'daily_basic', '20261124.json')), true);
  assert.deepStrictEqual(fs.readdirSync(path.join(out, 'daily_basic')).filter((name) => name.includes('.tmp-')), []);
  const h = stub([ok()]);
  const second = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(second.status, 'COMPLETE'); assert.strictEqual(h.calls.length, 0);
  const records = fs.readFileSync(path.join(out, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(records.some((record) => record.kind === 'CALL' && record.status === 'RECOVERED_FILE' && /^[a-f0-9]{64}$/.test(record.sha256)));
});
