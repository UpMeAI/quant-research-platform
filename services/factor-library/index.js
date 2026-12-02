'use strict';

/**
 * 因子库 FACTOR_LIBRARY_V1 —— 研究框架修订 2026-11-16（因子库与 AI 自动挖掘因子）已签字修订（签字文本 fd22876f，签字页 SIGNATURE_1 39f8c17c）§2；P0（协调会话 11-16 批准，不含挖掘）。
 * 合同 docs/contracts/FACTOR_LIBRARY_V1.md。
 *
 * 一个生产者：config/research_factor_library.v1.json 只由本模块写出（build.js --write），不手改；测试核对提交的字节等于 build() 的输出。
 * 本模块：结构校验（validate / parse）、按 legacy.js 构建（build / bytes）、源文件核对（bindingsOf / verifyBinding，只读 git show）。
 * 相关性与去重的纯函数在 ./correlation.js。
 *
 *   - 层只开 SELECTION_CROSS_SECTION；class 取八类，OTHER 必须写理由；origin、status 取枚举；
 *   - formula 只收代码引用 CF:<repo>:<path>#<entry>；DSL 文本留给 P1（MINING_SPACE_V1），P0 一律拒绝（FACTOR_LIBRARY_FORMULA_DSL_RESERVED）；
 *   - mechanism_id 写了就必须在机制登记表里（research-mechanism-register isRegistered）；
 *   - LEGACY_RULE 必须绑定源文件（repo、40 位 commit、path、sha256、extract），dedupe 只能是 LEGACY_BASELINE、evidence 只能是 NOT_REJUDGED（不重新判定）；
 *   - 合成分的分量必须已登记，分量自己写的 weight_in_rule 必须与合成分一致；
 *   - 读不到的事实写进 unverified[]，不填 0、不猜。
 * production_effect: NONE。不读行情，不写任何生产路径；不调用任何模型接口。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { validateRecord } = require('../../schemas');
const mech = require('../research-mechanism-register');
const legacy = require('./legacy');

const ROOT = path.join(__dirname, '..', '..');
const FILE = path.join(ROOT, 'config', 'research_factor_library.v1.json');
const LIBRARY_PATH = 'config/research_factor_library.v1.json';
const SCHEMA = 'FACTOR_LIBRARY_V1';
const ENTRY_SCHEMA = 'FACTOR_LIBRARY_ENTRY_V1';
const PRODUCER = 'services/factor-library';

/**
 * 绑定的修订：Owner 2026-11-16 23:50 CST 签字（签字页 SIGNATURE_1），签的是修订 4（fd22876f）。按签字页与签字文本的 path + sha256 绑定，
 * 做法同 services/research-framework-amendment-20261112-addendum-1（QRP #92）。此前绑的是草稿 ddeb2eea（P0，未签字）。
 */
const CONTRACT_REF = Object.freeze({
  path: 'artifacts/coordinator/RESEARCH_FRAMEWORK_AMENDMENT_20261116_SIGNATURE_1.md',
  sha256: '39f8c17cd569f8eadf7bd18102997cc19b421959aec36fae98c1b1a20fbcd3fb',
  state: 'SIGNED',
  effective_from: '2026-11-16T23:50:00+08:00',
  texts: Object.freeze([Object.freeze({ id: 'SIGNED_TEXT_REV_4',
    path: 'artifacts/coordinator/RESEARCH_FRAMEWORK_AMENDMENT_20261116_FACTOR_LIBRARY_AI_MINING.signed.fd22876f.md',
    sha256: 'fd22876f6a690b52b07429f333d2545d8fedb5d285dccd3fd3f5a1ecd9f00c80' })]),
  sections: Object.freeze(['§2', '§3.6', '§8']),
  ref_zh: '协调会话目录的文件，不在 git 里，按 sha256 绑定；Owner 2026-11-16 23:50「签研究修订（默认）」，EFFECTIVE_FROM 2026-11-16T23:50:00+08:00',
});

const LAYERS = Object.freeze(['SELECTION_CROSS_SECTION', 'RISK_LAYER_STATE']);
/** class 是标签，不授予用途（FACTOR_LIBRARY_ROLES_REGIME_V1 A2）：原有七类 + OTHER + 新增十三类（修订 5 加 INDUSTRY_CYCLE_CHANGE）。 */
const CLASSES = Object.freeze(['VALUE', 'QUALITY', 'MOMENTUM', 'LOW_VOL', 'LIQUIDITY', 'SENTIMENT', 'VOLUME_PRICE', 'OTHER',
  'MAINLINE', 'GROWTH', 'EARNINGS_REVISION', 'SIZE', 'TREND', 'REVERSAL', 'FLOW', 'CROWDING', 'EVENT', 'MACRO', 'INDUSTRY_CYCLE', 'DERIVATIVES_STRUCTURE', 'INDUSTRY_CYCLE_CHANGE']);
const USES = Object.freeze(['RANK', 'GATE_EXCLUDE_ONLY', 'K_SCALE', 'CAP']);
const INPUT_SCOPES = Object.freeze(['SECURITY', 'INDUSTRY', 'MARKET']);
const PIT_STATUSES = Object.freeze(['HISTORICAL', 'FORWARD_ONLY', 'UNKNOWN']);
const CONFORMANCE = /^(CONFORMING|NONCONFORMING_D[0-9]+)$/;
/**
 * A2 允许清单（签字文本 1896eb5a，三层合同 §1，修订 1、修订 3 T1）。不在清单里的 (layer, use, class, input_scope) 组合，新条目一律拒绝。
 * 选股层两行只收 input_scope SECURITY、INDUSTRY：三层合同 §1 不许用 MARKET 层面的宏观 / 情绪 / 结构读数做选股依据（plan-coord 审阅 FIX 1）；INDUSTRY 留给主线。
 */
