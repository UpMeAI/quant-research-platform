'use strict';
/**
 * THREE_LAYER 修订 5（EXPECTATION_RANKING_V1，Owner 签字 11-30；签字文本 0540d346；签字页 THREE_LAYER_AMENDMENT_5_SIGNATURE_1；派工单 efd099d3 第 1 项）：
 * 因子库 A2 允许清单新增一格，由校验器在代码里强制：
 *   SELECTION_CROSS_SECTION × RANK × { EARNINGS_REVISION, INDUSTRY_CYCLE_CHANGE（新 class）} × input_scope { SECURITY, INDUSTRY }
 *   只限 market = CN_A；status ∈ { CANDIDATE, RESEARCH }；status = LIVE_IN_RULE 必须带 signature_record（.signed 记录的 path + sha256），没有就拒绝。
 * 其他格子不变：INDUSTRY_CYCLE（水平值）和 VALUE / QUALITY / GROWTH 不进 RANK；EARNINGS_REVISION × GATE_EXCLUDE_ONLY 照旧。
 * 全是合成夹具（只有 id、路径、sha256），不读行情，不写生产路径。
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const lib = require('../services/factor-library');

const clone = (v) => JSON.parse(JSON.stringify(v));
const RAW = JSON.parse(fs.readFileSync(lib.FILE, 'utf8'));
const withEntry = (...entries) => { const d = clone(RAW); d.factors.push(...entries); return d; };
const refuses = (doc, re, msg) => assert.throws(() => lib.validate(doc), (e) => e instanceof lib.FactorLibraryError && re.test(e.message), msg || `应以 ${re} 拒绝`);
const accepts = (doc, msg) => assert.doesNotThrow(() => lib.validate(doc), msg);

const NEW_CELL_CLASSES = ['EARNINGS_REVISION', 'INDUSTRY_CYCLE_CHANGE'];
const SCOPES_OK = ['SECURITY', 'INDUSTRY'];
const PREFIX = { CN_A: 'CN_A', US_EQUITY: 'US_EQUITY', CRYPTO: 'CRYPTO' };
const SIGNATURE = Object.freeze({
  path: 'artifacts/coordinator/THREE_LAYER_AMENDMENT_5_EXPECTATION_RANKING_V1.signed.0540d346.md',
  sha256: '0540d3462edd13801c4f501e80f0cca70435b081faf9a1f16b1f0b0f7e90b543',
});

function entry(patch = {}) {
  const market = patch.market || 'CN_A';
  return {
    factor_id: `${PREFIX[market]}.TEST.A5_CELL`, market, layer: 'SELECTION_CROSS_SECTION',
    universe: { id: 'TEST_UNIVERSE', version: 'v1', definition_zh: '合成股票池' },
    class: 'EARNINGS_REVISION', class_reason_zh: null,
    definition_zh: '合成读数', formula: 'CF:quant-research-platform:tests/factor_library_a5_expectation_ranking.test.js#entry',
    inputs: ['V6_FEATURE:analyst_revision_20'], pit_available_at: '发布日 D 收盘前已发布，D+1 起使用',
    horizon: { trading_days: 20, state: 'DEFINED', note_zh: '合成' },
    economic_logic_zh: '合成', origin: 'HUMAN', mining: null, status: 'RESEARCH', mechanism_id: null,
    correlation: { state: 'NOT_COMPUTED', reason_zh: '合成夹具' }, dedupe: { decision: 'NOT_EVALUATED', reason_zh: '合成夹具' },
    evidence: { state: 'NONE', refs: [] }, source: null, code_refs: [], rule_ref: null, weight_in_rule: null, composite: null, unverified: [],
    use: 'RANK', input_scope: 'SECURITY', conformance: 'CONFORMING', pit_status: 'HISTORICAL',
    ...patch,
  };
}

test('A5: class 增加 INDUSTRY_CYCLE_CHANGE，和 INDUSTRY_CYCLE（水平值）是两个不同的 class', () => {
  assert.ok(lib.CLASSES.includes('INDUSTRY_CYCLE_CHANGE'));
  assert.ok(lib.CLASSES.includes('INDUSTRY_CYCLE'));
  assert.equal(lib.CLASSES.length, 21);
});

test('A5: 新格子里的每个组合（2 类 × 2 范围 × CANDIDATE / RESEARCH，CN_A）都接受', () => {
  let n = 0;
  for (const cls of NEW_CELL_CLASSES) for (const scope of SCOPES_OK) for (const status of ['CANDIDATE', 'RESEARCH']) {
    accepts(withEntry(entry({ class: cls, input_scope: scope, status })), `${cls} ${scope} ${status}`);
    n += 1;
  }
  assert.equal(n, 8);
});

test('A5: 新格子在 market = US_EQUITY 或 CRYPTO 一律拒绝（美股另写修订，加密不受影响）', () => {
  for (const market of ['US_EQUITY', 'CRYPTO']) for (const cls of NEW_CELL_CLASSES) for (const scope of SCOPES_OK) for (const status of ['CANDIDATE', 'RESEARCH']) {
    refuses(withEntry(entry({ market, class: cls, input_scope: scope, status })), /FACTOR_LIBRARY_MATRIX/, `${market} ${cls} ${scope} ${status}`);
  }
});

test('A5: MARKET 范围、RISK_LAYER_STATE 层都不在新格子里；INDUSTRY_CYCLE_CHANGE 不进初筛闸', () => {
  for (const cls of NEW_CELL_CLASSES) {
    refuses(withEntry(entry({ class: cls, input_scope: 'MARKET' })), /FACTOR_LIBRARY_MATRIX/, `${cls} MARKET`);
    for (const use of ['K_SCALE', 'CAP']) {
      refuses(withEntry(entry({ class: cls, layer: 'RISK_LAYER_STATE', use, input_scope: 'MARKET', direction: 'TIGHTEN_ONLY', capFloor: 0.25 })), /FACTOR_LIBRARY_MATRIX/, `${cls} ${use}`);
    }
  }
  // 新类 INDUSTRY_CYCLE_CHANGE 不进初筛闸；EARNINGS_REVISION × GATE_EXCLUDE_ONLY 照旧接受
  refuses(withEntry(entry({ class: 'INDUSTRY_CYCLE_CHANGE', use: 'GATE_EXCLUDE_ONLY' })), /FACTOR_LIBRARY_MATRIX/);
  accepts(withEntry(entry({ class: 'EARNINGS_REVISION', use: 'GATE_EXCLUDE_ONLY' })));
  // 裁定 (b)：RETIRED 在新格子里接受（升格过的条目必须能退役），不要求签字记录
  for (const cls of NEW_CELL_CLASSES) for (const scope of SCOPES_OK) accepts(withEntry(entry({ class: cls, input_scope: scope, status: 'RETIRED' })), `${cls} ${scope} RETIRED`);
  refuses(withEntry(entry({ market: 'US_EQUITY', status: 'RETIRED' })), /FACTOR_LIBRARY_MATRIX/);
});

test('A5: LIVE_IN_RULE 在新格子里没有 signature_record 拒绝（不论来源、类、范围）', () => {
  for (const cls of NEW_CELL_CLASSES) for (const scope of SCOPES_OK) {
    refuses(withEntry(entry({ class: cls, input_scope: scope, status: 'LIVE_IN_RULE' })), /FACTOR_LIBRARY_SIGNATURE_RECORD_REQUIRED/, `${cls} ${scope} 无记录`);
  }
  // 记录不完整或格式不对也拒绝：缺 sha256、sha256 不是 64 位十六进制、path 不是 .signed 记录、path 越界
  const bad = [null, {}, { path: SIGNATURE.path }, { sha256: SIGNATURE.sha256 }, { ...SIGNATURE, sha256: 'abc' }, { ...SIGNATURE, sha256: SIGNATURE.sha256.toUpperCase() },
    { ...SIGNATURE, path: 'artifacts/coordinator/THREE_LAYER_AMENDMENT_5_EXPECTATION_RANKING_V1.draft.md' }, { ...SIGNATURE, path: '../x.signed.0540d346.md' }, { ...SIGNATURE, path: '/abs/x.signed.0540d346.md' }, 'x.signed.md'];
  for (const sig of bad) {
    refuses(withEntry(entry({ status: 'LIVE_IN_RULE', signature_record: sig })), /FACTOR_LIBRARY_SIGNATURE_RECORD/, JSON.stringify(sig));
  }
});

const LEGACY_ID = 'CN_A.SENT.ANALYST_REVISION_BREADTH';
/** 已有来源（LEGACY_RULE，LIVE_IN_RULE）的条目改成新格子的读数：用来证明带签字记录的 LIVE_IN_RULE 通过本格的检查。 */
const legacyInCell = (patch = {}) => {
  const d = clone(RAW);
  Object.assign(d.factors.find((f) => f.factor_id === LEGACY_ID), { layer: 'SELECTION_CROSS_SECTION', class: 'EARNINGS_REVISION', use: 'RANK', input_scope: 'SECURITY', conformance: 'CONFORMING', pit_status: 'HISTORICAL', ...patch });
  return d;
};

