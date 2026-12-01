'use strict';
/**
 * QRP #strategies alerts (REQUIREMENT_ALERTS_ON_PAGES_V1 sha256 35c108d6; design §3 监控, §0.1).
 * Row al-qrp-strategies: AL4, AL5 (QRP side), AL6, AL7 (display), AL8, AL9.
 *
 *   - GET /api/alerts returns the alert-ledger reader view unchanged (AL1: the page never recomputes);
 *   - the #strategies page shows, for every case of tests/fixtures/alert-ledger/al5-v1, exactly the
 *     consumer ids and states (AL5), OPEN alerts on the affected strategy rows plus a list of alerts
 *     not tied to any strategy row (AL4), RESOLVED history (AL7);
 *   - "no open alerts" only when can_say_none is true; STALE says 「告警源 N 分钟未更新」, DEGRADED and
 *     UNREADABLE say so explicitly (AL6);
 *   - follow-up (plan-coord ruling, 整体思路 §0 「告警源读不到或过期时，页面要明说」): the UNREADABLE / DEGRADED /
 *     never-stamped STALE banner states the reason in plain Chinese in the main content; the raw reason code
 *     appears only inside the collapsed 技术详情 of the alerts panel;
 *   - read-only: no write route, no ledger writer call (AL8).
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const al = require('../services/alert-ledger');
const workspace = require('../services/research-workspace');
const api = require('../apps/research-api');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures', 'alert-ledger', 'al5-v1');
const EXPECTED = JSON.parse(fs.readFileSync(path.join(FIX, 'expected.json'), 'utf8'));
const PAGE = fs.readFileSync(path.join(ROOT, 'apps', 'research-web', 'index.html'), 'utf8');
const SCRIPT = PAGE.slice(PAGE.indexOf('<script>') + 8, PAGE.lastIndexOf('</script>'));
const API_SOURCE = fs.readFileSync(path.join(ROOT, 'apps', 'research-api', 'index.js'), 'utf8');
const NONE_TEXT = '暂无未解除告警';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-al-page-'));
const casePaths = (c) => ({ ledger: path.join(FIX, c.input.ledger), heartbeat: path.join(FIX, c.input.heartbeat) });
const caseEnv = (c) => ({
  QRP_ALERT_STALE_LIMIT_MINUTES: String(c.input.stale_limit_minutes),
  QRP_ALERT_HISTORY_DAYS: String(c.input.history_days),
  ...(c.input.expected_producers ? { QRP_ALERT_EXPECTED_PRODUCERS: c.input.expected_producers.join(',') } : {}),
});
const libView = (c) => al.readLedgerFiles(casePaths(c), {
  now: c.input.now, staleLimitMinutes: c.input.stale_limit_minutes, historyDays: c.input.history_days,
  expectedProducers: c.input.expected_producers,
});

/** Runs the page script itself in a DOM-less vm on #strategies; /api/alerts gets `alerts`, everything else the workspace model. */
async function renderStrategies(model, alerts) {
  const elements = {};
  const element = (id) => elements[id] || (elements[id] = {
    id, innerHTML: '', textContent: '', addEventListener() {}, querySelector() { return null; }, focus() {}, scrollIntoView() {},
  });
  const calls = [];
  const sandbox = {
    document: { getElementById: element, title: '' }, location: { hash: '#strategies' }, window: { addEventListener() {} },
    fetch: async (url, init) => {
      calls.push([String(url), init && init.method ? init.method : 'GET']);
      if (String(url).startsWith('/api/alerts')) {
        if (alerts instanceof Error) throw alerts;
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(alerts)) };
      }
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(model)) };
    },
    requestAnimationFrame() {}, URLSearchParams, Intl, encodeURIComponent, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT, sandbox);
  await new Promise((resolve) => setTimeout(resolve, 40));
  return { html: elements.workspace.innerHTML, calls };
}

