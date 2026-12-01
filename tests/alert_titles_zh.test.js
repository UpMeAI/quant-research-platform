'use strict';
/**
 * al-alert-titles-zh (sweep 947ec62f §2 QRP; plan-coord 2026-12-01 17:04:23 「one source file in one repo, vendored by pinned sha
 * into the other (no hand copy), with a test that both pages read the same sha」; REQUIREMENT_ALERTS_ON_PAGES_V1 35c108d6; 整体思路 §0).
 *
 *   - ONE source: config/alert-titles/ALERT_TITLES_ZH_V1.json (check code → Chinese title), sha256 in its sidecar;
 *   - GET /api/alert-titles serves it with that sha (the desk follow-up vendors the same file by this sha);
 *   - the QRP #strategies alerts (rows on strategies, the unattached list, the history) show the Chinese title in the main content;
 *     the producer's English title and the check code sit only in 技术详情; the panel carries the sha it rendered with;
 *   - unknown code or unreadable table: said in plain Chinese, English still in 技术详情 (never silently English in the main content).
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');

const al = require('../services/alert-ledger');
const workspace = require('../services/research-workspace');
const api = require('../apps/research-api');
const titles = require('../services/alert-titles');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'config', 'alert-titles', 'ALERT_TITLES_ZH_V1.json');
const FIX = path.join(__dirname, 'fixtures', 'alert-ledger', 'al5-v1');
const EXPECTED = JSON.parse(fs.readFileSync(path.join(FIX, 'expected.json'), 'utf8'));
const PAGE = fs.readFileSync(path.join(ROOT, 'apps', 'research-web', 'index.html'), 'utf8');
const SCRIPT = PAGE.slice(PAGE.indexOf('<script>') + 8, PAGE.lastIndexOf('</script>'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const SOURCE_SHA = sha(fs.readFileSync(SOURCE));
const CJK = /[一-鿿]/;

const fresh = EXPECTED.cases.find((c) => c.name === 'fresh');
const freshView = () => al.readLedgerFiles({ ledger: path.join(FIX, fresh.input.ledger), heartbeat: path.join(FIX, fresh.input.heartbeat) }, {
  now: fresh.input.now, staleLimitMinutes: fresh.input.stale_limit_minutes, historyDays: fresh.input.history_days, expectedProducers: fresh.input.expected_producers,
});

async function renderStrategies(model, alerts, titleView) {
  const elements = {};
  const element = (id) => elements[id] || (elements[id] = { id, innerHTML: '', textContent: '', addEventListener() {}, querySelector() { return null; }, focus() {}, scrollIntoView() {} });
  const calls = [];
  const sandbox = {
    document: { getElementById: element, title: '' }, location: { hash: '#strategies' }, window: { addEventListener() {} },
    fetch: async (url, init) => {
      calls.push([String(url), init && init.method ? init.method : 'GET']);
      const u = String(url);
      if (u.startsWith('/api/alert-titles')) {
        if (titleView instanceof Error) throw titleView;
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(titleView)) };
      }
      if (u.startsWith('/api/alerts')) return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(alerts)) };
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(model)) };
    },
    requestAnimationFrame() {}, URLSearchParams, Intl, encodeURIComponent, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT, sandbox);
  await new Promise((resolve) => setTimeout(resolve, 60));
  return { html: elements.workspace.innerHTML, calls };
}
const panelOf = (html) => { const m = /<section class="alerts-panel"[\s\S]*?<!--alerts-panel-->/.exec(html); return m ? m[0] : ''; };
const outside = (html) => html.replace(/<details[\s\S]*?<\/details>/g, '');
const tech = (html) => [...html.matchAll(/<details class="technical"><summary>技术详情<\/summary>([\s\S]*?)<\/details>/g)].map((m) => m[1]).join('\n');
const attached = (html) => [...html.matchAll(/<div class="card-alerts"[\s\S]*?<!--card-alerts-->/g)].map((m) => m[0]).join('\n');
const unattached = (html) => { const m = /<section class="alerts-unattached"[\s\S]*?<!--alerts-unattached-->/.exec(html); return m ? m[0] : ''; };

async function get(server, p) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', agent: false }, (res) => {
        let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject); req.end();
    });
  } finally { server.close(); }
}

test('ALT-1 one source file: sha sidecar matches; every check the QRP producers and the AL5 fixture fire has a Chinese title', () => {
  const side = fs.readFileSync(`${SOURCE}.sha256`, 'utf8').trim().split(/\s+/)[0];
  assert.equal(side, SOURCE_SHA);
  assert.equal(titles.SHA256, SOURCE_SHA);
  const doc = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));
  assert.equal(doc.schema, 'ALERT_TITLES_ZH_V1');
  const fired = new Set(['alert_ledger.malformed', 'data.push_coverage.q137_failed', 'data.push_coverage.q137_unsent', 'data.push_coverage.v6_failed', 'data.push_coverage.source_unreadable']);
  for (const line of fs.readFileSync(path.join(FIX, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean)) { const e = JSON.parse(line); if (e.event === 'OPEN') fired.add(e.check); }
  for (const check of fired) assert.match(titles.titleOf(check) || '', CJK, `${check} has a Chinese title`);
  for (const t of Object.values(doc.titles)) assert.ok(CJK.test(t) && t.length <= 40 && !/[`<>]/.test(t), t);
  assert.equal(titles.titleOf('no.such.check'), null);
  // the desk vendors this file by sha (follow-up row); the service says where and which sha
  assert.deepEqual([titles.view().schema, titles.view().sha256, titles.view().source], ['ALERT_TITLES_ZH_V1', SOURCE_SHA, 'UpMeAI/quant-research-platform:config/alert-titles/ALERT_TITLES_ZH_V1.json']);
});

test('ALT-2 GET /api/alert-titles serves the source with its sha; read-only', async () => {
  const res = await get(api.createServer({ researchToken: null }), '/api/alert-titles');
  assert.equal(res.status, 200);
  assert.equal(res.body.sha256, SOURCE_SHA);
  assert.deepEqual(res.body.titles, JSON.parse(fs.readFileSync(SOURCE, 'utf8')).titles);
});

test('ALT-3 the page reads it: Chinese titles on strategy rows, the unattached list and the history; English and the check code only in 技术详情; panel carries the sha', async () => {
  const model = await workspace.readModel();
  const view = freshView();
  const { html, calls } = await renderStrategies(model, view, titles.view());
  assert.ok(calls.some(([u, m]) => u.startsWith('/api/alert-titles') && m === 'GET'));
  const panel = panelOf(html);
  assert.match(panel, new RegExp(`data-alert-titles-sha="${SOURCE_SHA}"`));
  assert.ok(view.open.length >= 2 && view.history.length >= 1);
  const noTech = (part) => part.replace(/<details class="technical">[\s\S]*?<\/details>/g, '');
  const historyBlock = (/<details class="alert-history">[\s\S]*?<\/ul><\/div><\/details>/.exec(panel) || [''])[0];
  for (const r of [...view.open, ...view.history]) {
    const zh = titles.titleOf(r.check);
    const where = view.open.includes(r) ? outside(html) : noTech(historyBlock);
    assert.ok(where.includes(zh), `${r.check}: 「${zh}」 shown (open: main content; resolved: history list)`);
    assert.ok(!noTech(html).includes(r.title), `${r.check}: English title only inside 技术详情`);
    assert.ok(tech(html).includes(r.title), `${r.check}: English title in 技术详情`);
    assert.ok(tech(html).includes(r.check), `${r.check}: check code in 技术详情`);
  }
  const both = [attached(html), unattached(html)];
  assert.ok(both.every((part) => part && CJK.test(outside(part).replace(/[^一-鿿]/g, ''))), 'both alert lists render');
  for (const r of view.open) {
    const zh = titles.titleOf(r.check);
    assert.ok(both.some((part) => outside(part).includes(zh)), `${r.check} shown in a list with its Chinese title`);
  }
});

test('ALT-4 unknown code and unreadable table are said in plain Chinese; English stays in 技术详情', async () => {
  const model = await workspace.readModel();
  const view = freshView();
  const strange = { ...view, open: view.open.map((r, i) => (i === 0 ? { ...r, check: 'data.brand_new_check' } : r)) };
  const unknown = await renderStrategies(model, strange, titles.view());
  assert.ok(outside(unknown.html).includes('未登记中文标题的告警'));
  assert.ok(!outside(unknown.html).includes(strange.open[0].title));
  assert.ok(tech(unknown.html).includes('data.brand_new_check'));
  const down = await renderStrategies(model, view, new Error('offline'));
  assert.ok(outside(panelOf(down.html)).includes('告警中文标题表读不到'));
  for (const r of view.open) assert.ok(!outside(down.html).includes(r.title) && tech(down.html).includes(r.title), r.check);
  const wrong = await renderStrategies(model, view, { schema: 'SOMETHING_ELSE', titles: {} });
  assert.ok(outside(panelOf(wrong.html)).includes('告警中文标题表读不到'));
});
