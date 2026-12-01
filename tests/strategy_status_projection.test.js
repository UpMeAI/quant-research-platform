'use strict';
/**
 * l-f3-verdict-split（审计 L3 / L5 / L30，修复 F3）：「做」不再把「在模拟盘运行」和「研究结论为做」混成一个标签。
 *   - 唯一生产者 services/research-workspace/strategy-status.js 给两列：runState（运行中 / 收尾 / 关闭）与
 *     researchVerdict（做 / 不做 / 证据不足 / 未研究 · 研究未结论）；
 *   - 策略总览的分组、卡片标签、answer_zh 的计数都读它；页面不自己判断；
 *   - 同一份投影（STRATEGY_STATUS_PROJECTION_V1）交给 desk，两个前端的计数相同。
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const status = require('../services/research-workspace/strategy-status');
const overviewService = require('../services/research-workspace/strategy-overview');

const PAGE = fs.readFileSync(path.join(__dirname, '..', 'apps', 'research-web', 'index.html'), 'utf8');

const lifecycle = (code, group = 'CURRENT') => ({ code, label: code, group, final_delivery_pending: false });
const stage = (extra = {}) => ({ code: 'Q0_LOCKED', has_record: true, headline_zh: 'Q0', steps: [], items: [], counts: { open: 0 }, ...extra });
const strategy = (ref, extra = {}) => ({
  strategy_ref: ref, market_ref: 'CRYPTO', market_label: '加密', name: ref, role: 'PAPER', mode_label: '模拟运行',
  lifecycle: lifecycle('OPEN'), research: {}, research_stage: stage(), ...extra,
});

test('runState：运行事实三态 + 尚未生效 / 状态不明分开，不折叠', () => {
  assert.deepEqual(status.runStateOf(lifecycle('OPEN')), { code: 'RUNNING', label_zh: '运行中' });
  assert.deepEqual(status.runStateOf(lifecycle('OBSERVING')), { code: 'RUNNING', label_zh: '运行中' });
  assert.deepEqual(status.runStateOf(lifecycle('RUN_OFF', 'HISTORY')), { code: 'WINDING_DOWN', label_zh: '收尾' });
  assert.deepEqual(status.runStateOf(lifecycle('CLOSED', 'HISTORY')), { code: 'CLOSED', label_zh: '关闭' });
  assert.deepEqual(status.runStateOf(lifecycle('NOT_YET_EFFECTIVE')), { code: 'NOT_STARTED', label_zh: '尚未生效' });
  assert.deepEqual(status.runStateOf(null), { code: 'UNKNOWN', label_zh: '状态不明' });
});

test('researchVerdict：取 Q0 锁的结论（SUPPORTED / NOT_PASSED / INSUFFICIENT），在模拟盘运行不等于做', () => {
  assert.equal(status.researchVerdictOf({ stage: stage({ q0_verdict_state: 'SUPPORTED', q0_result_id: 'Q0-a' }) }).code, 'DO');
  assert.equal(status.researchVerdictOf({ stage: stage({ q0_verdict_state: 'NOT_PASSED' }) }).code, 'DONT');
  const insufficient = status.researchVerdictOf({ stage: stage({ q0_verdict_state: 'INSUFFICIENT', q0_result_id: 'Q0-c17' }) });
  assert.deepEqual(insufficient, { code: 'INSUFFICIENT', label_zh: '证据不足', source_ref: 'Q0-c17' });
  assert.deepEqual(status.researchVerdictOf({ stage: stage() }), { code: 'NONE', label_zh: '研究未结论', source_ref: null });
  assert.deepEqual(status.researchVerdictOf({ stage: { code: 'NOT_CONNECTED', has_record: false, counts: { open: 0 } } }),
    { code: 'NONE', label_zh: '未研究', source_ref: null });
  // A 股研究模块：封存结论（CONCLUDED 做 / 不做）优先
  assert.deepEqual(status.researchVerdictOf({ moduleVerdict: { decision: '做', id: 'R-ETF-1' } }), { code: 'DO', label_zh: '做', source_ref: 'R-ETF-1' });
});

test('C17 验收：在模拟盘运行、Q0 锁证据不足 →「运行中 · 证据不足」，不进「做」组', () => {
  const directory = { strategies: [
    strategy('C17_V2_4000USDT', { research_stage: stage({ q0_verdict_state: 'INSUFFICIENT', q0_result_id: 'Q0-c17' }) }),
    strategy('QUICK_SHOT_V3_1000USDT'),
    strategy('OLD_BOOK', { lifecycle: lifecycle('CLOSED', 'HISTORY'), research_stage: stage({ q0_verdict_state: 'NOT_PASSED' }) }),
    strategy('US_SHADOW', { role: 'SHADOW', lifecycle: lifecycle('OBSERVING'), research_stage: stage({ q0_verdict_state: 'SUPPORTED' }) }),
  ] };
  const overview = overviewService.buildOverview(directory, { registryFor: () => null });
  const card = (ref) => overview.cards.find((item) => item.strategy_ref === ref);
  assert.equal(card('C17_V2_4000USDT').status.label_zh, '运行中 · 证据不足');
  assert.equal(card('QUICK_SHOT_V3_1000USDT').status.label_zh, '运行中 · 研究未结论');
  assert.equal(card('OLD_BOOK').status.label_zh, '关闭 · 不做');
  assert.equal(card('US_SHADOW').status.label_zh, '运行中 · 做');
  const keys = overview.sections.map((section) => section.key);
  assert.deepEqual(keys, ['do', 'dont', 'insufficient', 'none']);
  const refsOf = (key) => overview.sections.find((section) => section.key === key).cards.map((item) => item.strategy_ref);
  assert.deepEqual(refsOf('do'), ['US_SHADOW']);
  assert.deepEqual(refsOf('dont'), ['OLD_BOOK']);
  assert.deepEqual(refsOf('insufficient'), ['C17_V2_4000USDT']);
  assert.deepEqual(refsOf('none'), ['QUICK_SHOT_V3_1000USDT']);
  // 计数只有一个来源：投影的 counts；answer_zh 与分组同数
  const projection = overview.status;
  assert.equal(projection.contract, 'STRATEGY_STATUS_PROJECTION_V1');
  assert.deepEqual(projection.counts.researchVerdict, { DO: 1, DONT: 1, INSUFFICIENT: 1, NONE: 1 });
  assert.deepEqual(projection.counts.runState, { RUNNING: 3, WINDING_DOWN: 0, CLOSED: 1, NOT_STARTED: 0, UNKNOWN: 0 });
  assert.match(overview.answer_zh, /做 1 项，不做 1 项，证据不足 1 项，研究未结论 1 项/);
  assert.match(overview.answer_zh, /运行中 3 项/);
  assert.doesNotMatch(JSON.stringify(overviewService.SECTIONS), /在模拟盘运行/);
});

test('投影文件：desk 可校验（行的 label = 两列相连；计数 = 行数重数；contentHash = 深排序 sha256）', () => {
  const overview = overviewService.buildOverview({ strategies: [strategy('C17_V2_4000USDT', { research_stage: stage({ q0_verdict_state: 'INSUFFICIENT', q0_result_id: 'Q0-c17' }) })] }, { registryFor: () => null });
  const file = status.toFile(overview.status, { generatedAt: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(Object.keys(file).sort(), ['contentHash', 'contract', 'counts', 'generatedAt', 'producer', 'rows', 'schemaVersion']);
  assert.equal(file.producer, 'QRP');
  assert.deepEqual(file.rows[0], {
    moduleRef: 'C17_V2_4000USDT', strategyRef: 'C17_V2_4000USDT', marketLabel: '加密', name: 'C17_V2_4000USDT',
    runState: { code: 'RUNNING', label_zh: '运行中' },
    researchVerdict: { code: 'INSUFFICIENT', label_zh: '证据不足', sourceRef: 'Q0-c17' },
    label_zh: '运行中 · 证据不足',
  });
  const deep = (value) => (Array.isArray(value) ? `[${value.map(deep).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${deep(value[key])}`).join(',')}}`
      : JSON.stringify(value));
  const { contentHash, ...body } = file;
  assert.equal(contentHash, crypto.createHash('sha256').update(deep(body)).digest('hex'));
});

test('页面只显示投影给的标签与分组，不再写「在模拟盘运行，或封存结论为做」', () => {
  assert.doesNotMatch(PAGE, /在模拟盘运行，或封存结论为做/);
  const card = PAGE.slice(PAGE.indexOf('function strategyCard'), PAGE.indexOf('function', PAGE.indexOf('function strategyCard') + 10));
  assert.match(card, /item\.status\.label_zh/);
  assert.doesNotMatch(card, /verdict\?\.code==='DO'\?'do'/);
});