const ALLOW_LIST = Object.freeze([
  Object.freeze({ layer: 'SELECTION_CROSS_SECTION', uses: ['RANK'], classes: ['MAINLINE', 'MOMENTUM', 'TREND', 'REVERSAL', 'VOLUME_PRICE', 'LOW_VOL', 'LIQUIDITY'], scopes: ['SECURITY', 'INDUSTRY'] }),
  Object.freeze({ layer: 'SELECTION_CROSS_SECTION', uses: ['GATE_EXCLUDE_ONLY'], classes: ['VALUE', 'QUALITY', 'GROWTH', 'EARNINGS_REVISION'], scopes: ['SECURITY', 'INDUSTRY'] }),
  Object.freeze({ layer: 'RISK_LAYER_STATE', uses: ['K_SCALE', 'CAP'], classes: ['MACRO', 'SENTIMENT', 'FLOW', 'CROWDING', 'INDUSTRY_CYCLE', 'DERIVATIVES_STRUCTURE', 'TREND', 'LOW_VOL', 'LIQUIDITY'], scopes: ['MARKET', 'INDUSTRY'] }),
]);
const matrixAllows = (f) => ALLOW_LIST.some((r) => r.layer === f.layer && r.uses.includes(f.use) && r.classes.includes(f.class) && r.scopes.includes(f.input_scope)) || (inExpectationCell(f) && (EXPECTATION_CELL.statuses.includes(f.status) || (f.status === 'LIVE_IN_RULE' && validSignatureRecord(f.signature_record))));
/**
 * THREE_LAYER 修订 5（EXPECTATION_RANKING_V1，Owner 签字 11-30，签字文本 0540d346）新增的一格，条件由代码强制，不靠人工核对：
 * SELECTION_CROSS_SECTION × RANK × {EARNINGS_REVISION, INDUSTRY_CYCLE_CHANGE} × {SECURITY, INDUSTRY}，只限 market = CN_A；
 * status ∈ {CANDIDATE, RESEARCH, RETIRED}（RETIRED：升格过的条目要能退役，裁定 (b)）；LIVE_IN_RULE 必须带 signature_record（.signed 记录的 path + sha256），没有就拒绝；
 * 带记录的 LIVE_IN_RULE 任何来源都接受（裁定 (a)，SG-1），#218 的「新来源不能是 LIVE_IN_RULE」对其他格子不变。美股、加密不受影响。
 * 校验器只核对 signature_record 的格式；读文件、核 sha、确认是 .signed 记录是升格步骤的要求（裁定 (c)）。
 */
const EXPECTATION_CELL = Object.freeze({ layer: 'SELECTION_CROSS_SECTION', use: 'RANK', classes: ['EARNINGS_REVISION', 'INDUSTRY_CYCLE_CHANGE'], scopes: ['SECURITY', 'INDUSTRY'], market: 'CN_A', statuses: ['CANDIDATE', 'RESEARCH', 'RETIRED'] });
const inExpectationCell = (f) => f.layer === EXPECTATION_CELL.layer && f.use === EXPECTATION_CELL.use && EXPECTATION_CELL.classes.includes(f.class)
  && EXPECTATION_CELL.scopes.includes(f.input_scope) && f.market === EXPECTATION_CELL.market;
const SIGNATURE_PATH = /\.signed(\.[0-9a-f]{8})?\.md$/;
const validSignatureRecord = (r) => isObjectLike(r) && typeof r.path === 'string' && !r.path.startsWith('/') && !r.path.includes('..') && SIGNATURE_PATH.test(r.path) && /^[0-9a-f]{64}$/.test(r.sha256 || '');
const isObjectLike = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ROLE_KEYS = Object.freeze(['use', 'input_scope', 'conformance', 'pit_status']);
/** P1：F1 四个条目（以及迁移时发现与预期有差别的条目）的结论。 */
const VERDICT_STATES = Object.freeze(['CONFIRMED', 'CONFIRMED_WITH_DIFFERENCE']);

const ORIGINS = Object.freeze(['LEGACY_RULE', 'HUMAN', 'AI_MINED_LLM', 'AI_MINED_GP', 'LEGACY_DATA']);
const STATUSES = Object.freeze(['LIVE_IN_RULE', 'RESEARCH', 'CANDIDATE', 'RETIRED']);
const MARKETS = Object.freeze(['CN_A', 'US_EQUITY', 'CRYPTO']);
const HORIZON_STATES = Object.freeze(['DEFINED', 'NOT_DEFINED_BY_SOURCE']);
const CORRELATION_STATES = Object.freeze(['NOT_COMPUTED', 'COMPUTED']);
const DEDUPE_DECISIONS = Object.freeze(['LEGACY_BASELINE', 'NOT_EVALUATED', 'NO_CONFLICT', 'KEEP_NEW', 'KEEP_EXISTING', 'ORTHOGONALISED']);
const BINDING_ROLES = Object.freeze(['RULE_RECORD', 'CODE', 'RETIREMENT', 'PARAMETER_RECORD']);
const EXTRACT_KINDS = Object.freeze(['JSON_POINTER', 'TEXT']);
/** 兄弟仓的本机位置：环境变量优先，否则取 QRP 仓的同级目录。 */
const REPO_ROOTS = Object.freeze({
  'ashare-v6': Object.freeze({ env: 'QRP_V6_ROOT', sibling: 'Ashare-V6' }),
  smartflow: Object.freeze({ env: 'QRP_SMARTFLOW_ROOT', sibling: 'smartflow' }),
});

