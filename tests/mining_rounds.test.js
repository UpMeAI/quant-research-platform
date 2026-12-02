'use strict';
/**
 * 挖掘轮次、累计 N、留出段保管、AI_MINED_CANDIDATE、挖掘谱系的晋级（研究框架修订 2026-11-16，签字 fd22876f / 39f8c17c，§3.3、§3.4、§2.4；
 * §8.3 第 8、9、10 条；协调会话 2026-11-17 的补充：PROMOTION_MINED_REQUIRES_RACE_AND_PAPER）。先红后绿，全部是合成数据。
 */
const { dataRoot } = require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const AUTH = 'TEST_MINING_ROUNDS_AUTHORITY';
process.env.QRP_PRODUCT_MILESTONE_AUTHORITY = AUTH;
const trials = require('../services/trial-ledger');
const rounds = require('../services/mining-rounds');
const vault = require('../services/holdout-vault');
const mechGate = require('../services/research-mechanism-register/gate');
const experiments = require('../services/experiment-orchestrator');
const shadow = require('../services/shadow-control');
const controlPlane = require('../services/strategy-control-plane');
const gateRecords = require('../services/mining-rounds/gate-records');
const { hash } = require('../packages/ledger');
const { setupExperiment } = require('./_fixture');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const code = (re) => (e) => { assert.match(e.message, re); return true; };
let spaceN = 0;
const space = () => { spaceN += 1; return { space_ref: `MS-SYNTH-${spaceN}`, sha256: sha(`space-${spaceN}`), freeze: { path: `synthetic/MS_${spaceN}_FREEZE.md`, sha256: sha(`freeze-${spaceN}`) } }; };
const LLM = { mode: 'AI_MINED_LLM', model: 'synthetic-model', model_knowledge_cutoff: '2026-06-30' };
const HOLDOUT = { from: '2026-07-01', to: '2026-10-31' };
const { R1, nextHoldout } = require('./_mining_manifest');
// 协调会话裁定 R1：每份清单带 rulings 与冻结的选择规则；留出段按 R1.6 挑（一段最多 2 轮）
const open = (market, openedAt, patch = {}) => rounds.openRound({ market, space: space(), holding_periods: [5, 10], generator: LLM, holdout: nextHoldout(rounds, market, HOLDOUT), openedAt, ...R1, ...patch });
const cand = (r, i, h = 5, extra = {}) => {
  const f = `rank(ts_mean(close,${i}))`;
  return rounds.recordCandidate(r.round_id, { candidate_id: `${r.round_id}:C${String(i).padStart(3, '0')}`, formula_canonical: f, formula_sha256: sha(f), holding_period: h, mining_score: i / 1000, ...extra },
    { registeredBy: AUTH, registeredAt: r.opened_at });
};

test('试验台账：MINED_CANDIDATE 只在 SIGNAL 阶段、族是 MINE:<市场>:H<持有期>、要写挖掘块；计入 N；别的角色不能写挖掘块', () => {
  const base = { family_id: 'MINE:CN_A:H5', market: 'CN_A', study_ref: 'MR-X', config_label: 'C1', stage: 'SIGNAL', role: 'MINED_CANDIDATE', k2_sha256: 'a'.repeat(64),
    rule_config: { formula: 'rank(close)' }, mining: { round_id: 'MR-X', candidate_id: 'C1', space_sha256: 'b'.repeat(64), formula_sha256: sha('rank(close)'), generator: 'AI_MINED_GP' } };
  const reg = (patch) => trials.register([{ ...base, ...patch }], { registeredBy: AUTH, dryRun: true });
  assert.throws(() => reg({ stage: 'BOOK' }), code(/MINED_CANDIDATE_STAGE_SIGNAL/));
  assert.throws(() => reg({ family_id: 'MINE:US:H5' }), code(/MINED_CANDIDATE_FAMILY/));
  assert.throws(() => reg({ family_id: 'CN_A_SELECTION' }), code(/MINED_CANDIDATE_FAMILY/));
  assert.throws(() => reg({ mining: { ...base.mining, generator: 'HUMAN' } }), code(/MINED_CANDIDATE_NEEDS_MINING/));
  assert.throws(() => reg({ role: 'SIGNAL_TEST' }), code(/MINING_ONLY_FOR_MINED_CANDIDATE/));
  const [row] = reg({});
  assert.deepEqual([row.role, row.stage, row.mining.candidate_id], ['MINED_CANDIDATE', 'SIGNAL', 'C1']);
  assert.ok(trials.COUNTS_IN_N.has('MINED_CANDIDATE'));
});