const uniq = (xs) => [...new Set(xs)];
const openIdsShown = (html) => uniq([...html.matchAll(/data-alert-open="([^"]+)"/g)].map((m) => m[1]));
const historyShown = (html) => [...html.matchAll(/data-alert-history="([^"|]+)\|([^"|]+)\|([^"|]+)"/g)].map((m) => [m[1], m[2], m[3]]);
const statusShown = (html) => [...html.matchAll(/data-alert-status="([A-Z]+)"/g)].map((m) => m[1]);
/** Card and parent-strip alert blocks: [{refs, ids}] in page order. */
const attachedBlocks = (html) => [...html.matchAll(/<div class="card-alerts" data-alerts-for="([^"]*)">([\s\S]*?)<\/div><!--card-alerts-->/g)]
  .map((m) => ({ refs: m[1].split(' ').filter(Boolean), ids: openIdsShown(m[2]) }));
const unattachedIds = (html) => {
  const m = /<section class="alerts-unattached"[^>]*>([\s\S]*?)<\/section><!--alerts-unattached-->/.exec(html);
  return m ? openIdsShown(m[1]) : [];
};
/** The alerts panel, its main content (everything outside <details>) and its collapsed 技术详情. */
const alertsPanelHtml = (html) => { const m = /<section class="alerts-panel"[\s\S]*?<!--alerts-panel-->/.exec(html); return m ? m[0] : ''; };
const outsideDetails = (html) => html.replace(/<details[\s\S]*?<\/details>/g, '');
const techDetails = (html) => [...html.matchAll(/<details class="technical"><summary>技术详情<\/summary>([\s\S]*?)<\/details>/g)].map((m) => m[1]).join('\n');
/** Plain-Chinese reason expected for every reader / page reason code (fixed here, not read from the page). */
const REASON_ZH = {
  LEDGER_MISSING: '告警账本文件不存在',
  LEDGER_READ_ERROR: '告警账本文件读取出错',
  HEARTBEAT_MISSING: '告警心跳文件不存在',
  HEARTBEAT_READ_ERROR: '告警心跳文件读取出错',
  ALERT_VIEW_UNRECOGNISED: '告警接口返回的内容无法识别',
  ALERT_API_ERROR: '告警接口返回了错误',
  ALERT_API_HTTP: '告警接口请求失败',
  ALERT_API_UNREACHABLE: '连不上告警接口',
  NO_STAMP_FOR_PRODUCER: '有应当写心跳的告警程序从未写过心跳',
  NO_STAMPS: '心跳文件里还没有任何告警程序写过心跳',
  STALE_OVER_LIMIT: '告警程序超过时限没有写心跳',
  LEDGER_MALFORMED_LINES: '告警账本里有无法解析的损坏行',
};
const reasonZh = (reason) => (String(reason).startsWith('ALERT_API_HTTP_') ? REASON_ZH.ALERT_API_HTTP : REASON_ZH[String(reason).split(':')[0]]);
/** The raw code sits only in the alerts panel's 技术详情; with `plain`, the Chinese reason is in the panel's main content. */
function assertReasonShown(html, reason, label, plain = true) {
  const panel = alertsPanelHtml(html);
  assert.ok(panel, `${label}: alerts panel present`);
  assert.ok(techDetails(panel).includes(reason), `${label}: code ${reason} inside 技术详情`);
  assert.ok(!outsideDetails(html).includes(reason), `${label}: code ${reason} not in the main content`);
  if (plain) {
    const zh = reasonZh(reason);
    assert.ok(zh, `${label}: the test table knows ${reason}`);
    assert.ok(outsideDetails(panel).includes(zh), `${label}: 「${zh}」 in the main content`);
  }
}
/** Every strategy ref the overview renders as a row (cards and split parents). */
function pageRefs(model) {
  const ov = model.views.strategies.overview;
  const refs = new Set();
  for (const s of ov.sections) for (const c of s.cards) { if (c.strategy_ref) refs.add(c.strategy_ref); if (c.module_ref) refs.add(c.module_ref); }
  for (const p of ov.parents.filter((x) => x.split)) refs.add(p.strategy_ref);
  return refs;
}

async function get(server, p, method = 'GET') {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: p, method, agent: false }, (res) => {
        let body = ''; res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject); req.end();
    });
  } finally { server.close(); }
}

// ---------------- API (AL1 / AL5 / AL8) ----------------

test('AL5 fixture: the al5-v1 snapshot from the ledger library, every case present (incl. DEGRADED and DEGRADED+STALE)', () => {
  assert.equal(EXPECTED.fixture, 'al5-v1');
  assert.equal(EXPECTED.cases.length, 12); for (const name of ['fresh', 'stale', 'expected_producer_never_stamped', 'heartbeat_no_stamps', 'heartbeat_no_stamps_expected_producers', 'corrupt_line', 'corrupt_line_and_stale', 'ledger_missing', 'heartbeat_missing']) assert.ok(EXPECTED.cases.some((c) => c.name === name), name);
});

