'use strict';
/**
 * 独立审计 20261130 findings_L_frontend（工作计划行 l-f11-tech-details，F11 的 QRP 一半）：
 *   L13：QRP 研究工作台五个顶层页（策略总览、研究与对比、前向观察、往返与采用、数据与运行状态）的主内容
 *        不出现工程标识（hash 式 ID、NAME@vN、…_V<n> 规则名、FREEZE_<n> §、64 位 hex、多段大写下划线代号）；
 *        这些收进折叠的「技术详情」（<details>）。
 *   L14：页面上的百分比只经一个格式函数（pct），带符号的写法是它的选项，没有第二个百分比函数。
 * 页面脚本在没有 DOM 的 vm 里运行（同 research_web_l_f7_f12.test.js）。
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const loop = require('../services/runtime-research-loop');
const workspace = require('../services/research-workspace');
const k3 = require('../services/baseline-evaluation');
const al = require('../services/alert-ledger');

const CASE = k3.CASE_REF;
const STRATEGY = k3.STRATEGY_REF;
const PAGE = fs.readFileSync(path.join(__dirname, '..', 'apps', 'research-web', 'index.html'), 'utf8');
const SCRIPT = PAGE.slice(PAGE.indexOf('<script>') + 8, PAGE.lastIndexOf('</script>'));
const AL5 = path.join(__dirname, 'fixtures', 'alert-ledger', 'al5-v1');
const AL5_FRESH = JSON.parse(fs.readFileSync(path.join(AL5, 'expected.json'), 'utf8')).cases.find((c) => c.name === 'all_resolved_fresh_none_open');
const ALERTS_FRESH = al.readLedgerFiles({ ledger: path.join(AL5, AL5_FRESH.input.ledger), heartbeat: path.join(AL5, AL5_FRESH.input.heartbeat) }, {
  now: AL5_FRESH.input.now, staleLimitMinutes: AL5_FRESH.input.stale_limit_minutes, historyDays: AL5_FRESH.input.history_days, expectedProducers: AL5_FRESH.input.expected_producers,
});

loop.openCase({
  case_id: CASE, strategy_ref: STRATEGY, market: 'US_EQUITY',
  runtime_lane: { source_ref: 'SMARTFLOW:US_V5_SCAN_RECORD_V2', source_hash: 'a'.repeat(64), version_ref: 'US_V5@2382c2d1', as_of: '2026-10-23T20:00:00Z', mode: 'PAPER', real_order: 0 },
  baseline: {
    baseline_id: 'BASELINE-L-F11-TEST', strategy_ref: 'US_V5_ETF_6000USD', market: 'US_EQUITY', version_ref: 'US_V5_ETF_6000USD@frozen-old',
    source_ref: 'SMARTFLOW:SIGNED_RESEARCH:US_V5_ETF_6000USD', source_hash: 'b'.repeat(64), expected_baseline: { primary_metric: 'NET_ACCOUNT_RETURN', state: 'UNKNOWN' },
    frozen_at: '2026-10-24T20:01:00Z',
  },
  cycle_context: { state: 'RESEARCH_ONLY', source_ref: null, source_hash: null },
  data_quality: { status: 'VALID', as_of: '2026-10-23', known_at: '2026-10-24T20:00:00Z', source_refs: ['SMARTFLOW:US_V5_SCAN_RECORD_V2'], freshness: { state: 'CURRENT', age_seconds: 0 } },
  isolation: { research_can_order: false, research_can_activate: false, research_can_write_runtime: false },
  opened_at: '2026-10-24T20:02:00Z',
});

function runPage(hash, model) {
  const elements = {};
  const element = (id) => elements[id] || (elements[id] = {
    id, innerHTML: '', textContent: '', addEventListener() {}, querySelector() { return null; }, focus() {}, scrollIntoView() {},
  });
  const location = { hash };
  const history = { replaceState(state, title, url) { location.hash = String(url).replace(/^[^#]*/, ''); } };
  const sandbox = {
    document: { getElementById: element, title: '' }, location, history,
    window: { addEventListener() {}, history },
    // #strategies 另读 /api/alerts（#234）：给它告警台账夹具 AL5 的 all_resolved_fresh_none_open 视图（FRESH、无未解除告警），只查工作区本身的标识
    fetch: async (url) => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(String(url).startsWith('/api/alerts') ? ALERTS_FRESH : model)) }),
    requestAnimationFrame() {}, URLSearchParams, Intl, encodeURIComponent, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT, sandbox);
  return elements;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