/**
 * §2.3 相关性去重的门槛：|ρ| > 0.7（截面值相关或因子收益相关取较大者）。0.7 是协调会话在评论串里答复 Owner 的数（「约 0.7」），
 * 草稿写「冻结时写定」，所以标 PENDING_FREEZE；G-MINE 第 8 项读这里，冻结前 G-MINE 整体失败即关。
 */
const DEDUPE = Object.freeze({ RHO_MAX: 0.7, rule: 'ABS_RHO_GT_THRESHOLD_CONFLICTS', state: 'PENDING_FREEZE', source: '签字文本 fd22876f §2.3' });

const FACTOR_ID = /^(CN_A|US_EQUITY|CRYPTO)(_[A-Z0-9]+)?\.[A-Z0-9_]+\.[A-Z0-9_]+$/;
const CODE_REF = /^CF:([a-z0-9][a-z0-9-]*):([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)#([A-Za-z_$][A-Za-z0-9_$.]*)$/;
const INPUT = /^[A-Z][A-Z0-9_]*:[A-Za-z0-9_.]+$/;
const SHA64 = /^[0-9a-f]{64}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const BEIJING = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?\+08:00$/;

class FactorLibraryError extends Error {
  constructor(code, detail) { super(detail ? `${code}:${detail}` : code); this.code = code; this.detail = detail || null; }
}
const fail = (code, detail) => { throw new FactorLibraryError(code, detail); };
const need = (ok, code, detail) => { if (!ok) fail(code, detail); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const oneLine = (v) => isText(v) && !/[\r\n]/.test(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const deepFreeze = (v) => { if (v && typeof v === 'object') { Object.values(v).forEach(deepFreeze); Object.freeze(v); } return v; };
const clone = (v) => JSON.parse(JSON.stringify(v));
/** 键排序的 JSON（比较 extract 值时不受键序影响）。 */
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : isObject(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));

// ── 校验 ──────────────────────────────────────────────────────────────────────

function validateExtract(list, where) {
  need(Array.isArray(list), 'FACTOR_LIBRARY_SOURCE', `${where}.extract`);
  list.forEach((x, i) => {
    need(isObject(x) && EXTRACT_KINDS.includes(x.kind), 'FACTOR_LIBRARY_SOURCE', `${where}.extract[${i}].kind`);
    if (x.kind === 'JSON_POINTER') need(typeof x.pointer === 'string' && (x.pointer === '' || x.pointer.startsWith('/')) && x.value !== undefined, 'FACTOR_LIBRARY_SOURCE', `${where}.extract[${i}]`);
    else need(isText(x.contains), 'FACTOR_LIBRARY_SOURCE', `${where}.extract[${i}].contains`);
  });
}

function validateBinding(b, where) {
  need(isObject(b), 'FACTOR_LIBRARY_SOURCE', where);
  need(Object.prototype.hasOwnProperty.call(REPO_ROOTS, b.repo), 'FACTOR_LIBRARY_SOURCE', `${where}.repo:${b.repo}`);
  need(SHA40.test(b.commit || ''), 'FACTOR_LIBRARY_SOURCE', `${where}.commit`);
  need(isText(b.path) && !b.path.startsWith('/') && !b.path.includes('..'), 'FACTOR_LIBRARY_SOURCE', `${where}.path`);
  need(SHA64.test(b.sha256 || ''), 'FACTOR_LIBRARY_SOURCE', `${where}.sha256`);
  need(BINDING_ROLES.includes(b.role), 'FACTOR_LIBRARY_SOURCE', `${where}.role:${b.role}`);
  need(b.entry === null || isText(b.entry), 'FACTOR_LIBRARY_SOURCE', `${where}.entry`);
  // P1：部署提交上的绑定带行号（片段必须落在这一行）；老绑定没有 line，照旧
  need(b.line === undefined || (Number.isInteger(b.line) && b.line > 0), 'FACTOR_LIBRARY_SOURCE', `${where}.line`);
  need(b.note === undefined || isText(b.note), 'FACTOR_LIBRARY_SOURCE', `${where}.note`);
  validateExtract(b.extract, where);
}

/** 旧规则条目还没迁移（P1 才迁）：origin = LEGACY_RULE 且四个角色字段、direction、capFloor 一个都没有。 */
const isUnmigrated = (f) => f.origin === 'LEGACY_RULE' && ROLE_KEYS.every((k) => f[k] === undefined) && f.direction == null && f.capFloor == null;

/**
 * FACTOR_LIBRARY_ROLES_REGIME_V1（A1、A2、A3）：use、input_scope、conformance、pit_status 的取值与 A2 允许清单。
 *   - 新条目（所有不是 LEGACY_RULE / LEGACY_DATA 的来源，以及带 CONFORMING 的条目）按允许清单校验，清单外的组合拒绝；
 *   - 带 conformance = NONCONFORMING_<D#> 的条目只能是已有来源（LEGACY_RULE、LEGACY_DATA），不按清单拒（因子库记录真实用途）；新条目不能靠这个标签绕过；
 *   - 旧规则条目四个字段都没有 = 未迁移，P0 接受，P1 迁移（unmigrated() 列出）。
 */
function validateRoles(f, where) {
  if (isUnmigrated(f)) return;
  for (const k of ROLE_KEYS) need(f[k] !== undefined && f[k] !== null, 'FACTOR_LIBRARY_ROLE_FIELDS_REQUIRED', `${where}.${k}`);
  need(USES.includes(f.use), 'FACTOR_LIBRARY_USE', `${where}:${f.use}`);
  need(INPUT_SCOPES.includes(f.input_scope), 'FACTOR_LIBRARY_INPUT_SCOPE', `${where}:${f.input_scope}`);
  need(typeof f.conformance === 'string' && CONFORMANCE.test(f.conformance), 'FACTOR_LIBRARY_CONFORMANCE', `${where}:${f.conformance}`);
  need(PIT_STATUSES.includes(f.pit_status), 'FACTOR_LIBRARY_PIT_STATUS', `${where}:${f.pit_status}`);
  need(f.direction == null || f.direction === 'TIGHTEN_ONLY', 'FACTOR_LIBRARY_K_SCALE_DIRECTION', `${where}:${f.direction}`);
  need(f.capFloor == null || (isNum(f.capFloor) && f.capFloor > 0), 'FACTOR_LIBRARY_CAP_FLOOR', `${where}:${f.capFloor}`);
  if (f.conformance !== 'CONFORMING') {
    need(f.origin === 'LEGACY_RULE' || f.origin === 'LEGACY_DATA', 'FACTOR_LIBRARY_NONCONFORMING_NEW', `${where}:新条目不能标 ${f.conformance}，只有已有的旧规则 / 旧数据条目可以`);
    return;
  }
  need(!((f.class === 'FLOW' || f.class === 'CROWDING') && f.input_scope === 'SECURITY'), 'FACTOR_LIBRARY_FLOW_CROWDING_SECURITY', `${where}:单个标的的 ${f.class} 按 VOLUME_PRICE 登记`);
  need(!(f.use === 'GATE_EXCLUDE_ONLY' && f.market === 'CRYPTO'), 'FACTOR_LIBRARY_GATE_CRYPTO', `${where}:加密没有初筛`);
  need(matrixAllows(f), 'FACTOR_LIBRARY_MATRIX', `${where}:${f.layer} × ${f.class} × ${f.use} × ${f.input_scope} 不在 A2 允许清单里`);
  if (f.use === 'K_SCALE') need(f.direction === 'TIGHTEN_ONLY', 'FACTOR_LIBRARY_K_SCALE_DIRECTION', `${where}:K_SCALE 只能收紧`);
  if (f.use === 'CAP') need(isNum(f.capFloor) && f.capFloor > 0, 'FACTOR_LIBRARY_CAP_FLOOR', `${where}:CAP 的 capFloor 必须 > 0`);
}

function validateEntry(f, where, known) {
  need(isObject(f), 'FACTOR_LIBRARY_FIELD', where);
  const structural = validateRecord(f, ENTRY_SCHEMA);
  for (const p of structural.problems) {
    const [kind, rest] = p.split(':');
    const field = String(rest || '').split(' ')[0];
    if (kind === 'MISSING') fail('FACTOR_LIBRARY_MISSING', `${where}.${field}`);
  }
  if (!structural.ok) fail('FACTOR_LIBRARY_FIELD', `${where}:${structural.problems.join(',')}`);

  need(FACTOR_ID.test(f.factor_id), 'FACTOR_LIBRARY_ID_FORMAT', `${where}:${f.factor_id}`);
  need(MARKETS.includes(f.market), 'FACTOR_LIBRARY_MARKET', `${where}:${f.market}`);
  need(f.factor_id.startsWith(`${f.market}.`) || f.factor_id.startsWith(`${f.market}_`), 'FACTOR_LIBRARY_ID_FORMAT', `${where}:${f.factor_id} 的前缀要和 market ${f.market} 一致`);
  need(LAYERS.includes(f.layer), 'FACTOR_LIBRARY_LAYER', `${where}:${f.layer}`);
  need(isObject(f.universe) && isText(f.universe.id) && isText(f.universe.version) && oneLine(f.universe.definition_zh), 'FACTOR_LIBRARY_FIELD', `${where}.universe`);
  need(CLASSES.includes(f.class), 'FACTOR_LIBRARY_CLASS_UNKNOWN', `${where}:${f.class}`);
  need(f.class === 'OTHER' ? oneLine(f.class_reason_zh) : f.class_reason_zh === null, 'FACTOR_LIBRARY_CLASS_OTHER_REASON', `${where}:${f.class}`);
  for (const key of ['definition_zh', 'pit_available_at', 'economic_logic_zh']) need(oneLine(f[key]), 'FACTOR_LIBRARY_FIELD', `${where}.${key}`);

  // 公式：P0 只收代码引用；其余文本都当作 DSL，留给 P1
  if (!f.formula.startsWith('CF:')) fail('FACTOR_LIBRARY_FORMULA_DSL_RESERVED', `${where}:P0 只收 CF:<repo>:<path>#<entry>`);
  need(CODE_REF.test(f.formula), 'FACTOR_LIBRARY_FORMULA', `${where}:${f.formula}`);

  need(f.inputs.length > 0 && f.inputs.every(isText), 'FACTOR_LIBRARY_FIELD', `${where}.inputs`);
  for (const input of f.inputs) need(INPUT.test(input), 'FACTOR_LIBRARY_INPUT', `${where}:${input}`);

  const h = f.horizon;
  need(HORIZON_STATES.includes(h.state) && oneLine(h.note_zh), 'FACTOR_LIBRARY_HORIZON', where);
  if (h.state === 'DEFINED') need(Number.isInteger(h.trading_days) && h.trading_days > 0, 'FACTOR_LIBRARY_HORIZON', `${where}.trading_days`);
  else need(h.trading_days === null, 'FACTOR_LIBRARY_HORIZON', `${where}.trading_days`);

  need(ORIGINS.includes(f.origin), 'FACTOR_LIBRARY_ORIGIN_UNKNOWN', `${where}:${f.origin}`);
  if (f.origin.startsWith('AI_MINED_')) {
    need(isObject(f.mining) && isText(f.mining.round_id) && isText(f.mining.candidate_id), 'FACTOR_LIBRARY_MINING', `${where}:挖掘因子要写轮次与候选编号`);
  } else need(f.mining === null, 'FACTOR_LIBRARY_MINING', `${where}:非挖掘因子不写 mining`);
  need(STATUSES.includes(f.status), 'FACTOR_LIBRARY_STATUS', `${where}:${f.status}`);
  // 修订 5：signature_record 写了就要格式对；新格子里的 LIVE_IN_RULE 必须带（先于下面按来源分支的状态检查，没有记录时给出明确的错误码）
  if (f.signature_record !== undefined && f.signature_record !== null) need(validSignatureRecord(f.signature_record), 'FACTOR_LIBRARY_SIGNATURE_RECORD_INVALID', `${where}:要 { path（.signed 记录）, sha256（64 位小写十六进制）}`);
  if (f.status === 'LIVE_IN_RULE' && f.conformance === 'CONFORMING' && inExpectationCell(f)) need(f.signature_record != null, 'FACTOR_LIBRARY_SIGNATURE_RECORD_REQUIRED', `${where}:修订 5 的新格子里 LIVE_IN_RULE 必须带 signature_record（SG-1）`);

  if (f.mechanism_id !== null) need(mech.isRegistered(f.mechanism_id), 'FACTOR_LIBRARY_MECHANISM_UNKNOWN', `${where}:${f.mechanism_id}`);

  const c = f.correlation;
  need(CORRELATION_STATES.includes(c.state), 'FACTOR_LIBRARY_CORRELATION', `${where}.state`);
  if (c.state === 'NOT_COMPUTED') need(oneLine(c.reason_zh), 'FACTOR_LIBRARY_CORRELATION', `${where}.reason_zh`);
  else {
    need(isObject(c.reference_window) && isText(c.reference_window.from) && isText(c.reference_window.to) && SHA64.test(c.code_sha256 || '') && Array.isArray(c.pairs),
      'FACTOR_LIBRARY_CORRELATION', where);
    for (const p of c.pairs) {
      need(isObject(p) && known.has(p.factor_id) && [p.rho_cross_section, p.rho_returns].every((r) => r === 'UNKNOWN' || (isNum(r) && Math.abs(r) <= 1)), 'FACTOR_LIBRARY_CORRELATION', `${where}.pairs`);
    }
  }
  need(DEDUPE_DECISIONS.includes(f.dedupe.decision), 'FACTOR_LIBRARY_DEDUPE', `${where}:${f.dedupe.decision}`);
  need(isText(f.evidence.state) && Array.isArray(f.evidence.refs), 'FACTOR_LIBRARY_FIELD', `${where}.evidence`);

  if (f.origin === 'LEGACY_RULE') {
    need(isObject(f.source), 'FACTOR_LIBRARY_SOURCE', `${where}:旧规则因子必须绑定源文件`);
    validateBinding(f.source, `${where}.source`);
    need(f.source.extract.length > 0, 'FACTOR_LIBRARY_SOURCE', `${where}.source.extract`);
    need(f.formula.split(':')[1] === f.source.repo || f.code_refs.some((b) => b.repo === f.formula.split(':')[1]), 'FACTOR_LIBRARY_FORMULA', `${where}:公式的仓要和绑定的源文件一致`);
    need(f.dedupe.decision === 'LEGACY_BASELINE' && f.evidence.state === 'NOT_REJUDGED', 'FACTOR_LIBRARY_LEGACY_REJUDGED', where);
    need(f.status === 'LIVE_IN_RULE' || f.status === 'RETIRED', 'FACTOR_LIBRARY_STATUS', `${where}:旧规则因子只能是 LIVE_IN_RULE 或 RETIRED`);
  } else if (f.origin === 'LEGACY_DATA') {
    // A5：只补登记、不判定、不改用途；源文件绑定可有可无，但有就按钉版核对
    need(f.source === null || isObject(f.source), 'FACTOR_LIBRARY_SOURCE', where);
    if (f.source !== null) validateBinding(f.source, `${where}.source`);
    need(f.dedupe.decision === 'LEGACY_BASELINE' && f.evidence.state === 'NOT_REJUDGED', 'FACTOR_LIBRARY_LEGACY_REJUDGED', where);
  } else {
    need(f.source === null || isObject(f.source), 'FACTOR_LIBRARY_SOURCE', where);
    if (f.source !== null) validateBinding(f.source, `${where}.source`);
    need(f.dedupe.decision !== 'LEGACY_BASELINE' && f.evidence.state !== 'NOT_REJUDGED', 'FACTOR_LIBRARY_DEDUPE', `${where}:只有旧规则因子是基准`);
    need(f.status !== 'LIVE_IN_RULE' || (inExpectationCell(f) && validSignatureRecord(f.signature_record)), 'FACTOR_LIBRARY_STATUS', `${where}:只有补登记的旧规则因子是 LIVE_IN_RULE（新因子上线照旧走 K2、封存、签字）；唯一例外是修订 5 新格子里带 signature_record 的条目`);
  }
  validateRoles(f, where);
  f.code_refs.forEach((b, i) => validateBinding(b, `${where}.code_refs[${i}]`));
  // P1（FACTOR_LIBRARY_ROLES_REGIME_V1 A2 迁移、A5 补登记）：真实用途的证据绑定（部署提交上的 file:line）与 F1 结论
  if (f.use_refs !== undefined) { need(Array.isArray(f.use_refs), 'FACTOR_LIBRARY_SOURCE', `${where}.use_refs`); f.use_refs.forEach((b, i) => validateBinding(b, `${where}.use_refs[${i}]`)); }
  if (f.real_use !== undefined) need(oneLine(f.real_use), 'FACTOR_LIBRARY_REAL_USE', where);
  if (f.use_evidence !== undefined) need(oneLine(f.use_evidence), 'FACTOR_LIBRARY_REAL_USE', `${where}.use_evidence`);
  if (f.verdict !== undefined) need(VERDICT_STATES.includes(f.verdict.state) && oneLine(f.verdict.expected_zh) && oneLine(f.verdict.actual_zh), 'FACTOR_LIBRARY_VERDICT', where);
  need(f.rule_ref === null || (isObject(f.rule_ref) && isText(f.rule_ref.key) && isText(f.rule_ref.version) && isText(f.rule_ref.authority_state)), 'FACTOR_LIBRARY_FIELD', `${where}.rule_ref`);
  f.unverified.forEach((u, i) => need(isObject(u) && isText(u.field) && oneLine(u.reason_zh), 'FACTOR_LIBRARY_FIELD', `${where}.unverified[${i}]`));
}

/** 合成分与分量的一致性：分量已登记、权重是有限数；分量写的 weight_in_rule 指向的合成分里有它，权重与分量名一致。 */
function validateComposites(factors) {
  const byId = new Map(factors.map((f) => [f.factor_id, f]));
  for (const f of factors) {
    if (f.composite !== null) {
      const c = f.composite;
      need(isObject(c) && Array.isArray(c.components) && c.components.length > 0 && oneLine(c.aggregation_zh) && isText(c.missing_rule), 'FACTOR_LIBRARY_COMPOSITE', f.factor_id);
      for (const part of c.components) {
        need(isObject(part) && byId.has(part.factor_id) && part.factor_id !== f.factor_id && isNum(part.weight) && isText(part.rule_component), 'FACTOR_LIBRARY_COMPOSITE', `${f.factor_id}→${part && part.factor_id}`);
        const w = byId.get(part.factor_id).weight_in_rule;
        need(w && w.composite_factor_id === f.factor_id && w.weight === part.weight && w.rule_component === part.rule_component, 'FACTOR_LIBRARY_COMPOSITE', `${f.factor_id}→${part.factor_id}:weight_in_rule`);
      }
    }
    if (f.weight_in_rule !== null) {
      const w = f.weight_in_rule;
      need(isObject(w) && byId.has(w.composite_factor_id) && isNum(w.weight) && isText(w.rule_component), 'FACTOR_LIBRARY_COMPOSITE', `${f.factor_id}.weight_in_rule`);
      const comp = byId.get(w.composite_factor_id).composite;
      const part = comp && comp.components.find((p) => p.factor_id === f.factor_id);
      need(part && part.weight === w.weight && part.rule_component === w.rule_component, 'FACTOR_LIBRARY_COMPOSITE', `${f.factor_id}.weight_in_rule`);
    }
  }
}

/** 校验一份因子库（对象），返回深冻结的副本；不合规就抛 FACTOR_LIBRARY_*。 */
function validate(doc) {
  need(isObject(doc) && doc.schema === SCHEMA, 'FACTOR_LIBRARY_CONTRACT_INVALID', doc && doc.schema);
  const top = validateRecord(doc, SCHEMA);
  if (!top.ok) fail('FACTOR_LIBRARY_FIELD', top.problems.join(','));
  const ref = doc.contract_ref;
  need(isObject(ref) && ref.path === CONTRACT_REF.path && ref.sha256 === CONTRACT_REF.sha256 && ref.state === CONTRACT_REF.state
    && ref.effective_from === CONTRACT_REF.effective_from && JSON.stringify(ref.texts) === JSON.stringify(CONTRACT_REF.texts), 'FACTOR_LIBRARY_FIELD', 'contract_ref');
  need(doc.producer === PRODUCER, 'FACTOR_LIBRARY_FIELD', 'producer');
  need(doc.production_effect === 'NONE', 'FACTOR_LIBRARY_FIELD', 'production_effect');
  need(BEIJING.test(doc.registered_at) && isText(doc.registered_by), 'FACTOR_LIBRARY_FIELD', 'registered_at');
  const seen = new Set(doc.factors.map((f) => (isObject(f) ? f.factor_id : null)));
  const ids = new Set();
  doc.factors.forEach((f, i) => {
    validateEntry(f, `factors[${i}]`, seen);
    need(!ids.has(f.factor_id), 'FACTOR_LIBRARY_DUPLICATE', f.factor_id);
    ids.add(f.factor_id);
  });
  validateComposites(doc.factors);
  doc.not_registered.forEach((n, i) => need(isObject(n) && Object.prototype.hasOwnProperty.call(REPO_ROOTS, n.repo) && SHA40.test(n.commit || '') && isText(n.path)
    && isText(n.field) && oneLine(n.reason_zh), 'FACTOR_LIBRARY_FIELD', `not_registered[${i}]`));
  return deepFreeze(clone(doc));
}

function parse(bytes) {
  let doc;
  try { doc = JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes)); } catch { fail('FACTOR_LIBRARY_JSON_INVALID'); }
  return validate(doc);
}

