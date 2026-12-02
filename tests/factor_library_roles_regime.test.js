'use strict';
/**
 * FACTOR_LIBRARY_ROLES_REGIME_V1 P0（Owner 签字 11-30；签字文本 1896eb5a；A1、A2、A3、A5、§5 P0；验收 FL-1、FL-1b 的 schema 部分、FL-2、FL-3）：
 *   - FL-1：A2 允许清单的整个矩阵（class × layer × use × input_scope）。清单内的新条目接受，清单外的新条目拒绝。
 *     下面的 oracle 照签字文本的表逐行写出，不读 services/factor-library 的常量，两边各写一遍，对不上就红。
 *   - FL-2：RISK_LAYER_STATE 只收 K_SCALE / CAP 与 MARKET / INDUSTRY；K_SCALE 必须 TIGHTEN_ONLY；CAP 必须 capFloor > 0；挖掘沙箱拒绝它们作输入。
 *   - FL-3：CRYPTO 条目不能出现在任何 MINING_SPACE 里。
 *   - 已有条目带 NONCONFORMING_<D#> 不被拒；新条目不能靠这个标签绕过清单。
 * 全是合成夹具，不读行情，不写生产路径。
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const lib = require('../services/factor-library');
const space = require('../services/mining-sandbox/space');

const clone = (v) => JSON.parse(JSON.stringify(v));
const RAW = JSON.parse(fs.readFileSync(lib.FILE, 'utf8'));
const withEntry = (...entries) => { const d = clone(RAW); d.factors.push(...entries); return d; };
const refuses = (doc, re, msg) => assert.throws(() => lib.validate(doc), (e) => e instanceof lib.FactorLibraryError && re.test(e.message), msg || `应以 ${re} 拒绝`);
const accepts = (doc, msg) => assert.doesNotThrow(() => lib.validate(doc), msg);

// ── oracle：签字文本 A2 的允许清单，逐行抄 ─────────────────────────────────────

const OLD_CLASSES = ['VALUE', 'QUALITY', 'MOMENTUM', 'LOW_VOL', 'LIQUIDITY', 'SENTIMENT', 'VOLUME_PRICE'];
const NEW_CLASSES = ['MAINLINE', 'GROWTH', 'EARNINGS_REVISION', 'SIZE', 'TREND', 'REVERSAL', 'FLOW', 'CROWDING', 'EVENT', 'MACRO', 'INDUSTRY_CYCLE', 'DERIVATIVES_STRUCTURE', 'INDUSTRY_CYCLE_CHANGE'];
const ALL_CLASSES = [...OLD_CLASSES, ...NEW_CLASSES, 'OTHER'];
const LAYERS = ['SELECTION_CROSS_SECTION', 'RISK_LAYER_STATE'];
const USES = ['RANK', 'GATE_EXCLUDE_ONLY', 'K_SCALE', 'CAP'];
const SCOPES = ['SECURITY', 'INDUSTRY', 'MARKET'];

const ROW_RANK = ['MAINLINE', 'MOMENTUM', 'TREND', 'REVERSAL', 'VOLUME_PRICE', 'LOW_VOL', 'LIQUIDITY'];
const ROW_RANK_CHANGE = ['EARNINGS_REVISION', 'INDUSTRY_CYCLE_CHANGE']; // 修订 5（签字 0540d346）新增一格：只限 CN_A、CANDIDATE / RESEARCH
const ROW_GATE = ['VALUE', 'QUALITY', 'GROWTH', 'EARNINGS_REVISION'];
const ROW_RISK = ['MACRO', 'SENTIMENT', 'FLOW', 'CROWDING', 'INDUSTRY_CYCLE', 'DERIVATIVES_STRUCTURE', 'TREND', 'LOW_VOL', 'LIQUIDITY'];
const allowed = (layer, cls, use, scope, market = 'CN_A', status = 'RESEARCH') => {
  if (layer === 'SELECTION_CROSS_SECTION' && use === 'RANK') return scope !== 'MARKET' && (ROW_RANK.includes(cls) || (ROW_RANK_CHANGE.includes(cls) && market === 'CN_A' && ['CANDIDATE', 'RESEARCH'].includes(status)));
  if (layer === 'SELECTION_CROSS_SECTION' && use === 'GATE_EXCLUDE_ONLY') return ROW_GATE.includes(cls) && market !== 'CRYPTO' && scope !== 'MARKET';
  if (layer === 'RISK_LAYER_STATE' && (use === 'K_SCALE' || use === 'CAP')) return ROW_RISK.includes(cls) && (scope === 'MARKET' || scope === 'INDUSTRY');
  return false;
};

const PREFIX = { CN_A: 'CN_A', US_EQUITY: 'US_EQUITY', CRYPTO: 'CRYPTO' };
/** 一条合法的新条目（HUMAN，不绑定源文件），带 P0 的新字段。 */
function entry(patch = {}) {
  const market = patch.market || 'CN_A';
  const base = {
    factor_id: `${PREFIX[market]}.TEST.FL_P0`, market, layer: 'SELECTION_CROSS_SECTION',
    universe: { id: 'TEST_UNIVERSE', version: 'v1', definition_zh: '合成股票池' },
    class: 'MOMENTUM', class_reason_zh: null,
    definition_zh: '合成读数', formula: 'CF:quant-research-platform:tests/factor_library_roles_regime.test.js#entry',
    inputs: ['V6_FEATURE:relative_strength_20'], pit_available_at: 'T 日收盘后，known-at 首次可得',
    horizon: { trading_days: 20, state: 'DEFINED', note_zh: '合成' },
    economic_logic_zh: '合成', origin: 'HUMAN', mining: null, status: 'RESEARCH', mechanism_id: null,
    correlation: { state: 'NOT_COMPUTED', reason_zh: '合成夹具' }, dedupe: { decision: 'NOT_EVALUATED', reason_zh: '合成夹具' },
    evidence: { state: 'NONE', refs: [] }, source: null, code_refs: [], rule_ref: null, weight_in_rule: null, composite: null, unverified: [],
    use: 'RANK', input_scope: 'INDUSTRY', conformance: 'CONFORMING', pit_status: 'HISTORICAL',
  };
  const e = { ...base, ...patch };
  if (e.class === 'OTHER' && e.class_reason_zh === null) e.class_reason_zh = '合成：class OTHER 的理由';
  if (e.use === 'K_SCALE' && e.direction === undefined) e.direction = 'TIGHTEN_ONLY';
  if (e.use === 'CAP' && e.capFloor === undefined) e.capFloor = 0.25;
  return e;
}