test('轮次（§8.3 第 8 条）：第 201 个不算分、本轮停止；同市场同月第 3 轮被拒；N 按族跨轮累计、从不清零；去重被拒与正交化的版本都计入 N', () => {
  const r1 = open('CN_A', '2026-12-01T02:00:00Z', { cap: 200 });
  for (let i = 1; i <= 200; i += 1) cand(r1, i);
  assert.equal(rounds.roundHead(r1.round_id).status, 'CAP_REACHED');
  assert.throws(() => cand(r1, 201), code(/MINE_ROUND_CAP_REACHED/));
  assert.equal(rounds.roundHead(r1.round_id).candidates_scored, 200);
  assert.equal(rounds.familyN('CN_A', 5), 200);
  const r2 = open('CN_A', '2026-12-02T02:00:00Z'); // R1.6：同一市场可以同时开 2 个只生成的轮次
  assert.throws(() => open('CN_A', '2027-01-02T02:00:00Z'), code(/MINE_ROUND_ALREADY_OPEN/)); // 第 3 个不行
  rounds.closeRound(r1.round_id, { closedAt: '2026-12-05T02:00:00Z' }); // 没开留出段：G-MINE 过 0 个
  cand(r2, 1001); // 去重被拒的候选：一样算过分，一样记
  cand(r2, 1002, 5, { rule_config: { formula: 'rank(ts_mean(close,1002))', orthogonalized_against: ['F_EXISTING'] } }); // 正交化版本
  cand(r2, 1003, 10);
  rounds.closeRound(r2.round_id);
  assert.equal(rounds.familyN('CN_A', 5), 202);
  assert.equal(rounds.familyN('CN_A', 10), 1);
  assert.throws(() => open('CN_A', '2026-12-20T02:00:00Z'), code(/MINE_ROUND_MONTHLY_CAP:CN_A:2026-12/));
  assert.equal(open('CN_A', '2027-01-03T02:00:00Z').month, '2027-01'); // 下个月照开
  assert.equal(open('US', '2026-12-20T02:00:00Z').market, 'US'); // 别的市场不受影响
});

test('留出段：起点不晚于大模型知识截止日 → 轮次清单被拒；第一轮之后不能挪；每轮只封一次、只开一次，每个候选只读一次，开了之后不能再记候选', () => {
  assert.throws(() => open('US', '2027-02-02T02:00:00Z', { holdout: { from: '2026-06-30', to: '2026-10-31' } }), code(/MINE_ROUND_HOLDOUT_BEFORE_CUTOFF/));
  assert.throws(() => open('US', '2027-02-02T02:00:00Z', { holdout: { from: '2026-08-01', to: '2026-10-31' } }), code(/MINE_ROUND_HOLDOUT_MOVED/));
  const prior = rounds.roundsOf('US').at(-1);
  rounds.closeRound(prior.round_id);
  const r = open('US', '2027-02-02T02:00:00Z', { generator: { mode: 'AI_MINED_GP', gp_seed: 20261116 } });
  cand(r, 1); cand(r, 2); cand(r, 3);
  const data = { round_id: r.round_id, segment: HOLDOUT, data_ref: 'lane:/holdout/US/2026-07-01..2026-10-31', data_sha256: sha('holdout-bytes'), sealedBy: 'VAULT' };
  const id = (k) => `${r.round_id}:C${String(k).padStart(3, '0')}`;
  assert.throws(() => vault.open({ round_id: r.round_id, candidate_ids: [id(1)], openedBy: 'SELECTOR' }), code(/MINE_HOLDOUT_NOT_SEALED/));
  assert.throws(() => vault.seal({ ...data, segment: { from: '2026-07-01', to: '2026-11-30' } }), code(/MINE_HOLDOUT_SEGMENT_MISMATCH/));
  vault.seal(data);
  assert.throws(() => vault.seal(data), code(/MINE_HOLDOUT_ALREADY_SEALED/));
  assert.throws(() => vault.open({ round_id: r.round_id, candidate_ids: [id(1), id(1)], openedBy: 'SELECTOR' }), code(/MINE_HOLDOUT_CANDIDATE_READ_TWICE/));
  assert.throws(() => vault.open({ round_id: r.round_id, candidate_ids: [id(999)], openedBy: 'SELECTOR' }), code(/MINE_HOLDOUT_CANDIDATE_UNKNOWN/));
  const got = vault.open({ round_id: r.round_id, candidate_ids: [id(1), id(3)], openedBy: 'SELECTOR' });
  assert.deepEqual([got.data_sha256, got.candidate_ids], [data.data_sha256, [id(1), id(3)]]);
  assert.equal(vault.openLog(r.round_id).length, 1);
  assert.throws(() => vault.open({ round_id: r.round_id, candidate_ids: [id(2)], openedBy: 'SELECTOR' }), code(/MINE_HOLDOUT_ALREADY_OPENED/));
  assert.throws(() => cand(r, 4), code(/MINE_ROUND_NOT_OPEN/));
  assert.equal(rounds.roundHead(r.round_id).status, 'SCORING');
  // 关轮要每个开过留出段的候选都有 G-MINE 记录（真门；门槛没冻结 → 不过）
  assert.throws(() => rounds.closeRound(r.round_id), code(/MINE_ROUND_GMINE_RESULT_MISSING/));
  for (const k of [1, 3]) gateRecords.recordGateResult({ round_id: r.round_id, candidate_id: id(k), candidate: {} });
  assert.equal(rounds.closeRound(r.round_id).gmine_passes, 0);
});