const aiEntry = (patch = {}) => entry({ origin: 'AI_MINED_LLM', mining: { round_id: 'R-TEST', candidate_id: 'C-TEST' }, ...patch });

test('A5 裁定 (a)：新格子里 LIVE_IN_RULE 带 signature_record，任何来源（HUMAN、AI、LEGACY）都接受；同一条目没有记录就拒绝', () => {
  assert.equal(RAW.factors.find((f) => f.factor_id === LEGACY_ID).status, 'LIVE_IN_RULE', '夹具前提');
  for (const cls of NEW_CELL_CLASSES) for (const scope of SCOPES_OK) {
    for (const make of [entry, aiEntry]) {
      accepts(withEntry(make({ class: cls, input_scope: scope, status: 'LIVE_IN_RULE', signature_record: SIGNATURE })), `${make === entry ? 'HUMAN' : 'AI'} ${cls} ${scope} 带记录`);
      refuses(withEntry(make({ class: cls, input_scope: scope, status: 'LIVE_IN_RULE' })), /FACTOR_LIBRARY_SIGNATURE_RECORD_REQUIRED/, `${make === entry ? 'HUMAN' : 'AI'} ${cls} ${scope} 无记录`);
    }
  }
  accepts(legacyInCell({ signature_record: SIGNATURE }));
  refuses(legacyInCell({}), /FACTOR_LIBRARY_SIGNATURE_RECORD_REQUIRED/);
});