// ── FL-1：整个矩阵 ────────────────────────────────────────────────────────────

test('FL-1: 整个矩阵 21 类 × 2 层 × 4 用途 × 3 范围 = 504 格：清单内接受，清单外拒绝（新条目）', () => {
  let accepted = 0; let refused = 0;
  for (const layer of LAYERS) for (const cls of ALL_CLASSES) for (const use of USES) for (const scope of SCOPES) {
    const e = entry({ layer, class: cls, use, input_scope: scope });
    const cell = `${layer} × ${cls} × ${use} × ${scope}`;
    if (allowed(layer, cls, use, scope)) { accepts(withEntry(e), `应接受 ${cell}`); accepted += 1; } else { refuses(withEntry(e), /^FACTOR_LIBRARY_/, `应拒绝 ${cell}`); refused += 1; }
  }
  assert.equal(accepted + refused, 504);
  // 清单内的格数：选股排序 7 类 × 2 范围（SECURITY、INDUSTRY）+ 修订 5 的 2 类 × 2 范围 + 选股闸 4 × 2 + 风控 9 类 × 2 用途 × 2 范围
  assert.equal(accepted, 7 * 2 + 2 * 2 + 4 * 2 + 9 * 2 * 2);
});

test('FL-1: 校验器常量与签字文本一致（类别十三个新类、层、用途、范围、市场、来源、pit_status）', () => {
  assert.deepEqual([...lib.CLASSES].sort(), [...ALL_CLASSES].sort());
  assert.deepEqual([...lib.LAYERS].sort(), [...LAYERS].sort());
  assert.deepEqual([...lib.USES].sort(), [...USES].sort());
  assert.deepEqual([...lib.INPUT_SCOPES].sort(), [...SCOPES].sort());
  assert.ok(lib.MARKETS.includes('CRYPTO') && lib.ORIGINS.includes('LEGACY_DATA'));
  assert.deepEqual([...lib.PIT_STATUSES].sort(), ['FORWARD_ONLY', 'HISTORICAL', 'UNKNOWN']);
  assert.equal(NEW_CLASSES.length, 13);
});