// ── 构建（唯一生产者） ────────────────────────────────────────────────────────

const ENTRY_KEYS = Object.freeze(['factor_id', 'market', 'universe', 'layer', 'class', 'class_reason_zh', 'definition_zh', 'formula', 'inputs', 'pit_available_at',
  'horizon', 'economic_logic_zh', 'origin', 'mining', 'status', 'mechanism_id', 'rule_ref', 'weight_in_rule', 'composite', 'correlation', 'dedupe', 'evidence',
  'source', 'code_refs', 'unverified']);
/** 旧字段按固定顺序、缺的写 null（保持已提交字节不变）；P0 新增字段（使用、范围、一致性、方向、下限、PIT 状态）只在条目里有时才写出。 */
const ROLE_ENTRY_KEYS = Object.freeze(['use', 'input_scope', 'conformance', 'conformance_ref', 'direction', 'capFloor', 'pit_status', 'pit_evidence', 'class_note_zh', 'real_use', 'use_evidence', 'verdict', 'use_refs']);
const ordered = (entry) => Object.fromEntries([...ENTRY_KEYS.map((k) => [k, entry[k] === undefined ? null : entry[k]]), ...ROLE_ENTRY_KEYS.filter((k) => entry[k] !== undefined).map((k) => [k, entry[k]])]);

