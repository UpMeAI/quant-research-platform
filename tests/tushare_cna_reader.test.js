'use strict';
// m3-cna-backfill: M1 A-share (R1-CROWD-FLOW-CN_A) Tushare reader.
// Every test uses a FAKE token file in a temp dir and a stubbed HTTP layer; no network, no real token.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const reader = require('../tools/tushare-cna-reader.js');

const FAKE = 'FAKE-TOKEN-' + 'q7x2z9';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tsr-')); }
function tokenFile(dir, value = FAKE) { const p = path.join(dir, 'tok'); fs.writeFileSync(p, value + '\n', { mode: 0o600 }); return p; }
function ok(fields = ['ts_code'], items = [['000001.SZ']]) { return { status: 200, text: JSON.stringify({ code: 0, msg: '', data: { fields, items } }) }; }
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
  const empty = path.join(d, 'empty'); fs.writeFileSync(empty, '\n');
  await assert.rejects(reader.run({ env: { TUSHARE_TOKEN_FILE: empty }, out: path.join(d, 'o3'), endpoints: ['daily_basic'], dates: DATES, post: h.post, log: () => {}, minIntervalMs: 0 }),
    (e) => e.code === 'TOKEN_FILE_EMPTY');
  assert.strictEqual(h.calls.length, 0);
});

test('token never reaches logs, ledger, data files or error messages, even when the API echoes it', async () => {
  const d = tmp(); const tf = tokenFile(d); const out = path.join(d, 'out'); const L = logs();
  const echo = { status: 200, text: JSON.stringify({ code: 50000, msg: 'bad request token=' + FAKE, data: null }) };
  const h = stub([ok(['ts_code', 'note'], [['000001.SZ', 'x' + FAKE]]), echo]);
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
  const h = stub([ok(), ok(), rate(), ok()]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: eps, dates: DATES, post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(h.calls.length, 3, 'no call after the first RATE_LIMIT');
  assert.strictEqual(r.status, 'STOPPED');
  assert.deepStrictEqual(r.stop, { reason: 'RATE_LIMIT', endpoint: 'moneyflow', trade_date: '20261124', job: 3 });
  const ledger = fs.readFileSync(path.join(out, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const last = ledger[ledger.length - 1];
  assert.strictEqual(last.kind, 'STOP'); assert.strictEqual(last.reason, 'RATE_LIMIT');
  assert.strictEqual(last.endpoint, 'moneyflow'); assert.strictEqual(last.trade_date, '20261124');
  // resume: done jobs are skipped, the stopped job is retried first
  const h2 = stub([ok()]);
  const r2 = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: eps, dates: DATES, post: h2.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r2.status, 'COMPLETE');
  assert.deepStrictEqual(h2.calls.map((c) => [c.body.api_name, c.body.params.trade_date]), [['moneyflow', '20261124'], ['moneyflow', '20261125']]);
  assert.ok(fs.existsSync(path.join(out, 'moneyflow', '20261125.json')));
  const rows = JSON.parse(fs.readFileSync(path.join(out, 'daily_basic', '20261124.json'), 'utf8'));
  assert.deepStrictEqual(rows.fields, ['ts_code']); assert.strictEqual(rows.source, 'TUSHARE');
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
  const h = stub([ok(['ts_code'], [])]);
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
  const full = Array.from({ length: reader.ENDPOINTS.daily_basic }, (_, i) => [`${i}.SZ`]);
  const h = stub([ok(['ts_code'], full), ok(['ts_code'], [['a.SZ'], ['b.SZ']])]);
  const r = await reader.run({ env: { TUSHARE_TOKEN_FILE: tf }, out, endpoints: ['daily_basic'], dates: ['20261124'], post: h.post, log: () => {}, minIntervalMs: 0 });
  assert.strictEqual(r.status, 'COMPLETE');
  assert.deepStrictEqual(h.calls.map((c) => c.body.params.offset), [0, reader.ENDPOINTS.daily_basic]);
  const f = JSON.parse(fs.readFileSync(path.join(out, 'daily_basic', '20261124.json'), 'utf8'));
  assert.strictEqual(f.items.length, reader.ENDPOINTS.daily_basic + 2);
});