test('FL-1: GATE_EXCLUDE_ONLY 在 market = CRYPTO 时拒绝（加密没有初筛），同一格在 CN_A / US_EQUITY 接受', () => {
  for (const cls of ROW_GATE) {
    refuses(withEntry(entry({ market: 'CRYPTO', class: cls, use: 'GATE_EXCLUDE_ONLY', input_scope: 'SECURITY' })), /FACTOR_LIBRARY_GATE_CRYPTO/, cls);
    for (const market of ['CN_A', 'US_EQUITY']) accepts(withEntry(entry({ market, class: cls, use: 'GATE_EXCLUDE_ONLY', input_scope: 'SECURITY' })), `${market} ${cls}`);
  }
});

test('FL-1: 单个标的的 FLOW / CROWDING（SECURITY）按 VOLUME_PRICE 登记，按 FLOW / CROWDING 登记一律拒绝；MARKET / INDUSTRY 只进风控层', () => {
  for (const cls of ['FLOW', 'CROWDING']) {
    for (const layer of LAYERS) for (const use of USES) {
      refuses(withEntry(entry({ layer, class: cls, use, input_scope: 'SECURITY' })), /FACTOR_LIBRARY_FLOW_CROWDING_SECURITY/, `${cls} ${layer} ${use}`);
    }
    for (const scope of ['MARKET', 'INDUSTRY']) {
      accepts(withEntry(entry({ layer: 'RISK_LAYER_STATE', class: cls, use: 'K_SCALE', input_scope: scope })), `${cls} ${scope} 风控层`);
      refuses(withEntry(entry({ layer: 'SELECTION_CROSS_SECTION', class: cls, use: 'RANK', input_scope: scope })), /FACTOR_LIBRARY_MATRIX/, `${cls} ${scope} 选股排序`);
    }
  }
  accepts(withEntry(entry({ class: 'VOLUME_PRICE', use: 'RANK', input_scope: 'SECURITY' })), 'SECURITY 的资金流按 VOLUME_PRICE 登记可排序');
});

test('FL-1: class = OTHER 的新条目没有落进清单的格子，拒绝（冻结时由 plan-coord 裁定落格，P0 不猜）', () => {
  for (const layer of LAYERS) for (const use of USES) for (const scope of SCOPES) refuses(withEntry(entry({ layer, class: 'OTHER', use, input_scope: scope })), /^FACTOR_LIBRARY_/);
});

test('FL-1: 枚举字段取值：未知的 use、input_scope、conformance 格式、pit_status、direction 被拒', () => {
  refuses(withEntry(entry({ use: 'SORT' })), /FACTOR_LIBRARY_USE/);
  refuses(withEntry(entry({ input_scope: 'GLOBAL' })), /FACTOR_LIBRARY_INPUT_SCOPE/);
  for (const bad of ['NONCONFORMING', 'NONCONFORMING_4', 'NONCONFORMING_D', 'nonconforming_D4', 'COMPLIANT', '']) refuses(withEntry(entry({ conformance: bad })), /FACTOR_LIBRARY_CONFORMANCE/, bad);
  refuses(withEntry(entry({ pit_status: 'LIVE' })), /FACTOR_LIBRARY_PIT_STATUS/);
  for (const ok of ['HISTORICAL', 'FORWARD_ONLY', 'UNKNOWN']) accepts(withEntry(entry({ pit_status: ok })), ok);
  refuses(withEntry(entry({ layer: 'RISK_LAYER_STATE', use: 'K_SCALE', input_scope: 'MARKET', class: 'MACRO', direction: 'LOOSEN_ONLY' })), /FACTOR_LIBRARY_K_SCALE_DIRECTION/);
});

test('FL-1: 新条目（非旧规则来源）必须带 use、input_scope、conformance、pit_status', () => {
  for (const key of ['use', 'input_scope', 'conformance', 'pit_status']) {
    const e = entry(); delete e[key];
    refuses(withEntry(e), /FACTOR_LIBRARY_(ROLE_FIELDS_REQUIRED|MISSING)/, key);
  }
});