/** 按 legacy.js 构建因子库对象（确定的：同样的代码给同样的对象）。 */
function build() {
  const factors = legacy.FACTORS.map((f) => ordered(clone(f)));
  const repos = [legacy.V6, legacy.SF].map((r) => ({ repo: r.repo, commit: r.commit, root_env: REPO_ROOTS[r.repo].env }));
  // P1：真实用途与 A5 读数绑定的是部署版提交（V6 6c38002a、smartflow d8baa7c0），与 P0 的钉版并列
  repos.push(...legacy.DEPLOYED_PINS.map((r) => ({ repo: r.repo, commit: r.commit, root_env: REPO_ROOTS[r.repo].env, role: 'P1_DEPLOYED' })));
  return validate({
    schema: SCHEMA,
    _comment: '由 services/factor-library 写出（node services/factor-library/build.js --write），不要手改；改动写在 services/factor-library/legacy.js',
    contract_ref: clone(CONTRACT_REF),
    producer: PRODUCER,
    registered_at: legacy.REGISTERED_AT,
    registered_by: legacy.REGISTERED_BY,
    sources: repos,
    dedupe: clone(DEDUPE),
    factors,
    not_registered: clone(legacy.NOT_REGISTERED),
    production_effect: 'NONE',
  });
}

/** 规范字节：两格缩进的 JSON 加换行（键序由 build 固定）。 */
const bytes = (doc) => Buffer.from(`${JSON.stringify(doc, null, 2)}\n`);