/** 去掉所有 <details>（含嵌套）后剩下的就是「主内容」。 */
function mainContent(html) {
  let out = html;
  for (let guard = 0; guard < 50 && /<details/.test(out); guard += 1) {
    out = out.replace(/<details[^>]*>(?:(?!<details)[\s\S])*?<\/details>/g, '');
  }
  return out;
}
/** 用户看得见的文字：去掉标签与属性（href、data-* 里的引用不算显示），还原实体。 */
const visibleText = (html) => html.replace(/<[^>]*>/g, ' ')
  .replace(/&(amp|lt|gt|quot|#39);/g, (m, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[k]));

const IDENTIFIERS = [
  ['hash 式 ID（如 DQ-RQK-6fe608…）', /\b[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9a-f]{6,}/g],
  ['NAME@vN', /[A-Za-z0-9_.]+@v?\d/g],
  ['…_V<n> 规则名', /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+_V\d+\b/g],
  ['FREEZE_<n> §', /FREEZE_\d+\s*§/g],
  ['64 位 hex', /\b[0-9a-f]{64}\b/g],
  ['多段大写下划线代号', /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){2,}\b/g],
];
function leaks(text) {
  const found = [];
  for (const [name, pattern] of IDENTIFIERS) {
    for (const m of text.matchAll(pattern)) found.push(`${name}: ${m[0]}  …${text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30).replace(/\s+/g, ' ')}…`);
  }
  return found;
}

const TOP = ['strategies', 'experiments', 'shadow', 'promotion', 'runtime-status'];

for (const route of TOP) {
  test(`F11（L13）：#${route} 主内容没有工程标识，它们在折叠的技术详情里`, async () => {
    const model = await workspace.readModel({ strategyRef: STRATEGY });
    const elements = runPage(`#${route}${route === 'runtime-status' ? `?strategy=${STRATEGY}` : ''}`, model);
    await settle();
    const html = elements.workspace.innerHTML;
    assert.ok(html.length > 500, `#${route} 没有渲染`);
    const shown = [html, (elements['context-picker'] || {}).innerHTML || '']
      .map((part) => visibleText(mainContent(part))).join('\n')
      + `\n${(elements['context-title'] || {}).textContent || ''}\n${(elements['context-subtitle'] || {}).textContent || ''}`;
    const found = leaks(shown);
    assert.deepEqual(found, [], `#${route} 主内容里的工程标识：\n${found.join('\n')}`);
  });
}

test('F11（L13）：策略总览卡片的现行规则只显示规则内容，规则代号与版本、簿代号、运行位置收进技术详情', async () => {
  const model = await workspace.readModel();
  const elements = runPage('#strategies', model);
  await settle();
  const html = elements.workspace.innerHTML;
  const cards = model.views.strategies.overview.parents.flatMap((parent) => parent.modules || []).filter((card) => card.rule_zh);
  assert.ok(cards.length > 0, '没有带现行规则的研究模块卡');
  const main = mainContent(html);
  for (const card of cards) {
    if (card.book_ref) assert.ok(!visibleText(main).includes(card.book_ref), `${card.module_ref} 的簿代号 ${card.book_ref} 在主内容里`);
    assert.ok(html.includes(`<code>${card.book_ref}</code>`), `${card.module_ref} 的簿代号不在技术详情里`);
  }
  // 登记里与正文分开写的工程标识（冻结页条款、臂代号、账本代号）没有丢，只在技术详情里
  const parents = model.views.strategies.overview.parents;
  const refs = parents.flatMap((parent) => [...(parent.refs || []), ...(parent.in_progress || []).flatMap((item) => item.refs || []),
    ...(parent.modules || []).flatMap((card) => [...(card.research.refs || []), ...card.research.in_progress.flatMap((item) => item.refs || [])])]);
  assert.ok(refs.length >= 3, `refs 只有 ${refs.length} 条`);
  for (const ref of refs) {
    assert.ok(html.includes(`<dt>${ref.label_zh}</dt><dd><code>${ref.value}</code></dd>`), `${ref.value} 不在技术详情里`);
    assert.ok(!visibleText(main).includes(ref.value), `${ref.value} 在主内容里`);
  }
  const hk = model.views.shadow.hk_items;
  if (hk.length) {
    const shadow = runPage('#shadow', model);
    await settle();
    const shadowHtml = shadow.workspace.innerHTML;
    for (const item of hk) assert.ok(!visibleText(mainContent(shadowHtml)).includes(item.location), `HK 运行位置 ${item.location} 在主内容里`);
  }
});

test('F11（L14）：页面只有一个百分比格式函数 pct；带符号写法是它的选项', () => {
  // 乘 100 只出现在 pct 里
  const times100 = SCRIPT.match(/\*\s*100\b/g) || [];
  assert.equal(times100.length, 1, `乘 100 出现 ${times100.length} 次`);
  assert.match(SCRIPT, /const pct=\(value,digits=1,sign='plain',unit='%'\)=>/);
  // 拼出「…%」的模板只出现在 pct 里
  const percentTemplates = SCRIPT.match(/\}%`/g) || [];
  assert.equal(percentTemplates.length, 0, '百分号由 pct 的 unit 参数给出，不在模板里另拼');
  // 没有第二个百分比函数
  assert.doesNotMatch(SCRIPT, /\bpct[A-Z]\w*\s*[=(]/);
  assert.doesNotMatch(SCRIPT, /signed\([^,()]+,\(\w\)=>pct\(/, '带符号的百分比用 pct(value,digits,\'signed\')，不经 signed() 包一层');

  const pct = vm.runInNewContext(`${SCRIPT.match(/const pct=[^\n]*?;\n/)[0]}pct`, {});
  assert.equal(pct(0.0123), '1.2%');
  assert.equal(pct(-0.0123, 2), '-1.23%');
  assert.equal(pct(-0.0123, 1, 'minus'), '−1.2%');
  assert.equal(pct(0.0123, 1, 'minus'), '1.2%');
  assert.equal(pct(0.0123, 1, 'signed'), '+1.2%');
  assert.equal(pct(-0.0123, 2, 'signed'), '−1.23%');
  assert.equal(pct(0, 1, 'signed'), '+0.0%');
  assert.equal(pct(0.0123, 1, 'signed', ' 个百分点'), '+1.2 个百分点');
  assert.equal(pct(null), '未知');
  assert.equal(pct(Number.NaN, 1, 'signed'), '未知');
});