// ── FL-2：风控层 ──────────────────────────────────────────────────────────────

test('FL-2: RISK_LAYER_STATE 只接受 use ∈ {K_SCALE, CAP} 与 input_scope ∈ {MARKET, INDUSTRY}', () => {
  const risk = (patch) => entry({ layer: 'RISK_LAYER_STATE', class: 'MACRO', use: 'K_SCALE', input_scope: 'MARKET', ...patch });
  accepts(withEntry(risk({})));
  accepts(withEntry(risk({ use: 'CAP', input_scope: 'INDUSTRY' })));
  for (const use of ['RANK', 'GATE_EXCLUDE_ONLY']) refuses(withEntry(risk({ use })), /FACTOR_LIBRARY_MATRIX/, use);
  refuses(withEntry(risk({ input_scope: 'SECURITY' })), /FACTOR_LIBRARY_MATRIX/);
});

test('FL-2: K_SCALE 必须 direction = TIGHTEN_ONLY；CAP 必须 capFloor > 0（0、负数、非数、缺失都拒绝）', () => {
  const k = (direction) => { const e = entry({ layer: 'RISK_LAYER_STATE', class: 'MACRO', use: 'K_SCALE', input_scope: 'MARKET' }); if (direction === undefined) delete e.direction; else e.direction = direction; return e; };
  accepts(withEntry(k('TIGHTEN_ONLY')));
  for (const bad of [undefined, null, 'LOOSEN_ONLY', 'BOTH', '']) refuses(withEntry(k(bad)), /FACTOR_LIBRARY_K_SCALE_DIRECTION/, String(bad));
  const cap = (floor) => { const e = entry({ layer: 'RISK_LAYER_STATE', class: 'MACRO', use: 'CAP', input_scope: 'MARKET' }); if (floor === undefined) delete e.capFloor; else e.capFloor = floor; return e; };
  accepts(withEntry(cap(0.01)));
  accepts(withEntry(cap(1)));
  for (const bad of [undefined, null, 0, -0.1, '0.2', NaN, Infinity]) refuses(withEntry(cap(bad)), /FACTOR_LIBRARY_CAP_FLOOR/, String(bad));
});

// ── 已有条目与 NONCONFORMING ─────────────────────────────────────────────────

const LEGACY_ID = 'CN_A.SENT.ANALYST_REVISION_BREADTH';
const legacyWith = (patch, id = LEGACY_ID) => { const d = clone(RAW); Object.assign(d.factors.find((f) => f.factor_id === id), patch); return d; };

test('已有条目：带 conformance = NONCONFORMING_D4 的旧规则条目不被拒，即使它的 (class, layer, use, scope) 不在清单里', () => {
  const e = RAW.factors.find((f) => f.factor_id === LEGACY_ID);
  assert.ok(e && e.origin === 'LEGACY_RULE', '夹具前提：主库里有这条旧规则条目（P1 起它的类是 EARNINGS_REVISION、真实用途 RANK、NONCONFORMING_D4；下面把它改成 SENTIMENT 来演示「不在清单里的格子」）');
  assert.equal(allowed('SELECTION_CROSS_SECTION', 'SENTIMENT', 'RANK', 'SECURITY'), false);
  accepts(legacyWith({ class: 'SENTIMENT', use: 'RANK', input_scope: 'SECURITY', conformance: 'NONCONFORMING_D4', pit_status: 'HISTORICAL' }));
  accepts(legacyWith({ class: 'SENTIMENT', use: 'GATE_EXCLUDE_ONLY', input_scope: 'SECURITY', conformance: 'NONCONFORMING_D4', pit_status: 'HISTORICAL' }));
  // 同一条目声明 CONFORMING 却不在清单里 → 拒绝（标签不能撒谎）
  refuses(legacyWith({ class: 'SENTIMENT', use: 'RANK', input_scope: 'SECURITY', conformance: 'CONFORMING', pit_status: 'HISTORICAL' }), /FACTOR_LIBRARY_MATRIX/);
  // 列举的是 FACTOR_LIBRARY_CONFORMANCE 的格式，D 号任意
  accepts(legacyWith({ class: 'SENTIMENT', use: 'RANK', input_scope: 'SECURITY', conformance: 'NONCONFORMING_D12', pit_status: 'HISTORICAL' }));
});