test('生成方的接口（§8.3 第 9 条）：只有搜索空间、挖掘段分数与已试公式；读不到验证折、留出段、赛马、模拟盘的结果，也读不到 G-MINE 过没过', () => {
  const r = rounds.roundsOf('CN_A').at(-1);
  cand(r, 7001); cand(r, 7002);
  const view = rounds.generatorView(r.round_id);
  assert.deepEqual(Object.keys(view).sort(), ['holding_periods', 'market', 'mining_scores', 'round_id', 'space', 'tried_formulas']);
  assert.deepEqual(Object.keys(view.mining_scores[0]).sort(), ['candidate_id', 'formula', 'mining_segment_score']);
  assert.ok(view.tried_formulas.includes('rank(ts_mean(close,1))')); // 本市场以前各轮试过的公式也在
  const text = JSON.stringify(view);
  for (const banned of ['holdout', 'validation', 'gmine', 'race', 'paper', 'data_sha256', 'pass']) assert.equal(text.toLowerCase().includes(banned), false, banned);
  assert.equal(typeof vault.open, 'function'); // 留出段只在保管服务里，生成方的视图里没有它的任何东西
});

const ROUND = 'MR-CN_A-2026-12-aaaa';
const CID = `${ROUND}:C042`;
const LIB = { factors: [
  { factor_id: 'F_MINED_1', origin: 'AI_MINED_LLM', mining: { round_id: ROUND, candidate_id: CID } },
  { factor_id: 'F_HUMAN_1', origin: 'HUMAN', mining: null },
] };
const MINED_TRIALS = [{ role: 'MINED_CANDIDATE', mining: { round_id: 'MR-US-2027-01-bbbb', candidate_id: 'MR-US-2027-01-bbbb:C007' } }];

