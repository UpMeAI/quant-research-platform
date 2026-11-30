'use strict';
/**
 * 独立审计 20261130 findings_L_frontend（工作计划行 l-f7-naming、l-f12-qrp-skeleton）：
 *   F7 （L9）：「数据与运行状态」页不再出现 V8.1 的 M0–M5；里程碑改为引用计划看板的 M1–M13（只给链接，不在页面写状态）。
 *   F12（L15）：首屏是加载骨架而不是「正在读取…」；切换标签时页面标题在同一个 tick 更新；
 *              数据页没有指定策略时默认选中第一条策略。
 * 页面脚本在没有 DOM 的 vm 里运行（同 research_web_render.test.js）。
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

const CASE = k3.CASE_REF;
const STRATEGY = k3.STRATEGY_REF;
const DASHBOARD_URL = 'https://claude.ai/artifact/FRVxVeJhb9f1aVgPAcCePB';
const PAGE = fs.readFileSync(path.join(__dirname, '..', 'apps', 'research-web', 'index.html'), 'utf8');
const SCRIPT = PAGE.slice(PAGE.indexOf('<script>') + 8, PAGE.lastIndexOf('</script>'));

loop.openCase({
  case_id: CASE, strategy_ref: STRATEGY, market: 'US_EQUITY',
  runtime_lane: { source_ref: 'SMARTFLOW:US_V5_SCAN_RECORD_V2', source_hash: 'a'.repeat(64), version_ref: 'US_V5@2382c2d1', as_of: '2026-10-23T20:00:00Z', mode: 'PAPER', real_order: 0 },
  baseline: {
    baseline_id: 'BASELINE-L-F7-F12-TEST', strategy_ref: 'US_V5_ETF_6000USD', market: 'US_EQUITY', version_ref: 'US_V5_ETF_6000USD@frozen-old',
    source_ref: 'SMARTFLOW:SIGNED_RESEARCH:US_V5_ETF_6000USD', source_hash: 'b'.repeat(64), expected_baseline: { primary_metric: 'NET_ACCOUNT_RETURN', state: 'UNKNOWN' },
    frozen_at: '2026-10-24T20:01:00Z',
  },
  cycle_context: { state: 'RESEARCH_ONLY', source_ref: null, source_hash: null },
  data_quality: { status: 'VALID', as_of: '2026-10-23', known_at: '2026-10-24T20:00:00Z', source_refs: ['SMARTFLOW:US_V5_SCAN_RECORD_V2'], freshness: { state: 'CURRENT', age_seconds: 0 } },
  isolation: { research_can_order: false, research_can_activate: false, research_can_write_runtime: false },
  opened_at: '2026-10-24T20:02:00Z',
});

/**
 * 在 vm 里运行页面脚本。fetchImpl 收到请求 URL；返回 null 表示这次请求一直挂起（模拟慢接口）。
 * 返回页面元素、document、捕获的 hashchange 监听器和请求记录。
 */