test('AL1/AL5: alertsView returns the library reader view unchanged for every fixture case', () => {
  for (const c of EXPECTED.cases) {
    const view = api.alertsView({ paths: casePaths(c), now: c.input.now, env: caseEnv(c) });
    assert.deepEqual(view, libView(c), c.name);
    assert.deepEqual(al.consumerView(view), c.consumer, c.name);
  }
});

test('AL1: GET /api/alerts serves the reader view of QRP_ALERT_LEDGER_DIR unchanged; missing ledger is UNREADABLE, not empty', async () => {
  const saved = { ...process.env };
  try {
    const dir = tmpDir();
    delete process.env.QRP_ALERT_EXPECTED_PRODUCERS;
    delete process.env.QRP_ALERT_STALE_LIMIT_MINUTES;
    delete process.env.QRP_ALERT_HISTORY_DAYS;
    process.env.QRP_ALERT_LEDGER_DIR = dir;
    const missing = await get(api.createServer({ researchToken: null }), '/api/alerts');
    assert.equal(missing.status, 200);
    assert.equal(missing.body.status, 'UNREADABLE');
    assert.equal(missing.body.reason, 'LEDGER_MISSING');
    assert.equal(missing.body.can_say_none, false);
    assert.equal(missing.body.open, null);

    al.fire(dir, {
      check: 'data.export_late', subject: 'v6.post_close_export', class: 'data', severity: 'warning', market: 'CN_A',
      affected: { kind: 'book', ids: ['CN_STOCK_BOOK'] }, title: 'V6 post-close export is late', evidence: 'v6/runs/x/export.json',
    }, { producer: 'freshness-sweep' });
    al.stamp(dir, { producer: 'freshness-sweep' });
    const res = await get(api.createServer({ researchToken: null }), '/api/alerts?now=2000-01-01T00:00:00.000Z');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'FRESH');
    assert.notEqual(res.body.read_at, '2000-01-01T00:00:00.000Z', 'the query string cannot move the reader clock');
    assert.deepEqual(res.body, JSON.parse(JSON.stringify(al.readLedger(dir, { now: res.body.read_at }))));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('AL8: /api/alerts has no write path and research-api never calls a ledger writer', async () => {
  const post = await get(api.createServer({ researchToken: null }), '/api/alerts', 'POST');
  assert.equal(post.status, 405);
  assert.doesNotMatch(API_SOURCE, /alertLedger\.(fire|resolve|reconcile|stamp)\b/);
  assert.doesNotMatch(SCRIPT, /method\s*:\s*['"](POST|PUT|PATCH|DELETE)/i);
});

// ---------------- page (AL4 / AL5 / AL6 / AL7) ----------------

test('AL4/AL5/AL6/AL7: #strategies shows exactly the fixture consumer ids and states for every fixture case', async () => {
  const model = await workspace.readModel();
  assert.equal(model.strategy_directory.state, 'AVAILABLE');
  const refs = pageRefs(model);
  for (const c of EXPECTED.cases) {
    const view = libView(c);
    const { html } = await renderStrategies(model, view);
    const consumer = c.consumer;
    assert.deepEqual(statusShown(html), [consumer.status], `${c.name}: one status marker`);

    if (consumer.status === 'UNREADABLE') {
      assert.deepEqual(openIdsShown(html), [], c.name);
      assert.deepEqual(historyShown(html), [], c.name);
      assert.match(html, /告警源无法读取/, c.name);
      assertReasonShown(html, view.reason, c.name);
    } else {
      // AL5: the same ids and states as the fixture consumer output
      const shown = openIdsShown(html);
      assert.deepEqual([...shown].sort(), consumer.open.map(([id]) => id).sort(), c.name);
      for (const [id, state] of consumer.open) assert.ok(html.includes(`data-alert-open="${id}" data-alert-state="${state}"`), `${c.name}: ${id} ${state}`);
      assert.deepEqual(historyShown(html), consumer.history, `${c.name}: history ids, states and resolved_at, newest first`);

      // AL4: each OPEN alert sits on its strategy rows, or in the "not tied to a strategy row" list, never both, never lost
      const blocks = attachedBlocks(html);
      const unattached = unattachedIds(html);
      for (const rec of view.open) {
        const onPage = rec.affected.kind === 'strategy' ? rec.affected.ids.filter((id) => refs.has(id)) : [];
        const inBlocks = blocks.filter((b) => b.ids.includes(rec.id));
        if (onPage.length) {
          assert.ok(inBlocks.length >= 1 && inBlocks.every((b) => b.refs.some((r) => onPage.includes(r))), `${c.name}: ${rec.id} on its rows`);
          assert.ok(!unattached.includes(rec.id), `${c.name}: ${rec.id} not also unattached`);
        } else {
          assert.equal(inBlocks.length, 0, `${c.name}: ${rec.id} not on a row`);
          assert.ok(unattached.includes(rec.id), `${c.name}: ${rec.id} in the unattached list`);
        }
      }
      // newest first inside the unattached list (same order as the reader)
      assert.deepEqual(unattached, view.open.map((r) => r.id).filter((id) => unattached.includes(id)), c.name);
    }

    // AL6: "no open alerts" only when can_say_none
    assert.equal(html.includes(NONE_TEXT), view.can_say_none === true, `${c.name}: none text iff can_say_none`);
    if (consumer.status === 'STALE') {
      if (view.age_minutes === null) {
        assert.ok(html.includes(`告警源更新时间未知（${reasonZh(view.reason)}）`), `${c.name}: unknown age with its reason in Chinese`);
        assertReasonShown(html, view.reason, c.name);
        assert.doesNotMatch(html, /告警源 (null|undefined|\d+) 分钟/, `${c.name}: never N 分钟 for a null age`);
      } else {
        assert.ok(html.includes(`告警源 ${view.age_minutes} 分钟未更新`), c.name);
        assertReasonShown(html, view.reason, c.name, false);
      }
    }
    if (consumer.status === 'DEGRADED') assertReasonShown(html, view.reason, c.name);
    // al-alert-titles-zh: each alert now carries its own 技术详情 (English title, check code); FRESH still has no reader-reason block
    if (consumer.status === 'FRESH') assert.doesNotMatch(techDetails(alertsPanelHtml(html)), /告警源状态|原因代码/, `${c.name}: no reason block when FRESH`);
    if (view.degraded) {
      assert.ok(html.includes('data-alert-degraded="true"'), `${c.name}: degraded banner`);
      assert.match(html, /告警账本有 \d+ 行损坏/, c.name);
      if (consumer.status === 'STALE') assert.match(html, /分钟未更新|更新时间未知/, `${c.name}: stale banner next to the degraded one`);
    } else assert.ok(!html.includes('data-alert-degraded'), `${c.name}: no degraded banner`);
  }
});

test('AL6: a FRESH, nothing-open ledger says 暂无未解除告警 and the age; STALE with nothing open still never says it', async () => {
  const model = await workspace.readModel();
  const c = EXPECTED.cases.find((x) => x.name === 'all_resolved_fresh_none_open');
  const fresh = await renderStrategies(model, libView(c));
  assert.ok(fresh.html.includes(NONE_TEXT));
  assert.match(fresh.html, /告警源 10 分钟前更新/);
  const staleView = al.readLedgerFiles(casePaths(c), { now: '2026-12-02T06:00:00.000Z', expectedProducers: ['q137', 'freshness-sweep'] });
  assert.equal(staleView.status, 'STALE');
  const stale = await renderStrategies(model, staleView);
  assert.ok(!stale.html.includes(NONE_TEXT));
  assert.ok(stale.html.includes(`告警源 ${staleView.age_minutes} 分钟未更新`));
});

test('AL6: an alerts API failure or an unrecognised payload is shown as unreadable, never as no alerts', async () => {
  const model = await workspace.readModel();
  for (const [alerts, reason] of [[new Error('connect ECONNREFUSED'), 'ALERT_API_UNREACHABLE'], [{ error: 'boom' }, 'ALERT_API_ERROR:boom'], [model, 'ALERT_VIEW_UNRECOGNISED']]) {
    const { html } = await renderStrategies(model, alerts);
    assert.deepEqual(statusShown(html), ['UNREADABLE']);
    assert.match(html, /告警源无法读取/);
    assertReasonShown(html, reason, reason);
    assert.ok(!html.includes(NONE_TEXT));
  }
});

test('AL4: a strategy alert attaches to its row; book, unattached and off-page strategy alerts go to the unattached list', async () => {
  const model = await workspace.readModel();
  const card = model.views.strategies.overview.sections.flatMap((s) => s.cards).find((x) => x.strategy_ref);
  assert.ok(card, 'the overview has at least one strategy card');
  const dir = tmpDir();
  const at = '2026-12-02T03:00:00.000Z';
  const base = { class: 'business', severity: 'critical', market: 'MULTI', title: 't', evidence: 'https://example.invalid/e.json' };
  const onRow = al.fire(dir, { ...base, check: 'business.plan_missing', subject: card.strategy_ref, affected: { kind: 'strategy', ids: [card.strategy_ref] } }, { producer: 'q137', at }).id;
  const book = al.fire(dir, { ...base, check: 'data.export_late', subject: 'book', affected: { kind: 'book', ids: ['CN_STOCK_BOOK'] } }, { producer: 'q137', at }).id;
  const offPage = al.fire(dir, { ...base, check: 'business.plan_missing', subject: 'gone', affected: { kind: 'strategy', ids: ['NOT_ON_THIS_PAGE_1'] } }, { producer: 'q137', at }).id;
  al.stamp(dir, { producer: 'q137', at });
  const view = al.readLedger(dir, { now: '2026-12-02T03:05:00.000Z' });
  const { html } = await renderStrategies(model, view);
  const blocks = attachedBlocks(html);
  assert.ok(blocks.some((b) => b.refs.includes(card.strategy_ref) && b.ids.includes(onRow)));
  assert.deepEqual(blocks.flatMap((b) => b.ids).filter((id) => id !== onRow), []);
  assert.deepEqual(unattachedIds(html).sort(), [book, offPage].sort());
  assert.ok(html.includes('href="https://example.invalid/e.json"'), 'evidence URL is a link');
  assert.match(html, /CN_STOCK_BOOK/);
  assert.match(html, /NOT_ON_THIS_PAGE_1/);
});

test('AL8: the page only reads: one GET of /api/alerts next to /api/workspace', async () => {
  const model = await workspace.readModel();
  const { calls } = await renderStrategies(model, libView(EXPECTED.cases[0]));
  assert.ok(calls.some(([u, m]) => u.startsWith('/api/alerts') && m === 'GET'));
  assert.ok(calls.every(([, m]) => m === 'GET'));
});

test('AL6: STALE with age_minutes null (never-stamped producer) says 告警源更新时间未知 and the reason, never "N 分钟"', async () => {
  const model = await workspace.readModel();
  const fresh = libView(EXPECTED.cases.find((x) => x.name === 'fresh'));
  for (const reason of ['NO_STAMP_FOR_PRODUCER:v6-run-checks', 'NO_STAMPS']) {
    const view = { ...fresh, status: 'STALE', reason, age_minutes: null, can_say_none: false };
    const { html } = await renderStrategies(model, view);
    assert.deepEqual(statusShown(html), ['STALE']);
    assert.ok(html.includes(`告警源更新时间未知（${reasonZh(reason)}）`));
    assertReasonShown(html, reason, reason);
    assert.doesNotMatch(html, /告警源 (null|undefined|\d+) 分钟/);
    assert.ok(!html.includes(NONE_TEXT));
    assert.deepEqual(openIdsShown(html).sort(), fresh.open.map((r) => r.id).sort());
  }
});

test('AL6: the degraded block shows its first bad line (firstBadLine) and heartbeat bad lines next to the status banner', async () => {
  const model = await workspace.readModel();
  const fresh = libView(EXPECTED.cases.find((x) => x.name === 'fresh'));
  const view = { ...fresh, status: 'DEGRADED', reason: 'LEDGER_MALFORMED_LINES', can_say_none: false,
    degraded: { badLines: 2, firstBadLine: 7, lastGoodAt: '2026-12-02T03:57:00.000Z', heartbeatBadLines: 1 } };
  const { html } = await renderStrategies(model, view);
  assert.deepEqual(statusShown(html), ['DEGRADED']);
  assert.match(html, /告警账本有 2 行损坏，自第 7 行起/);
  assert.match(html, /心跳文件有 1 行损坏/);
  assert.ok(!html.includes(NONE_TEXT));
  assertReasonShown(html, 'LEDGER_MALFORMED_LINES', 'degraded');
});