test('AI 输入（§8.3 第 10 条）：测挖掘因子的 K2 没写 AI_MINED_CANDIDATE → 拒绝；写了要带候选编号与轮次，且第 4 行写出这两个编号；不测挖掘因子的题照旧', () => {
  const ai = (entry, line4, text = line4) => mechGate.internals.checkAiInputs({ id: 'T', ...entry }, line4, { factorLibrary: () => LIB, minedTrials: () => MINED_TRIALS, text });
  const mined = { category: 'AI_MINED_CANDIDATE', ref: 'factor:F_MINED_1', desc_zh: '挖掘候选', candidate_id: CID, round_id: ROUND };
  assert.throws(() => ai({ factor_refs: ['F_MINED_1'], ai_inputs: [] }, '无'), code(new RegExp(`AI_ROLE_MINED_CANDIDATE_MISSING:T:F_MINED_1:${CID}@${ROUND}`)));
  assert.throws(() => ai({ factor_refs: ['F_MINED_1'], ai_inputs: [{ ...mined, candidate_id: `${ROUND}:C043` }] }, `AI_MINED_CANDIDATE ${ROUND}:C043 ${ROUND}`), code(/AI_ROLE_MINED_CANDIDATE_MISSING/));
  assert.throws(() => ai({ factor_refs: ['F_MINED_1'], ai_inputs: [{ ...mined, round_id: undefined }] }, `AI_MINED_CANDIDATE ${CID}`), code(/AI_ROLE_INPUT_INVALID/));
  assert.throws(() => ai({ factor_refs: ['F_MINED_1'], ai_inputs: [mined] }, 'AI_MINED_CANDIDATE（候选 C042）'), code(/AI_ROLE_K2_LINE_MISMATCH/));
  assert.equal(ai({ factor_refs: ['F_MINED_1'], ai_inputs: [mined] }, `AI_MINED_CANDIDATE：候选 ${CID}，轮次 ${ROUND}`), 1);
  assert.throws(() => ai({ factor_refs: ['F_NOPE'], ai_inputs: [] }, '无'), code(/AI_ROLE_FACTOR_UNKNOWN/));
  assert.equal(ai({ factor_refs: ['F_HUMAN_1'], ai_inputs: [] }, '无'), 0);
  assert.equal(ai({ ai_inputs: [{ category: 'EXTRACTED_FACT', ref: 'r', desc_zh: 'd' }] }, 'EXTRACTED_FACT 一项'), 1);
  assert.deepEqual([...mechGate.AI_CATEGORIES], ['EXTRACTED_FACT', 'AI_MINED_CANDIDATE']);
});

test('G-MECH 扫 K2 正文（协调会话裁定 2）：正文里出现挖掘因子编号、挖掘候选编号或轮次编号，没有对应的 AI_MINED_CANDIDATE → 拒绝，不管写没写 factor_refs；按记号边界匹配', () => {
  const ai = (entry, text, line4 = '无') => mechGate.internals.checkAiInputs({ id: 'T', ai_inputs: [], ...entry }, line4, { factorLibrary: () => LIB, minedTrials: () => MINED_TRIALS, text });
  const k2 = (body) => `# 合成 K2\n\n## 0\n**AI 输入**：无\n\n## 1\n${body}\n`;
  // 挖掘因子编号出现在正文里、没声明 factor_refs → 拒绝
  assert.throws(() => ai({}, k2('本题测 `F_MINED_1` 的十日持有期。')), code(new RegExp(`AI_ROLE_MINED_CANDIDATE_MISSING:T:K2_TEXT:F_MINED_1:${CID}@${ROUND}`)));
  // 挖掘候选编号、轮次编号出现在正文里 → 拒绝
  assert.throws(() => ai({}, k2('候选 MR-US-2027-01-bbbb:C007 的读数。')), code(/AI_ROLE_MINED_CANDIDATE_MISSING:T:K2_TEXT:MR-US-2027-01-bbbb:C007/));
  assert.throws(() => ai({}, k2('来自轮次 MR-US-2027-01-bbbb。')), code(/AI_ROLE_MINED_CANDIDATE_MISSING:T:K2_TEXT:MR-US-2027-01-bbbb/));
  // 写了对应的 AI_MINED_CANDIDATE → 过
  const item = { category: 'AI_MINED_CANDIDATE', ref: 'factor:F_MINED_1', desc_zh: '挖掘候选', candidate_id: CID, round_id: ROUND };
  const line4 = `AI_MINED_CANDIDATE：候选 ${CID}，轮次 ${ROUND}`;
  assert.equal(ai({ ai_inputs: [item] }, k2(`本题测 F_MINED_1（${CID}）。`), line4), 1);
  const item2 = { ...item, ref: 'trial', candidate_id: 'MR-US-2027-01-bbbb:C007', round_id: 'MR-US-2027-01-bbbb' };
  assert.equal(ai({ ai_inputs: [item2] }, k2('候选 MR-US-2027-01-bbbb:C007。'), 'AI_MINED_CANDIDATE MR-US-2027-01-bbbb:C007 MR-US-2027-01-bbbb'), 1);
  // 没有挖掘编号 → 照旧
  assert.equal(ai({}, k2('本题测 F_HUMAN_1 与 C042、C007。')), 0);
  // 只是别的记号的一部分，不算：F_MINED_10、XF_MINED_1、F_MINED_1_V2、MR-US-2027-01-bbbbb、MR-US-2027-01-bbbb:C0071
  assert.equal(ai({}, k2('F_MINED_10、XF_MINED_1、F_MINED_1_V2、F_MINED_1-b、MR-US-2027-01-bbbbb、MR-US-2027-01-bbbb:C0071。')), 0);
  // 记号边界之外的标点（反引号、括号、中文标点、句点）都算边界
  for (const t of ['`F_MINED_1`', '(F_MINED_1)', '「F_MINED_1」', 'F_MINED_1.', 'F_MINED_1，']) assert.throws(() => ai({}, k2(t)), code(/AI_ROLE_MINED_CANDIDATE_MISSING/), t);
});