// ── 源文件核对（只读 git show） ───────────────────────────────────────────────

/** 因子库里的每一条源文件绑定（source 与 code_refs），附所属因子。 */
function bindingsOf(doc = library()) {
  const out = [];
  for (const f of doc.factors) for (const b of [f.source, ...f.code_refs, ...(f.use_refs || [])]) if (b) out.push({ factor_id: f.factor_id, ...b });
  return out;
}

function rootOf(repo, { roots = null, env = process.env } = {}) {
  if (roots && Object.prototype.hasOwnProperty.call(roots, repo)) return roots[repo];
  const spec = REPO_ROOTS[repo];
  if (!spec) return null;
  return env[spec.env] || path.resolve(ROOT, '..', spec.sibling);
}

/** 钉版提交上的源文件字节；读不到返回 { unavailable: 原因 }。 */
function gitShow({ repo, commit, path: file }, options = {}) {
  const root = rootOf(repo, options);
  if (!root || !fs.existsSync(root)) return { unavailable: 'REPO_ABSENT' };
  try { execFileSync('git', ['-C', root, 'cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' }); } catch { return { unavailable: 'COMMIT_ABSENT' }; }
  try { return { bytes: execFileSync('git', ['-C', root, 'show', `${commit}:${file}`], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }) }; } catch { return { unavailable: 'PATH_ABSENT_AT_COMMIT' }; }
}