test('已有条目：A2 迁移说明里的另外三条（QUALITY、VALUATION_GATE_INV、STOCK_BOOK_V4）同样可带 NONCONFORMING_D#', () => {
  for (const id of ['CN_A.QUALITY.STRUCTURAL_SCORE', 'CN_A.VALUE.VALUATION_GATE_INV', 'CN_A.COMPOSITE.STOCK_BOOK_V4']) {
    assert.ok(RAW.factors.some((f) => f.factor_id === id), id);
    accepts(legacyWith({ use: 'RANK', input_scope: 'SECURITY', conformance: 'NONCONFORMING_D4', pit_status: 'HISTORICAL' }, id), id);
  }
});

test('新条目不能靠 NONCONFORMING_<D#> 绕过清单：非旧规则 / 旧数据来源的条目带这个标签 → 拒绝', () => {
  for (const origin of ['HUMAN']) {
    refuses(withEntry(entry({ origin, class: 'SENTIMENT', use: 'RANK', input_scope: 'SECURITY', conformance: 'NONCONFORMING_D4' })), /FACTOR_LIBRARY_NONCONFORMING_NEW/, origin);
  }
});

const ROLE_FIELDS = ['use', 'input_scope', 'conformance', 'conformance_ref', 'direction', 'capFloor', 'pit_status', 'pit_evidence', 'real_use', 'use_evidence', 'verdict', 'use_refs', 'class_note_zh'];
const ORIGINAL_IDS = RAW.factors.filter((f) => f.origin === 'LEGACY_RULE').map((f) => f.factor_id);

test('P1 之后主库没有未迁移的旧规则条目（16 条都迁了）；校验器仍接受 P0 的「未迁移」形状（兼容），填上 NONCONFORMING_D# 后同样通过', () => {
  accepts(RAW);
  assert.equal(ORIGINAL_IDS.length, 16);
  assert.deepEqual(lib.unmigrated(RAW), []);
  const stripped = clone(RAW);
  for (const f of stripped.factors.filter((x) => x.origin === 'LEGACY_RULE')) for (const k of ROLE_FIELDS) delete f[k];
  accepts(stripped);
  assert.deepEqual(lib.unmigrated(stripped), [...ORIGINAL_IDS].sort(), '去掉角色字段后 16 条回到未迁移');
  const filled = clone(RAW);
  for (const f of filled.factors.filter((x) => x.origin === 'LEGACY_RULE')) Object.assign(f, { use: 'RANK', input_scope: 'SECURITY', conformance: 'NONCONFORMING_D4', pit_status: 'HISTORICAL' });
  accepts(filled);
});

test('P1 不改 P0 的钉版绑定：16 条旧规则条目的 source / code_refs 仍是 P0 钉住的提交（Ashare-V6 83ab3af1、smartflow 3b25fb61），真实用途另绑部署版（use_refs）', () => {
  for (const f of RAW.factors.filter((x) => x.origin === 'LEGACY_RULE')) {
    for (const b of [f.source, ...f.code_refs]) assert.ok(b.commit.startsWith(b.repo === 'smartflow' ? '3b25fb61' : '83ab3af1'), f.factor_id);
    for (const b of f.use_refs) assert.ok(b.commit.startsWith(b.repo === 'smartflow' ? 'd8baa7c0' : '6c38002a'), f.factor_id);
  }
});

// ── A3 / A5：加密、旧数据 ────────────────────────────────────────────────────

test('A3: market = CRYPTO 可登记，默认风控层；id 前缀 CRYPTO', () => {
  accepts(withEntry(entry({ market: 'CRYPTO', layer: 'RISK_LAYER_STATE', class: 'DERIVATIVES_STRUCTURE', use: 'K_SCALE', input_scope: 'MARKET', pit_status: 'FORWARD_ONLY' })));
  refuses(withEntry(entry({ market: 'CRYPTO', factor_id: 'US_EQUITY.TEST.FL_P0', layer: 'RISK_LAYER_STATE', class: 'MACRO', use: 'K_SCALE', input_scope: 'MARKET' })), /FACTOR_LIBRARY_ID_FORMAT|FACTOR_LIBRARY_MARKET/);
});