test('晋级：试验谱系里有 MINED_CANDIDATE 的候选，没有赛马清单引用与模拟盘登记 → PROMOTION_MINED_REQUIRES_RACE_AND_PAPER；没有挖掘谱系的照旧（逐字节）', async () => {
  const fx = await setupExperiment({ min_forward_evidence: 2 });
  await experiments.runBacktest(fx.exp.experiment_id);
  experiments.recordResult(fx.exp.experiment_id, { verdict: 'CHALLENGER_WINS' });
  const run = shadow.openShadowRun({ champion_ref: fx.champRef, challenger_ref: fx.chalRef, race_ref: 'RACE-T', experiment_ref: fx.exp.experiment_id });
  shadow.recordObservation(run.shadow_id, { key: 'd1', business_date: 'd1', champion_output: [], challenger_output: [] });
  shadow.recordObservation(run.shadow_id, { key: 'd2', business_date: 'd2', champion_output: [], challenger_output: ['600001.SH'] });
  const base = { release_candidate_ref: fx.chalRef, market: 'CN_A', experiment_ref: fx.exp.experiment_id, research_evidence_refs: ['ev1'], shadow_forward_refs: [run.shadow_id], rollback_ref: fx.champRef };
  const minedTrial = trials.heads().get([...trials.heads().values()].find((t) => t.role === 'MINED_CANDIDATE').trial_id);
  // 一个 VERDICT_ARM 试验，source_refs 指回挖掘候选（谱系隔一层）
  const [arm] = trials.register([{ family_id: 'CN_A_SEL_MINED_K2', market: 'CN_A', study_ref: 'K2-MINED', config_label: 'ARM', stage: 'BOOK', role: 'VERDICT_ARM', k2_sha256: 'c'.repeat(64),
    rule_config: { factor: 'F_MINED_1' }, source_refs: [minedTrial.trial_id], unknown: { sr_monthly_delta: 'synthetic' } }], { registeredBy: AUTH });
  const [human] = trials.register([{ family_id: 'CN_A_SEL_HUMAN', market: 'CN_A', study_ref: 'K2-HUMAN', config_label: 'ARM', stage: 'SIGNAL', role: 'SIGNAL_TEST', k2_sha256: 'd'.repeat(64),
    rule_config: { factor: 'F_HUMAN_1' } }], { registeredBy: AUTH });
  await assert.rejects(controlPlane.createPromotionCandidate({ ...base, trial_refs: [minedTrial.trial_id] }), code(/PROMOTION_MINED_REQUIRES_RACE_AND_PAPER/));
  await assert.rejects(controlPlane.createPromotionCandidate({ ...base, trial_refs: [arm.trial_id] }), code(new RegExp(`PROMOTION_MINED_REQUIRES_RACE_AND_PAPER:${minedTrial.trial_id}`)));
  await assert.rejects(controlPlane.createPromotionCandidate({ ...base, trial_refs: [arm.trial_id], race_manifest_ref: { race_id: 'X', manifest_sha256: 'e'.repeat(64) } }), code(/PROMOTION_MINED_REQUIRES_RACE_AND_PAPER/));
  // 两样都带了：门照常核（这里赛马不存在 → 赛马路径自己的拒绝）
  await assert.rejects(controlPlane.createPromotionCandidate({ ...base, trial_refs: [arm.trial_id], race_manifest_ref: { race_id: 'X', manifest_sha256: 'e'.repeat(64) }, paper_validation_refs: ['PV-X'] }),
    code(/PROMOTION_RACE_NOT_CLOSED/));
  await assert.rejects(controlPlane.createPromotionCandidate({ ...base, trial_refs: ['TRL-0000000000000000'] }), code(/PROMOTION_TRIAL_REF_UNKNOWN/));
  // 协调会话裁定 1：trial_refs 必填（缺或空 → 拒绝）；谱系检查因此总会跑
  await assert.rejects(controlPlane.createPromotionCandidate({ ...base }), code(/PROMOTION_TRIAL_REFS_REQUIRED/));
  await assert.rejects(controlPlane.createPromotionCandidate({ ...base, trial_refs: [] }), code(/PROMOTION_TRIAL_REFS_REQUIRED/));
  // 没有挖掘谱系：与以前的行逐字节相同，只多了必填的 trial_refs；编号照旧（trial_refs 不进编号）
  const withHuman = await controlPlane.createPromotionCandidate({ ...base, trial_refs: [human.trial_id] });
  assert.equal(withHuman.candidate_id, `PC-${hash(base)}`);
  assert.deepEqual(Object.keys(withHuman), ['schema', 'candidate_id', 'market', 'release_candidate_ref', 'experiment_ref', 'research_evidence_refs', 'shadow_forward_refs',
    'compatibility_result', 'risk_impact', 'unresolved_gaps', 'migration_policy', 'effective_from_candidate', 'rollback_ref', 'review_status', 'createdAt', 'trial_refs']);
  assert.deepEqual(withHuman.trial_refs, [human.trial_id]);
  assert.equal('mined_lineage' in withHuman, false);
  assert.ok(dataRoot);
});