function pointerGet(doc, pointer) {
  if (pointer === '') return { found: true, value: doc };
  let at = doc;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (at === null || typeof at !== 'object' || !Object.prototype.hasOwnProperty.call(at, key)) return { found: false };
    at = at[key];
  }
  return { found: true, value: at };
}

/**
 * 核对一条绑定：sha256 与 extract。返回 { state: MATCH | MISMATCH | UNAVAILABLE, problems[] }。
 * options.reader(binding) 可替换读取（测试用）；默认 git show。
 */
function verifyBinding(binding, options = {}) {
  const head = { factor_id: binding.factor_id || null, repo: binding.repo, commit: binding.commit, path: binding.path };
  let got;
  if (options.reader) got = { bytes: options.reader(binding) };
  else got = gitShow(binding, options);
  if (got.unavailable) return { ...head, state: 'UNAVAILABLE', reason: got.unavailable, problems: [] };
  const problems = [];
  const actual = sha256(got.bytes);
  if (actual !== binding.sha256) problems.push({ kind: 'SHA256', expected: binding.sha256, actual });
  if (Number.isInteger(binding.line)) {
    // P1：带行号的绑定，第一段 TEXT 片段必须落在这一行（行号对不上 = LINE_MISMATCH）
    const first = (binding.extract || []).find((x) => x.kind === 'TEXT');
    const lineText = got.bytes.toString('utf8').split('\n')[binding.line - 1];
    if (first && (lineText === undefined || !lineText.includes(first.contains))) problems.push({ kind: 'LINE_MISMATCH', line: binding.line, contains: first.contains });
  }
  let json;
  for (const x of binding.extract || []) {
    if (x.kind === 'TEXT') {
      if (!got.bytes.toString('utf8').includes(x.contains)) problems.push({ kind: 'TEXT_NOT_FOUND', contains: x.contains });
      continue;
    }
    if (json === undefined) { try { json = JSON.parse(got.bytes.toString('utf8')); } catch { json = null; } }
    const hit = json === null ? { found: false } : pointerGet(json, x.pointer);
    if (!hit.found) problems.push({ kind: 'POINTER_NOT_FOUND', pointer: x.pointer });
    else if (canon(hit.value) !== canon(x.value)) problems.push({ kind: 'VALUE', pointer: x.pointer, expected: x.value, actual: hit.value });
  }
  return { ...head, state: problems.length ? 'MISMATCH' : 'MATCH', problems };
}