function runPage(hash, fetchImpl) {
  const elements = {};
  const element = (id) => elements[id] || (elements[id] = {
    id, innerHTML: '', textContent: '', addEventListener() {}, querySelector() { return null; }, focus() {}, scrollIntoView() {},
  });
  const listeners = {};
  const requests = [];
  const location = { hash };
  const history = { replaceState(state, title, url) { location.hash = String(url).replace(/^[^#]*/, ''); } };
  const document = { getElementById: element, title: '' };
  const sandbox = {
    document, location, history,
    window: { addEventListener(name, fn) { listeners[name] = fn; }, history },
    fetch: (url) => {
      requests.push(url);
      const model = fetchImpl(url);
      if (model === null) return new Promise(() => {});
      return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(model)) });
    },
    requestAnimationFrame() {}, URLSearchParams, Intl, encodeURIComponent, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT, sandbox);
  return { elements, document, listeners, requests, location };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
/** 去掉指向计划看板（M1–M13）的引用，剩下的部分不得出现 V8.1 的 M0–M5。 */
const withoutDashboardRef = (html) => html.replace(/<a [^>]*href="https:\/\/claude\.ai\/artifact\/FRVxVeJhb9f1aVgPAcCePB"[^>]*>[\s\S]*?<\/a>/g, '');
const V81_STAGE = /\bM[0-5]\b/;

test('F7：数据与运行状态页没有 V8.1 的 M0–M5，改为链接计划看板 M1–M13，页面不写里程碑状态', async () => {
  const model = await workspace.readModel({ strategyRef: STRATEGY });
  // 生产者仍有 V8.1 阶段数据（不改生产者合同）；页面只是不再展示
  assert.ok(model.views['runtime-status'].milestones.length > 0);
  const page = runPage(`#runtime-status?strategy=${STRATEGY}`, () => model);
  await settle();
  const html = page.elements.workspace.innerHTML;
  assert.match(html, /所选策略的实际输入/);
  assert.ok(html.includes(`href="${DASHBOARD_URL}"`), '数据页要链接计划看板');
  const rest = withoutDashboardRef(html);
  assert.doesNotMatch(rest, V81_STAGE);
  assert.doesNotMatch(rest, /V8\.1|平台级|产品阶段证据|产品里程碑/);
  assert.doesNotMatch(rest, /尚未验证|本轮不做|NOT_VERIFIED|OUT_OF_SCOPE/);
  assert.doesNotMatch(page.elements['context-title'].textContent + page.elements['context-subtitle'].textContent, V81_STAGE);
});

test('F7：诊断输入不可用时，数据页的缺口与说明也不写 M0–M5（生产者文案）', async () => {
  const diagnostic = { state: 'UNAVAILABLE', case_ref: CASE, strategy_ref: STRATEGY, reason_code: 'PACKAGE_MISSING' };
  const model = await workspace.readModel({ strategyRef: STRATEGY, diagnostic });
  const status = model.views['runtime-status'];
  assert.ok(status.blockers.some((item) => item.key === 'm1_diagnostic_package'));
  for (const item of status.blockers) assert.doesNotMatch(`${item.label} ${item.impact} ${item.next}`, V81_STAGE);
  assert.doesNotMatch(`${status.answer} ${status.next_step}`, V81_STAGE);
  const page = runPage(`#runtime-status?strategy=${STRATEGY}`, () => model);
  await settle();
  assert.doesNotMatch(withoutDashboardRef(page.elements.workspace.innerHTML), V81_STAGE);
});

test('F12：首屏是加载骨架，不是「正在读取…」文字', async () => {
  const main = PAGE.slice(PAGE.indexOf('<main'), PAGE.indexOf('</main>'));
  assert.match(main, /class="skeleton/);
  assert.match(main, /aria-busy="true"/);
  assert.doesNotMatch(PAGE, /正在读取/);
  // 慢接口：脚本发出请求后、数据回来之前，工作区与页头都是骨架
  const page = runPage('#strategies', () => null);
  await settle();
  assert.match(page.elements.workspace.innerHTML, /class="skeleton/);
  assert.doesNotMatch(page.elements.workspace.innerHTML, /正在读取/);
  // 页头骨架是静态 HTML（数据回来之前脚本不碰页头），由上面的 PAGE 断言覆盖
  assert.match(PAGE, /<h2 id="context-title"><span class="skeleton skeleton-line"/);
  assert.equal(page.elements['context-title'], undefined);
});

test('F12：切换标签时页面标题在同一个 tick 更新，不等数据返回', async () => {
  const model = await workspace.readModel({ strategyRef: STRATEGY });
  const label = (route) => model.navigation.find((item) => item.route === route).label;
  let calls = 0;
  const page = runPage('#strategies', () => (calls++ === 0 ? model : null));
  await settle();
  assert.equal(page.document.title, `${label('strategies')} · Research 研究工作台`);
  // 换到另一条策略的数据页：要重新读取（第二次请求挂起），标题仍须立刻是新标签
  page.location.hash = '#runtime-status?strategy=ANOTHER_STRATEGY_REF';
  page.listeners.hashchange();
  assert.equal(page.document.title, `${label('runtime-status')} · Research 研究工作台`);
  // 不需要重新读取的切换同样同步
  page.location.hash = '#promotion';
  page.listeners.hashchange();
  assert.equal(page.document.title, `${label('promotion')} · Research 研究工作台`);
});

test('F12：数据页没有指定策略时默认选中第一条策略（按生产者给的顺序），并读取它的数据', async () => {
  const base = await workspace.readModel({ strategyRef: STRATEGY });
  const options = [
    { strategy_ref: 'FIRST_STRATEGY_REF', market_label: '美股', strategy_label: '第一条' },
    { strategy_ref: 'SECOND_STRATEGY_REF', market_label: '加密', strategy_label: '第二条' },
  ];
  // 模拟生产者：没有 strategy_ref 时不选中任何选项（审计看到的状态）；有 strategy_ref 时选中它
  const producer = (url) => {
    const ref = new URLSearchParams(String(url).split('?')[1] || '').get('strategy_ref');
    const model = JSON.parse(JSON.stringify(base));
    model.context.options = options.map((item) => ({ ...item, selected: item.strategy_ref === ref }));
    model.context.selected_strategy_ref = ref || 'NOT_IN_OPTIONS';
    return model;
  };
  const page = runPage('#runtime-status', producer);
  await settle();
  assert.deepEqual(page.requests, ['/api/workspace', '/api/workspace?strategy_ref=FIRST_STRATEGY_REF']);
  assert.equal(page.location.hash, '#runtime-status?strategy=FIRST_STRATEGY_REF');
  assert.match(page.elements['context-picker'].innerHTML, /<option value="FIRST_STRATEGY_REF" selected>/);

  // 从别的标签点进数据页（链接不带策略）：同样落到第一条
  const other = runPage('#strategies', producer);
  await settle();
  other.location.hash = '#runtime-status';
  other.listeners.hashchange();
  await settle();
  assert.equal(other.requests.at(-1), '/api/workspace?strategy_ref=FIRST_STRATEGY_REF');
  assert.equal(other.location.hash, '#runtime-status?strategy=FIRST_STRATEGY_REF');

  // 显式指定的策略不被改写
  const explicit = runPage('#runtime-status?strategy=SECOND_STRATEGY_REF', producer);
  await settle();
  assert.deepEqual(explicit.requests, ['/api/workspace?strategy_ref=SECOND_STRATEGY_REF']);
});