test('暂停：某市场连续 3 轮没有候选过 G-MINE → 暂停；用那几轮用过的空间再开被拒，换一份新的冻结空间才能再开；暂停期间 N 照旧累计（加密的挖掘沙箱不开，A3，场景改在 US 上演；放在文件末尾，前面各条对 US 的假设不受影响）', () => {
  const months = ['2027-03', '2027-04', '2027-05'];
  const used = [];
  const n0 = rounds.familyN('US', 5);
  for (const m of months) {
    const r = open('US', `${m}-02T02:00:00Z`);
    used.push(r.space);
    cand(r, 1, 5); rounds.closeRound(r.round_id);
  }
  const p = rounds.pauseState('US');
  assert.equal(p.paused, true);
  assert.ok(p.failed_rounds.length >= 3);
  assert.throws(() => rounds.openRound({ market: 'US', space: used[2], holding_periods: [5], generator: LLM, holdout: nextHoldout(rounds, 'US', HOLDOUT), openedAt: '2027-06-02T02:00:00Z', ...R1 }),
    code(/MINE_MARKET_PAUSED/));
  assert.equal(rounds.familyN('US', 5), n0 + 3); // 三轮各一个（空间不同，配置不同）
  const r = open('US', '2027-06-02T02:00:00Z');
  assert.equal(r.resumed_after_pause.length, p.failed_rounds.length);
  cand(r, 1, 5);
  assert.equal(rounds.familyN('US', 5), n0 + 4); // 暂停前后 N 照旧累计，不清零
});


test('A3（FACTOR_LIBRARY_ROLES_REGIME_V1，11-30 裁定）：openRound 拒绝 market = CRYPTO（MINE_SPACE_MARKET_CRYPTO_NOT_OPEN），不写任何轮次；CN_A、US 照开', () => {
  const before = rounds.roundsOf('CRYPTO').length;
  assert.throws(() => rounds.openRound({ market: 'CRYPTO', space: space(), holding_periods: [5], generator: LLM, holdout: HOLDOUT, openedAt: '2028-02-02T02:00:00Z', ...R1 }),
    code(/^MINE_SPACE_MARKET_CRYPTO_NOT_OPEN/));
  assert.equal(rounds.roundsOf('CRYPTO').length, before, '被拒的轮不写台账');
  assert.equal(rounds.roundsOf('CRYPTO').length, 0);
  assert.equal(open('CN_A', '2028-02-02T02:00:00Z').market, 'CN_A');
});