/** 核对全部绑定。 */
const verifySources = (doc = library(), options = {}) => bindingsOf(doc).map((b) => verifyBinding(b, options));

/** §4 第 7 项的「现有账本」：库里同市场、状态 LIVE_IN_RULE 的因子、且在选股层的因子（P1：风控层读数 RISK_LAYER_STATE 不是股票截面因子，不进账本与 G-MINE 比较集）。 */
const bookFactorIds = (doc, market) => doc.factors.filter((f) => f.market === market && f.status === 'LIVE_IN_RULE' && f.layer === 'SELECTION_CROSS_SECTION').map((f) => f.factor_id).sort();

/**
 * G-MINE 第 7、8 项的比较集（协调会话裁定 R1 修订 3，R1.9，5f0d0328）：只和覆盖全部股票截面的同市场 LIVE_IN_RULE 因子比。
 * 排除的因子与原因（编号按 R1.4 导出文档 16360992）；每条 G-MINE 记录照抄这张表（MINING_GATE_RECORD_V1.excluded_factors）。
 */
const COMPARISON_EXCLUSIONS = Object.freeze([
  Object.freeze({ factor_id: 'CN_A_ETF.MOM.SECTOR_ETF_REALIZED_MOM20', market: 'CN_A', reason: 'ETF_GRAIN_NOT_STOCK_CROSS_SECTION (#14: ETF-level values, no mapping to stocks)', ruling: 'R1.9' }),
  Object.freeze({ factor_id: 'CN_A.MOM.RS20_UNIT_PCT', market: 'CN_A', reason: 'TOP_TEN_ONLY_NOT_FULL_CROSS_SECTION (#2: V6 stores the shortlist top ten only)', ruling: 'R1.9' }),
  Object.freeze({ factor_id: 'CN_A.COMPOSITE.STOCK_BOOK_V4', market: 'CN_A', reason: 'TOP_TEN_ONLY_NOT_FULL_CROSS_SECTION (#7: V6 stores the shortlist and ranked rejects only)', ruling: 'R1.9' }),
]);
const comparisonExclusions = (market) => COMPARISON_EXCLUSIONS.filter((x) => x.market === market).map((x) => ({ factor_id: x.factor_id, reason: x.reason, ruling: x.ruling }));
/** 第 7、8 项的比较集：同市场、LIVE_IN_RULE、不在 R1.9 的排除表里。 */
const comparisonFactorIds = (doc, market) => bookFactorIds(doc, market).filter((id) => !COMPARISON_EXCLUSIONS.some((x) => x.factor_id === id));

/** 还没迁移的旧规则条目（P1 迁移：按真实用途登记 use、input_scope、conformance、pit_status）。按 factor_id 排序。 */
const unmigrated = (doc) => doc.factors.filter(isUnmigrated).map((f) => f.factor_id).sort();

/** FL-2、FL-3：挖掘沙箱只收选股层的条目；风控层读数（RISK_LAYER_STATE）与加密（market = CRYPTO）都不进挖掘。 */
const miningEligible = (f) => f.market !== 'CRYPTO' && f.layer !== 'RISK_LAYER_STATE';

/** 提交的因子库（首次读取时校验并缓存；文件不合规就抛错）。build.js 写文件之前不读它。 */
let cached = null;
function library() {
  if (!cached) cached = parse(fs.readFileSync(FILE));
  return cached;
}

module.exports = {
  FILE, LIBRARY_PATH, SCHEMA, ENTRY_SCHEMA, PRODUCER, CONTRACT_REF, LAYERS, CLASSES, USES, INPUT_SCOPES, PIT_STATUSES, ALLOW_LIST, ORIGINS, STATUSES, MARKETS, DEDUPE_DECISIONS, REPO_ROOTS, DEDUPE,
  FactorLibraryError, validate, parse, build, bytes, library, bindingsOf, rootOf, verifyBinding, verifySources, bookFactorIds,
  COMPARISON_EXCLUSIONS, comparisonExclusions, comparisonFactorIds, unmigrated, miningEligible,
};
Object.defineProperty(module.exports, 'LIBRARY', { enumerable: true, get: library });