test('A5 裁定 (a)：#218 的「新来源不能是 LIVE_IN_RULE」对其他格子不变，带签字记录也不能绕过；新格子的 CN_A 条件不变', () => {
  const live = { status: 'LIVE_IN_RULE', signature_record: SIGNATURE };
  refuses(withEntry(entry({ class: 'MOMENTUM', ...live })), /FACTOR_LIBRARY_STATUS/, '其他 RANK 格');
  refuses(withEntry(entry({ class: 'EARNINGS_REVISION', use: 'GATE_EXCLUDE_ONLY', ...live })), /FACTOR_LIBRARY_STATUS/, '初筛格');
  refuses(withEntry(entry({ class: 'EARNINGS_REVISION', input_scope: 'MARKET', ...live })), /FACTOR_LIBRARY_STATUS/, 'MARKET 范围');
  refuses(withEntry(aiEntry({ class: 'MOMENTUM', ...live })), /FACTOR_LIBRARY_STATUS/, 'AI 其他格');
  for (const market of ['US_EQUITY', 'CRYPTO']) refuses(withEntry(entry({ market, ...live })), /FACTOR_LIBRARY_(STATUS|MATRIX)/, market);
});

test('A5: 清单里 SELECTION × RANK 里的 INDUSTRY_CYCLE（水平值）仍然拒绝；它的风控层格子不变', () => {
  for (const scope of ['SECURITY', 'INDUSTRY', 'MARKET']) refuses(withEntry(entry({ class: 'INDUSTRY_CYCLE', input_scope: scope })), /FACTOR_LIBRARY_MATRIX/, scope);
  refuses(withEntry(entry({ class: 'INDUSTRY_CYCLE', use: 'GATE_EXCLUDE_ONLY' })), /FACTOR_LIBRARY_MATRIX/);
  for (const scope of ['MARKET', 'INDUSTRY']) accepts(withEntry(entry({ class: 'INDUSTRY_CYCLE', layer: 'RISK_LAYER_STATE', use: 'K_SCALE', input_scope: scope, direction: 'TIGHTEN_ONLY' })), scope);
});

test('A5: VALUE、QUALITY、GROWTH 在 RANK 下仍然拒绝（静态基本面只做初筛）；同样的类在 GATE_EXCLUDE_ONLY 照收', () => {
  for (const cls of ['VALUE', 'QUALITY', 'GROWTH']) {
    for (const scope of ['SECURITY', 'INDUSTRY', 'MARKET']) refuses(withEntry(entry({ class: cls, use: 'RANK', input_scope: scope })), /FACTOR_LIBRARY_MATRIX/, `${cls} ${scope}`);
    for (const status of ['CANDIDATE', 'RESEARCH']) refuses(withEntry(entry({ class: cls, use: 'RANK', status })), /FACTOR_LIBRARY_MATRIX/, `${cls} ${status}`);
    accepts(withEntry(entry({ class: cls, use: 'GATE_EXCLUDE_ONLY' })), `${cls} 初筛`);
  }
});

test('A5: 已有条目标 NONCONFORMING_D# 照旧不按清单拒；新条目带这个标签跨市场进新格子仍被拒（不能绕过市场条件）', () => {
  refuses(withEntry(entry({ market: 'US_EQUITY', conformance: 'NONCONFORMING_D4' })), /FACTOR_LIBRARY_NONCONFORMING_NEW/);
});

test('A5: 修订 5 不改主库字节：提交的文件仍等于 build() 的输出', () => {
  assert.equal(Buffer.compare(fs.readFileSync(lib.FILE), lib.bytes(lib.build())), 0);
  for (const f of RAW.factors) assert.equal(Object.prototype.hasOwnProperty.call(f, 'signature_record'), false, f.factor_id);
});
