'use strict';
/**
 * FACTOR_LIBRARY_ROLES_REGIME_V1 P1（签字文本 1896eb5a：A2 已有条目迁移、A5 旧读数补登记、§5 P1；验收 FL-1b、FL-5）。先红后绿。
 *   - FL-1b：origin/main 上原有的 16 个条目都还在库里，use 是真实用途，conformance 已填；F1 列的四个条目逐个有结论；库校验通过。
 *   - FL-5：A5 的每个条目都填了 pit_available_at 和 pit_status（填不了的是 UNKNOWN，不登记为 HISTORICAL）。
 *   - A5：origin = LEGACY_DATA；市场层面读数全部是 RISK_LAYER_STATE、没有一个进 SELECTION；找不到的读数写进 not_registered 并标 NOT FOUND。
 * 下面的 oracle 是照生产代码（V6 6c38002a、smartflow d8baa7c0）读出来的真实用途，逐条写出；不读 legacy.js / p1-registrations.json 的常量。
 * 源文件核对（行号、sha256、片段）在有兄弟仓的机器上由 verifySources 做；没有兄弟仓时跳过，不算通过。
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const lib = require('../services/factor-library');

const clone = (v) => JSON.parse(JSON.stringify(v));
const RAW = JSON.parse(fs.readFileSync(lib.FILE, 'utf8'));
const byId = (doc, id) => doc.factors.find((f) => f.factor_id === id);
const refuses = (doc, re, msg) => assert.throws(() => lib.validate(doc), (e) => e instanceof lib.FactorLibraryError && re.test(e.message), msg || `应以 ${re} 拒绝`);

const V6_DEPLOYED = '6c38002a8d478569a8d8e1db6701d7eecc7c5cd8';
const SF_DEPLOYED = 'd8baa7c048d783f20f1b7d40b6c6685be8129216';

// ── oracle：原有 16 条（QRP main 3785ed73）的真实用途。[class, use, input_scope, conformance] ──────────────
const ORIGINAL_16 = {
  'CN_A.MOM.RS60_MARKET_PCT': ['MOMENTUM', 'RANK', 'SECURITY', 'CONFORMING'],
  'CN_A.MOM.RS20_UNIT_PCT': ['MOMENTUM', 'RANK', 'SECURITY', 'CONFORMING'],
  'CN_A.QUALITY.STRUCTURAL_SCORE': ['QUALITY', 'RANK', 'SECURITY', 'NONCONFORMING_D4'],
  'CN_A.GROWTH.NETPROFIT_YOY_PCT': ['GROWTH', 'RANK', 'SECURITY', 'NONCONFORMING_D4'],
  'CN_A.VALUE.VALUATION_GATE_INV': ['VALUE', 'RANK', 'SECURITY', 'NONCONFORMING_D4'],
  'CN_A.MAINLINE.UNIT_SCORE': ['MAINLINE', 'RANK', 'INDUSTRY', 'CONFORMING'],
  'CN_A.COMPOSITE.STOCK_BOOK_V4': ['OTHER', 'RANK', 'SECURITY', 'NONCONFORMING_D4'],
  'CN_A_IND.MOM.INDUSTRY_RS60_PCT': ['MOMENTUM', 'RANK', 'INDUSTRY', 'CONFORMING'],
  'CN_A_IND.MOM.TREND_BREADTH': ['MOMENTUM', 'RANK', 'INDUSTRY', 'CONFORMING'],
  'CN_A_IND.VP.VOLUME_EXPANSION_PCT': ['VOLUME_PRICE', 'RANK', 'INDUSTRY', 'CONFORMING'],
  'CN_A_IND.MOM.LEADER_RS20_Q90': ['MOMENTUM', 'RANK', 'INDUSTRY', 'CONFORMING'],
  'CN_A_IND.COMPOSITE.MAINLINE_SCORE_V7': ['MAINLINE', 'RANK', 'INDUSTRY', 'CONFORMING'],
  'CN_A.MOM.RS20_REALIZED_CORE_POOL': ['MOMENTUM', 'RANK', 'SECURITY', 'CONFORMING'],
  'CN_A.SENT.ANALYST_REVISION_BREADTH': ['EARNINGS_REVISION', 'RANK', 'SECURITY', 'NONCONFORMING_D4'],
  'CN_A_ETF.MOM.SECTOR_ETF_REALIZED_MOM20': ['MOMENTUM', 'RANK', 'SECURITY', 'CONFORMING'],
  'US_EQUITY_ETF.MOM.SECTOR_RS_EXCESS_63_126': ['MOMENTUM', 'RANK', 'INDUSTRY', 'CONFORMING'],
};
const F1_FOUR = ['CN_A.SENT.ANALYST_REVISION_BREADTH', 'CN_A.QUALITY.STRUCTURAL_SCORE', 'CN_A.VALUE.VALUATION_GATE_INV', 'CN_A.COMPOSITE.STOCK_BOOK_V4'];

// ── FL-1b ────────────────────────────────────────────────────────────────────

test('FL-1b: 原有的 16 个条目都还在库里（编号一个不少），库校验通过', () => {
  assert.equal(Object.keys(ORIGINAL_16).length, 16);
  for (const id of Object.keys(ORIGINAL_16)) assert.ok(byId(RAW, id), `${id} 还在库里`);
  assert.doesNotThrow(() => lib.validate(RAW));
  for (const id of Object.keys(ORIGINAL_16)) assert.equal(byId(RAW, id).origin, 'LEGACY_RULE', `${id} 仍是旧规则来源`);
});

test('FL-1b: 每个原有条目的 use、input_scope、conformance 是真实用途（oracle 逐条），pit_status 已填，不再有未迁移的', () => {
  assert.deepEqual(lib.unmigrated(RAW), [], '没有未迁移的旧规则条目');
  for (const [id, [cls, use, scope, conformance]] of Object.entries(ORIGINAL_16)) {
    const f = byId(RAW, id);
    assert.deepEqual([f.class, f.use, f.input_scope, f.conformance], [cls, use, scope, conformance], id);
    assert.ok(lib.PIT_STATUSES.includes(f.pit_status), `${id}.pit_status`);
    assert.equal(f.layer, 'SELECTION_CROSS_SECTION', `${id} 仍在选股层`);
  }
});

test('FL-1b: NONCONFORMING_<D#> 的条目引用三层合同 §3 的行（conformance_ref 写出 D 号与表里的行）；CONFORMING 的条目落在 A2 允许清单里', () => {
  for (const id of Object.keys(ORIGINAL_16)) {
    const f = byId(RAW, id);
    if (f.conformance === 'CONFORMING') {
      assert.ok(lib.ALLOW_LIST.some((r) => r.layer === f.layer && r.uses.includes(f.use) && r.classes.includes(f.class) && r.scopes.includes(f.input_scope)), `${id} 落在清单里`);
    } else {
      const d = f.conformance.replace('NONCONFORMING_', '');
      assert.match(f.conformance_ref, new RegExp(`THREE_LAYER_STRATEGY_FRAMEWORK_V1_FREEZE_1 §3 row ${d}\\b`), id);
    }
  }
});

test('FL-1b: 每个原有条目都有一行真实用途说明（real_use）和一行证据（use_evidence：path:行号@sha8），证据绑定在部署的 V6 / smartflow 提交上，每条带行号', () => {
  for (const id of Object.keys(ORIGINAL_16)) {
    const f = byId(RAW, id);
    assert.ok(typeof f.real_use === 'string' && f.real_use.length > 0 && !/[\r\n]/.test(f.real_use), `${id}.real_use`);
    assert.ok(typeof f.use_evidence === 'string' && !/[\r\n]/.test(f.use_evidence), `${id}.use_evidence 一行`);
    assert.match(f.use_evidence, /\S+:\d+@[0-9a-f]{8}/, id);
    assert.ok(Array.isArray(f.use_refs) && f.use_refs.length > 0, `${id}.use_refs`);
    for (const b of f.use_refs) {
      assert.ok(Number.isInteger(b.line) && b.line > 0, `${id} 行号`);
      assert.equal(b.commit, b.repo === 'smartflow' ? SF_DEPLOYED : V6_DEPLOYED, `${id} 钉在部署的提交上`);
      assert.match(b.sha256, /^[0-9a-f]{64}$/);
      assert.equal(b.extract[0].kind, 'TEXT');
    }
  }
});

test('FL-1b: F1 的四个条目逐个有结论（verdict：state 与 actual_zh），按真实用途登记（oracle）', () => {
  for (const id of F1_FOUR) {
    const f = byId(RAW, id);
    assert.ok(f.verdict && /^CONFIRMED/.test(f.verdict.state), `${id}.verdict.state`);
    assert.ok(f.verdict.expected_zh.length > 0 && f.verdict.actual_zh.length > 0, `${id}.verdict 文字`);
  }
  const a = byId(RAW, 'CN_A.SENT.ANALYST_REVISION_BREADTH');
  assert.equal(a.class, 'EARNINGS_REVISION');
  assert.equal(a.verdict.state, 'CONFIRMED_WITH_DIFFERENCE', '任务书预期「排序或过线闸」，代码是排序 + 条件罚分、不排除任何标的：与预期有差别，要写出来');
  assert.match(a.verdict.actual_zh, /不是过线闸/);
  for (const id of ['CN_A.QUALITY.STRUCTURAL_SCORE', 'CN_A.COMPOSITE.STOCK_BOOK_V4']) assert.equal(byId(RAW, id).verdict.state, 'CONFIRMED', id);
  const v = byId(RAW, 'CN_A.VALUE.VALUATION_GATE_INV');
  assert.equal(v.verdict.state, 'CONFIRMED');
  assert.match(v.real_use, /VALUATION_ENTRY_VETO/, '同一估值闸的入场否决要在真实用途里写出来');
});

test('FL-1b: 类别标签：只改任务书点名的（分析师修正 → EARNINGS_REVISION）与 A2 新增类里本来就对得上的三条（GROWTH、MAINLINE ×2）；其余类不动', () => {
  assert.equal(byId(RAW, 'CN_A.GROWTH.NETPROFIT_YOY_PCT').class_reason_zh, null);
  assert.equal(byId(RAW, 'CN_A.MAINLINE.UNIT_SCORE').class_reason_zh, null);
  assert.equal(byId(RAW, 'CN_A_IND.COMPOSITE.MAINLINE_SCORE_V7').class_reason_zh, null);
  assert.equal(byId(RAW, 'CN_A.COMPOSITE.STOCK_BOOK_V4').class, 'OTHER');
});

test('一个生产者：提交的 JSON 字节等于 build() 的输出', () => {
  assert.equal(fs.readFileSync(lib.FILE, 'utf8'), lib.bytes(lib.build()).toString('utf8'));
});

// ── A5 ───────────────────────────────────────────────────────────────────────

const LEGACY_DATA = RAW.factors.filter((f) => f.origin === 'LEGACY_DATA');
const A5_EXPECTED = {
  // CN_A（Ashare-V6 6c38002a）
  'CN_A.FLOW.MARGIN_RZYE_CHG_5S': 'DISPLAY_ONLY', 'CN_A.FLOW.MARGIN_BALANCE_CHG_RATIO': 'DISPLAY_ONLY', 'CN_A_IND.FLOW.MONEYFLOW_IND_DC_DAILY': 'NONE_FOUND',
  'CN_A.VP.MONEYFLOW_STOCK_DAILY_B13': 'NONE_FOUND', 'CN_A.CROWD.TURNOVER_MEAN20_PCTILE': 'CAP', 'CN_A.CROWD.TURNOVER_AMOUNT_5S_PCTILE': 'DISPLAY_ONLY',
  'CN_A.SENT.ADV_SHARE_STRESS_ARM': 'CAP', 'CN_A.SENT.ADV_DEC_RATIO_REGIME6': 'CAP', 'CN_A.SENT.BLOWOFF_ADV_DEC_RATIO': 'CAP', 'CN_A.SENT.LIMIT_DOWN_RATIO_REGIME6': 'CAP',
  'CN_A.SENT.LIMIT_UP_COUNT_ALL_A': 'NONE_FOUND', 'CN_A.SENT.LIMIT_UP_WAVE_DIVERGENCE': 'DISPLAY_ONLY', 'CN_A.SENT.LIMIT_UP_POOL_COUNT': 'DISPLAY_ONLY',
  'CN_A.VALUE.DIVIDEND_YIELD_TTM': 'NONE_FOUND', 'CN_A.EVENT.ISSUER_EARNINGS_REVISION_BREADTH': 'NONE_FOUND', 'CN_A.MACRO.CN_MANUFACTURING_PMI_STATE': 'DISPLAY_ONLY',
  // CRYPTO（smartflow d8baa7c0）
  'CRYPTO.DERIV.CARRY_RISK_FUNDING_STATE': 'GATE_ENTRY_HALT_AND_CLOSE_ALL', 'CRYPTO.VP.TAKER_CVD_DIVERGENCE_4H': 'SHADOW_ONLY_LOG', 'CRYPTO.VP.OI_CHANGE_1H_PCT': 'DISPLAY_ONLY',
  'CRYPTO.DERIV.BTC_OI_CHANGE_5M': 'DISPLAY_ONLY', 'CRYPTO.VP.LIQUIDATION_NOTIONAL_5MIN': 'NONE_FOUND',
  // US（smartflow d8baa7c0）
  'US_EQUITY.MACRO.VIX_ABOVE_25_SIGNAL': 'GATE', 'US_EQUITY.MACRO.TNX_RISE_29S_SIGNAL': 'GATE',
};

test('A5: 补登记的读数都是 origin = LEGACY_DATA；清单与 oracle 一致（每个都有真实用途一行：real_use 以 oracle 的词开头）', () => {
  assert.deepEqual(LEGACY_DATA.map((f) => f.factor_id).sort(), Object.keys(A5_EXPECTED).sort());
  for (const f of LEGACY_DATA) {
    assert.match(f.real_use, new RegExp(`^${A5_EXPECTED[f.factor_id]}\\b`), f.factor_id);
    assert.equal(f.dedupe.decision, 'LEGACY_BASELINE');
    assert.equal(f.evidence.state, 'NOT_REJUDGED');
  }
});

test('FL-5: A5 的每个条目都填了 pit_available_at 和 pit_status；HISTORICAL 要有证据（pit_evidence 或标了 history 的绑定），没有历史的是 FORWARD_ONLY，查不出的是 UNKNOWN', () => {
  assert.ok(LEGACY_DATA.length >= 20);
  for (const f of LEGACY_DATA) {
    assert.ok(typeof f.pit_available_at === 'string' && f.pit_available_at.trim() !== '', `${f.factor_id}.pit_available_at`);
    assert.ok(lib.PIT_STATUSES.includes(f.pit_status), `${f.factor_id}.pit_status`);
    if (f.pit_status === 'HISTORICAL') {
      assert.ok(f.pit_evidence || f.use_refs.some((b) => /^history:/.test(b.note || '')), `${f.factor_id} 登记为 HISTORICAL 要有证据`);
    }
  }
  const statuses = new Set(LEGACY_DATA.map((f) => f.pit_status));
  assert.ok(statuses.has('FORWARD_ONLY') && statuses.has('UNKNOWN') && statuses.has('HISTORICAL'), '三种状态都有出现（不是一律猜成同一个）');
  assert.equal(byId(RAW, 'CRYPTO.VP.LIQUIDATION_NOTIONAL_5MIN').pit_status, 'FORWARD_ONLY');
  assert.equal(byId(RAW, 'CN_A.FLOW.MARGIN_RZYE_CHG_5S').pit_status, 'UNKNOWN');
});

test('FL-5: 没有 pit_status 或 pit_available_at 的 A5 条目被校验器拒绝', () => {
  const ref = LEGACY_DATA[0].factor_id;
  for (const key of ['pit_status', 'pit_available_at']) {
    const d = clone(RAW); delete byId(d, ref)[key];
    refuses(d, /^FACTOR_LIBRARY_(MISSING|ROLE_FIELDS_REQUIRED|FIELD)/, key);
  }
});

test('A5: 市场层面（input_scope = MARKET）的读数全部是 RISK_LAYER_STATE，一个也不在 SELECTION；合规的风控层读数是 K_SCALE / CAP、direction = TIGHTEN_ONLY，CAP 的 capFloor > 0', () => {
  const market = LEGACY_DATA.filter((f) => f.input_scope === 'MARKET');
  assert.ok(market.length >= 12);
  for (const f of market) assert.equal(f.layer, 'RISK_LAYER_STATE', f.factor_id);
  for (const f of LEGACY_DATA.filter((x) => x.layer === 'RISK_LAYER_STATE' && x.conformance === 'CONFORMING')) {
    assert.ok(['K_SCALE', 'CAP'].includes(f.use), `${f.factor_id}.use`);
    assert.equal(f.direction, 'TIGHTEN_ONLY', `${f.factor_id}.direction`);
    if (f.use === 'CAP') assert.ok(typeof f.capFloor === 'number' && f.capFloor > 0, `${f.factor_id}.capFloor`);
    assert.ok(['MARKET', 'INDUSTRY'].includes(f.input_scope), f.factor_id);
  }
  for (const f of LEGACY_DATA.filter((x) => x.layer === 'SELECTION_CROSS_SECTION')) assert.equal(f.input_scope, 'SECURITY', `${f.factor_id}：选股层只收个股读数`);
});

test('A5: 与 A2 清单对不上的真实用途如实记 NONCONFORMING_<D#> 并引用三层合同 §3 的行（美股 D5 的风险关闭闸；加密的 carry 风险闸）', () => {
  for (const id of ['US_EQUITY.MACRO.VIX_ABOVE_25_SIGNAL', 'US_EQUITY.MACRO.TNX_RISE_29S_SIGNAL']) {
    const f = byId(RAW, id);
    assert.equal(f.conformance, 'NONCONFORMING_D5', id);
    assert.match(f.conformance_ref, /§3 row D5/);
  }
  const c = byId(RAW, 'CRYPTO.DERIV.CARRY_RISK_FUNDING_STATE');
  assert.equal(c.conformance, 'NONCONFORMING_D8');
  assert.match(c.conformance_ref, /§3 row D8/);
  assert.match(c.conformance_ref, /no row describes this gate exactly/);
  for (const f of LEGACY_DATA.filter((x) => x.conformance !== 'CONFORMING')) assert.match(f.conformance_ref, /THREE_LAYER_STRATEGY_FRAMEWORK_V1_FREEZE_1 §3 row D\d+/, f.factor_id);
});

test('A5: 每个读数的定义与用途都绑定部署提交上的源文件行（file:line@sha），commit 是部署版（V6 6c38002a、smartflow d8baa7c0）', () => {
  for (const f of LEGACY_DATA) {
    assert.ok(f.source && Number.isInteger(f.source.line), `${f.factor_id}.source`);
    assert.equal(f.source.commit, f.formula.startsWith('CF:smartflow:') ? SF_DEPLOYED : V6_DEPLOYED, f.factor_id);
    assert.match(f.use_evidence, /\S+:\d+@[0-9a-f]{8}/);
    for (const b of f.use_refs) assert.ok(Number.isInteger(b.line), `${f.factor_id} 用途绑定带行号`);
  }
  assert.deepEqual(RAW.sources.filter((s) => s.role === 'P1_DEPLOYED').map((s) => `${s.repo}:${s.commit}`).sort(), [`ashare-v6:${V6_DEPLOYED}`, `smartflow:${SF_DEPLOYED}`]);
});

test('A5: 找不到的读数列在 not_registered 里并标 NOT FOUND（不登记）：业绩预告/快报的 Tushare 数据集、美股 ETF 资金流、basis、10Y 以外的利率', () => {
  const nf = RAW.not_registered.filter((n) => /^NOT FOUND/.test(n.reason_zh));
  const fields = nf.map((n) => n.field).join(' | ');
  for (const re of [/forecast \/ express/, /US ETF flows/, /basis/, /US rates beyond the 10-year/, /northbound/]) assert.match(fields, re);
  assert.ok(nf.length >= 5);
  for (const n of RAW.not_registered) assert.ok(/^[0-9a-f]{40}$/.test(n.commit), n.field);
});

test('A5: 账本口径：风控层读数不进「现有账本」（bookFactorIds 与 G-MINE 比较集只收选股层的 LIVE_IN_RULE），比较集与 P1 之前的一样', () => {
  for (const f of LEGACY_DATA.filter((x) => x.status === 'LIVE_IN_RULE')) assert.ok(!lib.bookFactorIds(RAW, f.market).includes(f.factor_id), `${f.factor_id} 不在账本里`);
  assert.deepEqual(lib.bookFactorIds(RAW, 'CN_A'), Object.keys(ORIGINAL_16).filter((id) => byId(RAW, id).market === 'CN_A' && byId(RAW, id).status === 'LIVE_IN_RULE').sort());
  assert.deepEqual(lib.comparisonFactorIds(RAW, 'CN_A'), lib.bookFactorIds(RAW, 'CN_A').filter((id) => !lib.COMPARISON_EXCLUSIONS.some((x) => x.factor_id === id)));
  assert.equal(lib.comparisonFactorIds(RAW, 'CN_A').length, 11, '11 个：14 条 CN_A 旧规则减 R1.9 排除的 3 条（P1 之前就是 11）');
});

test('源文件核对：每条绑定带行号时，核对 sha256、片段、行号（行号对不上 = LINE_MISMATCH）；绑定清单含 use_refs 与 A5 的 source', () => {
  const b = { factor_id: 'X', repo: 'ashare-v6', commit: V6_DEPLOYED, path: 'a.js', sha256: require('node:crypto').createHash('sha256').update('l1\nl2 needle\nl3\n').digest('hex'), role: 'CODE', entry: null, line: 2, extract: [{ kind: 'TEXT', contains: 'needle' }] };
  const reader = () => Buffer.from('l1\nl2 needle\nl3\n');
  assert.equal(lib.verifyBinding(b, { reader }).state, 'MATCH');
  const wrong = lib.verifyBinding({ ...b, line: 3 }, { reader });
  assert.equal(wrong.state, 'MISMATCH');
  assert.ok(wrong.problems.some((p) => p.kind === 'LINE_MISMATCH'));
  const all = lib.bindingsOf(RAW);
  const n = RAW.factors.reduce((s, f) => s + (f.source ? 1 : 0) + f.code_refs.length + (f.use_refs ? f.use_refs.length : 0), 0);
  assert.equal(all.length, n);
  assert.ok(all.some((x) => x.line !== undefined));
});

test('源文件核对（兄弟仓在本机时）：新绑定（部署提交）全部 MATCH：sha256、片段、行号；兄弟仓不在时跳过', { skip: (() => { const r = lib.verifySources(RAW).filter((x) => x.commit === V6_DEPLOYED || x.commit === SF_DEPLOYED); return r.length && r.every((x) => x.state !== 'UNAVAILABLE') ? false : 'deployed-sha repos not available here'; })() }, () => {
  const bad = lib.verifySources(RAW).filter((x) => (x.commit === V6_DEPLOYED || x.commit === SF_DEPLOYED) && x.state !== 'MATCH');
  assert.deepEqual(bad, []);
});

// ── 校验器：新字段 ────────────────────────────────────────────────────────────

test('校验器：use_refs 的绑定要带整数行号；LEGACY_DATA 条目要有 real_use 与 use_evidence（P1 起）', () => {
  const d = clone(RAW);
  byId(d, 'CN_A.MOM.RS60_MARKET_PCT').use_refs[0].line = 'x';
  refuses(d, /^FACTOR_LIBRARY_SOURCE/);
  const e = clone(RAW);
  delete byId(e, LEGACY_DATA[0].factor_id).real_use;
  refuses(e, /^FACTOR_LIBRARY_(REAL_USE|MISSING|FIELD)/);
  const g = clone(RAW);
  byId(g, 'CN_A.MOM.RS60_MARKET_PCT').verdict = 'ok';
  refuses(g, /^FACTOR_LIBRARY_FIELD/);
});