test('A5: origin = LEGACY_DATA 的补登记读数：只登记、不重新判定（dedupe LEGACY_BASELINE、evidence NOT_REJUDGED），可不带源文件绑定', () => {
  const ok = entry({ market: 'CRYPTO', layer: 'RISK_LAYER_STATE', class: 'DERIVATIVES_STRUCTURE', use: 'K_SCALE', input_scope: 'MARKET', origin: 'LEGACY_DATA', pit_status: 'FORWARD_ONLY',
    dedupe: { decision: 'LEGACY_BASELINE', reason_zh: '旧数据补登记' }, evidence: { state: 'NOT_REJUDGED', refs: [] } });
  accepts(withEntry(ok));
  refuses(withEntry({ ...ok, dedupe: { decision: 'NOT_EVALUATED', reason_zh: '合成' } }), /FACTOR_LIBRARY_/);
  refuses(withEntry({ ...ok, evidence: { state: 'NONE', refs: [] } }), /FACTOR_LIBRARY_/);
  refuses(withEntry({ ...ok, mining: { round_id: 'R', candidate_id: 'C' } }), /FACTOR_LIBRARY_MINING/);
});

// ── FL-2 / FL-3：挖掘沙箱 ────────────────────────────────────────────────────

const ROOT = path.join(__dirname, '..');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const EVIDENCE = fs.readFileSync(path.join(ROOT, 'docs', 'evidence', 'mining-operators-v1', 'CAUSALITY_EVIDENCE_V1.json'));
const PROOF = { evidence: JSON.parse(EVIDENCE), evidenceBytes: EVIDENCE };
const spaceBytes = (readings, market = 'CN_A') => Buffer.from(JSON.stringify({ schema: 'MINING_SPACE_V1', space_ref: 'MS-FL-P0', market, readings,
  operators: ['rank'], constants: [1], lookbacks: [5], holding_periods: [5], max_tokens: 20, max_depth: 5,
  operator_evidence: { path: 'docs/evidence/mining-operators-v1/CAUSALITY_EVIDENCE_V1.json', sha256: sha(EVIDENCE) } }));
const reading = (patch = {}) => ({ name: 'turnover_f', dataset_id: 'V6_CN_STOCK_DAILY_BASIC', pit_available_at: 'CLOSE_DATED_NEXT_OPEN_USABLE (backfill convention)', ...patch });
const codeOf = (re) => (e) => { assert.match(e.message, re); return true; };

const RISK_ID = 'CN_A.TEST.RISK_STATE';
const CRYPTO_ID = 'CRYPTO.TEST.FUNDING';
const SEL_ID = 'CN_A.TEST.SELECTION_RANK';
const libraryDoc = () => lib.validate(withEntry(
  entry({ factor_id: RISK_ID, layer: 'RISK_LAYER_STATE', class: 'MACRO', use: 'K_SCALE', input_scope: 'MARKET' }),
  entry({ factor_id: CRYPTO_ID, market: 'CRYPTO', layer: 'RISK_LAYER_STATE', class: 'DERIVATIVES_STRUCTURE', use: 'K_SCALE', input_scope: 'MARKET', pit_status: 'FORWARD_ONLY' }),
  entry({ factor_id: SEL_ID, class: 'MOMENTUM', use: 'RANK', input_scope: 'SECURITY' }),
));

test('FL-2: 挖掘沙箱拒绝 RISK_LAYER_STATE 条目作为输入；选股排序条目照常通过', () => {
  const library = libraryDoc();
  assert.throws(() => space.parseSpace(spaceBytes([reading({ factor_id: RISK_ID })]), PROOF, { library }), codeOf(/MINE_SPACE_READING_RISK_LAYER_STATE/));
  assert.equal(space.parseSpace(spaceBytes([reading({ factor_id: SEL_ID })]), PROOF, { library }).readings[0].factor_id, SEL_ID);
  assert.equal(space.parseSpace(spaceBytes([reading()]), PROOF, { library }).readings.length, 1, '不引用因子库的读数不受影响');
});

test('FL-3: market = CRYPTO 的条目不能出现在任何 MINING_SPACE 里（不论空间的 market 写什么）', () => {
  const library = libraryDoc();
  for (const market of ['CN_A', 'US']) {
    assert.throws(() => space.parseSpace(spaceBytes([reading({ factor_id: CRYPTO_ID })], market), PROOF, { library }), codeOf(/MINE_SPACE_READING_CRYPTO_NOT_MINABLE/), market);
  }
  // 市场写 CRYPTO 的空间本身就被拒（FIX 2），不必等到逐条检查
  assert.throws(() => space.parseSpace(spaceBytes([reading({ factor_id: CRYPTO_ID })], 'CRYPTO'), PROOF, { library }), codeOf(/MINE_SPACE_MARKET_CRYPTO_NOT_OPEN/));
});

test('FL-2/FL-3: 引用不存在的因子库条目、或市场对不上的条目 → 拒绝', () => {
  const library = libraryDoc();
  assert.throws(() => space.parseSpace(spaceBytes([reading({ factor_id: 'CN_A.NO.SUCH_FACTOR' })]), PROOF, { library }), codeOf(/MINE_SPACE_READING_FACTOR_UNKNOWN/));
  assert.throws(() => space.parseSpace(spaceBytes([reading({ factor_id: SEL_ID })], 'US'), PROOF, { library }), codeOf(/MINE_SPACE_READING_FACTOR_MARKET/));
});

test('FL-2/FL-3: 因子库给挖掘用的判定函数 miningEligible：只有非 CRYPTO、非 RISK_LAYER_STATE 的条目可入挖掘', () => {
  const doc = libraryDoc();
  const get = (id) => doc.factors.find((f) => f.factor_id === id);
  assert.equal(lib.miningEligible(get(RISK_ID)), false);
  assert.equal(lib.miningEligible(get(CRYPTO_ID)), false);
  assert.equal(lib.miningEligible(get(SEL_ID)), true);
});

// ── FIX 1：选股层两行不收 MARKET 范围（三层合同 §1：不得用宏观 / 情绪 / 结构读数做选股依据；INDUSTRY 留给主线）──

test('FIX 1: SELECTION × RANK × MARKET 拒绝；SELECTION × GATE_EXCLUDE_ONLY × MARKET 拒绝；SECURITY / INDUSTRY 照收', () => {
  for (const cls of ROW_RANK) {
    refuses(withEntry(entry({ class: cls, use: 'RANK', input_scope: 'MARKET' })), /FACTOR_LIBRARY_MATRIX/, `RANK ${cls} MARKET`);
    for (const scope of ['SECURITY', 'INDUSTRY']) accepts(withEntry(entry({ class: cls, use: 'RANK', input_scope: scope })), `RANK ${cls} ${scope}`);
  }
  for (const cls of ROW_GATE) {
    refuses(withEntry(entry({ class: cls, use: 'GATE_EXCLUDE_ONLY', input_scope: 'MARKET' })), /FACTOR_LIBRARY_MATRIX/, `GATE ${cls} MARKET`);
    for (const scope of ['SECURITY', 'INDUSTRY']) accepts(withEntry(entry({ class: cls, use: 'GATE_EXCLUDE_ONLY', input_scope: scope })), `GATE ${cls} ${scope}`);
  }
  // 风控层的 MARKET 不受影响
  accepts(withEntry(entry({ layer: 'RISK_LAYER_STATE', class: 'MACRO', use: 'K_SCALE', input_scope: 'MARKET' })));
});

// ── FIX 2：CRYPTO 挖掘空间（A3：挖掘沙箱不开加密）──

test('FIX 2: parseSpace 拒绝 market = CRYPTO 的任何空间；CN_A、US 不受影响', () => {
  assert.throws(() => space.parseSpace(spaceBytes([reading()], 'CRYPTO'), PROOF), codeOf(/MINE_SPACE_MARKET_CRYPTO_NOT_OPEN/));
  assert.equal(space.parseSpace(spaceBytes([reading()], 'CN_A'), PROOF).market, 'CN_A');
  assert.ok(!space.MARKETS.includes('CRYPTO'), 'MARKETS 不再含 CRYPTO');
});
