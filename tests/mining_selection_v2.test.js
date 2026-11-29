'use strict';
/**
 * MINING_VALIDATION_SELECTION_V2（协调会话裁定 LOOP_1130 F2，RULING_LOOP_1130.md sha256 3b1d44af…）。先红后绿，全部是合成数据。
 *   - 扣费：V1 选得进、扣费后多空差为负的候选，V2 拒绝（NOT_SELECTED_NET_OF_COST）；
 *   - 去重：相关的一对只留一个（扣费后均值高者），单连接，|ρ| ≥ 0.80；
 *   - 上限：每轮最多 20 个，其余 NOT_SELECTED_CAP；
 *   - 只读验证折：不是验证面板就拒；规则的折全在验证窗口里；执行器不收留出段来源；
 *   - V1 的轮输出逐字节不变（golden 在改动之前的 origin/main 上取得）；
 *   - 记录带规则的 sha；重放只读；可交易性审计只报告。
 */
const { dataRoot } = require('./_env');
delete process.env.QRP_TEST_SELECTION_RULE_V1; // 这个文件练的是生产默认：新开的轮是 V2
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const AUTH = 'TEST_F2_AUTHORITY';
process.env.QRP_PRODUCT_MILESTONE_AUTHORITY = AUTH;
const { makeMiningDataFixture } = require('./_mining_data_fixture');
const { R1, R1_SELECTION_RULE } = require('./_mining_manifest');
const adapter = require('../services/mining-sandbox/data-adapter');
const runner = require('../services/mining-sandbox/round-runner');
const selector = require('../services/mining-sandbox/round-runner/selector');
const segs = require('../services/mining-sandbox/segments');
const V2 = require('../services/mining-sandbox/round-runner/selection-v2');
const rounds = require('../services/mining-rounds');
const { spawnSync } = require('child_process');
const cleanEnv = require('./_clean_env');

const fx = makeMiningDataFixture(fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-f2-fx-')));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const code = (re) => (e) => { assert.match(e.message, re); return true; };
const HOLDOUT_SUMS_SHA = sha(fs.readFileSync(path.join(fx.dirs.holdout, 'SHA256SUMS')));
const sources = () => [adapter.csvDirSource(fx.dirs.lane, { mode: 'HISTORY', label: 'lane' }), adapter.csvDirSource(fx.dirs.tail, { mode: 'LIVE', label: 'tail' })];
const freshData = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-f2-data-')); process.env.QRP_DATA_DIR = d; return d; };
const KNOWN = ['rank((-ret_1d))', 'zscore((-ret_1d))', 'rank((-ts_mean(ret_1d,5)))', 'rank(pb)', 'rank(ts_delta(close_hfq,1))', 'zscore(turnover_f)'];
const knownGen = { mode: 'AI_MINED_GP', seed: 0, params: { batch_size: 40 }, nextBatch: (view, { n }) => KNOWN.slice(view.mining_scores.length, view.mining_scores.length + n) };
const GP = Object.freeze({ mode: 'AI_MINED_GP', gp_seed: 1 });
const H1 = Object.freeze({ from: '2026-10-19', to: '2026-12-31' });
const COV = Object.freeze({ min_names_per_day: 5 });
const runDirOf = (out, id) => path.join(out, 'rounds', id.replace(/[^A-Za-z0-9_-]/g, '_'));

function manifestWith(rule) {
  const f = runner.loadFrozenSpace();
  return { market: 'CN_A', space: { space_ref: f.space.space_ref, sha256: f.space.sha256, freeze: f.freeze }, holding_periods: [5], generator: GP, holdout: H1, cap: 6, openedAt: '2026-11-22T02:00:00Z', ...R1, selection_rule: rule };
}
/** 开到选择为止；manifest 不给 = requestRound（V2 的轮）。 */
function toSelection(out, manifest = null) {
  const r = manifest ? rounds.openRound(manifest) : runner.requestRound({ generator: GP, cap: KNOWN.length, openedAt: '2026-11-20T02:00:00Z' });
  runner.sealHoldout({ roundId: r.round_id, dataRef: 'synthetic:holdout', dataSha256: HOLDOUT_SUMS_SHA });
  runner.internals.withGenerator(knownGen, () => runner.generate({ roundId: r.round_id, sources: sources(), outDir: out, registeredBy: AUTH, coverageFloor: COV }));
  return { r, sel: runner.select({ roundId: r.round_id, sources: sources(), outDir: out }) };
}
const cand = (id, net, folds, extra = {}) => ({ candidate_id: id, v1_pass: true, net: { net_mean: net, positive_folds: folds }, ...extra });

test('规则是数据：V2 的折与 V1 相同且全在验证窗口里；清单收 V2 规则、拒绝缺 net_of_cost / dedup / cap 的；新开的轮用 V2，V1 常量不变', () => {
  assert.deepEqual(selector.RULE, R1_SELECTION_RULE, 'V1 stays as written');
  assert.ok(Object.isFrozen(V2.RULE_V2) && Object.isFrozen(V2.RULE_V2.net_of_cost) && Object.isFrozen(V2.RULE_V2.dedup));
  assert.equal(V2.RULE_V2.schema, 'MINING_VALIDATION_SELECTION_V2');
  assert.equal(V2.RULE_V2.ruling_sha256, '3b1d44afd19ea01f3a159716b10984142f874fdba1cbf43ccbaa396616544fcb');
  assert.deepEqual([V2.RULE_V2.positive_folds_min, V2.RULE_V2.net_of_cost.positive_folds_min, V2.RULE_V2.net_of_cost.horizon_days, V2.RULE_V2.dedup.rho_min, V2.RULE_V2.cap], [4, 4, 5, 0.8, 20]);
  const v = segs.SEGMENTS.VALIDATION;
  for (const f of V2.RULE_V2.folds) assert.ok(f.from >= v.from && f.to <= v.to, `fold ${f.fold} inside the validation window`);
  assert.equal(V2.RULE_V2.folds.length, 6);
  freshData();
  const r = runner.requestRound({ generator: GP, cap: KNOWN.length, openedAt: '2026-11-20T02:00:00Z' });
  assert.deepEqual(r.selection_rule, JSON.parse(JSON.stringify(V2.RULE_V2)), 'a round opened now carries V2');
  for (const bad of [{ net_of_cost: undefined }, { dedup: undefined }, { cap: 0 }, { cap: 2.5 }, { net_of_cost: { ...V2.RULE_V2.net_of_cost, positive_folds_min: 7 } }, { dedup: { ...V2.RULE_V2.dedup, rho_min: 0 } }]) {
    freshData();
    assert.throws(() => rounds.openRound(manifestWith({ ...V2.RULE_V2, ...bad })), code(/MINE_ROUND_SELECTION_RULE_INVALID/), JSON.stringify(bad));
  }
});

test('扣费：V1 选得进的候选，V2 因扣费后超额在 < 4 / 6 折为正而拒绝（同一批公式、同一份面板）', () => {
  const outA = freshData(); const a = toSelection(outA, manifestWith(R1_SELECTION_RULE));
  assert.ok(a.sel.selected.includes(`${a.r.round_id}:A001`), 'V1 accepts the reversal formula');
  const outB = freshData(); const b = toSelection(outB);
  assert.equal(b.sel.schema, 'MINING_VALIDATION_SELECTION_V2');
  const row = (id) => b.sel.candidates.find((c) => c.candidate_id === `${b.r.round_id}:${id}`);
  assert.equal(row('A001').v1_pass, true, 'passes V1');
  assert.ok(row('A001').net_of_cost.positive_folds < 4, `net-of-cost positive in ${row('A001').net_of_cost.positive_folds} of 6 folds`);
  assert.equal(row('A001').status, 'NOT_SELECTED_NET_OF_COST');
  assert.equal(b.sel.selected.includes(row('A001').candidate_id), false);
  assert.deepEqual(a.sel.selected.filter((id) => !id.endsWith('A001')).length > 0, true, 'V1 accepted several; V2 rejects every cost-negative one');
  assert.equal(b.sel.selected.length, 0);
  assert.equal(b.sel.counts.pass_v1_conditions, a.sel.selected.length, 'the V1 conditions are kept, unchanged');
  assert.equal(b.sel.counts.rejected_net_of_cost, a.sel.selected.length);
  assert.equal(row('A001').net_of_cost.fold_net.length, 6);
  assert.ok(Object.keys(b.sel.not_selected).length === KNOWN.length);
});

test('去重：相关的一对只留扣费后均值高者；单连接（链 a–b、b–c ≥ 0.80 而 a–c 低，三个同簇）；0.79 不合并；并列取编号小的', () => {
  const rho = (m) => (x, y) => m[[x, y].sort().join('|')] ?? 0;
  let st = V2.decide([cand('A', 0.002, 5), cand('B', 0.003, 5)], rho({ 'A|B': 0.93 }));
  assert.equal(st.get('B'), 'SELECTED'); assert.equal(st.get('A'), 'NOT_SELECTED_DUPLICATE_OF:B');
  st = V2.decide([cand('A', 0.002, 5), cand('B', 0.003, 5)], rho({ 'A|B': -0.93 }));
  assert.equal(st.get('A'), 'NOT_SELECTED_DUPLICATE_OF:B', 'absolute correlation');
  st = V2.decide([cand('A', 0.003, 5), cand('B', 0.002, 5), cand('C', 0.001, 5)], rho({ 'A|B': 0.85, 'B|C': 0.85, 'A|C': 0.2 }));
  assert.deepEqual([st.get('A'), st.get('B'), st.get('C')], ['SELECTED', 'NOT_SELECTED_DUPLICATE_OF:A', 'NOT_SELECTED_DUPLICATE_OF:A'], 'single linkage');
  st = V2.decide([cand('A', 0.003, 5), cand('B', 0.002, 5)], rho({ 'A|B': 0.79 }));
  assert.deepEqual([st.get('A'), st.get('B')], ['SELECTED', 'SELECTED']);
  st = V2.decide([cand('A', 0.003, 5), cand('B', 0.002, 5)], rho({ 'A|B': 0.8 }));
  assert.equal(st.get('B'), 'NOT_SELECTED_DUPLICATE_OF:A', 'the threshold itself merges');
  st = V2.decide([cand('B', 0.002, 5), cand('A', 0.002, 5)], rho({ 'A|B': 0.9 }));
  assert.deepEqual([st.get('A'), st.get('B')], ['SELECTED', 'NOT_SELECTED_DUPLICATE_OF:A'], 'ties: the smaller id');
  // 被扣费拒绝的不参与去重：高相关但成本为负的不会「吃掉」合格的那个
  st = V2.decide([cand('A', 0.003, 5), { ...cand('B', 0.009, 2) }], rho({ 'A|B': 0.95 }));
  assert.deepEqual([st.get('A'), st.get('B')], ['SELECTED', 'NOT_SELECTED_NET_OF_COST']);
});

test('去重的相关：逐日横截面 Spearman 再取均值；rank 与 zscore 的同一个因子 = 1，取负 = -1，不同的因子低于 0.80（验证面板上）', () => {
  freshData();
  const r = runner.requestRound({ generator: GP, cap: KNOWN.length, openedAt: '2026-11-20T02:00:00Z' });
  const f = runner.loadFrozenSpace(); const v = segs.SEGMENTS.VALIDATION;
  const panel = adapter.buildPanel({ sources: sources(), space: f.space, segment: 'VALIDATION', from: segs.SEGMENTS.MINING.from, to: v.to });
  const dsl = require('../services/mining-sandbox/dsl');
  const vals = (formula) => selector.validationStats(dsl.parse(formula, f.dslSpace), panel, { holding_period: 5, rule: R1_SELECTION_RULE, neutralization: runner.neutralizationOf(rounds.roundHead(r.round_id)) }).values;
  const days = panel.dates.map((d, t) => (d >= v.from ? t : -1)).filter((t) => t >= 0);
  const M = V2.meanDailySpearman([vals('rank((-ret_1d))'), vals('zscore((-ret_1d))'), vals('rank(ret_1d)'), vals('rank(pb)')], panel, days);
  assert.ok(Math.abs(M[0][1] - 1) < 1e-9, `rank vs zscore ${M[0][1]}`);
  assert.ok(Math.abs(M[0][2] + 1) < 1e-9, `negated ${M[0][2]}`);
  assert.ok(Math.abs(M[0][3]) < 0.8, `different factors ${M[0][3]}`);
  assert.ok(M[1][0] === M[0][1] && M[3][3] === 1, 'symmetric, unit diagonal');
});

test('上限：每轮最多 20 个，按扣费后均值排序，其余 NOT_SELECTED_CAP；规则里的上限是数据（可以更小）', () => {
  const cs = Array.from({ length: 27 }, (_, i) => cand(`C${String(i).padStart(2, '0')}`, 0.001 + i * 0.0001, 6));
  const st = V2.decide(cs, () => 0);
  const sel = [...st].filter(([, s]) => s === 'SELECTED').map(([id]) => id);
  const cap = [...st].filter(([, s]) => s === 'NOT_SELECTED_CAP').map(([id]) => id);
  assert.equal(sel.length, 20); assert.equal(cap.length, 7);
  assert.deepEqual(cap.sort(), ['C00', 'C01', 'C02', 'C03', 'C04', 'C05', 'C06'], 'the seven lowest net means are cut');
  const small = V2.decide(cs, () => 0, { ...V2.RULE_V2, cap: 3 });
  assert.equal([...small.values()].filter((s) => s === 'SELECTED').length, 3);
  // 去重在上限之前：27 个里 10 个是同一簇，只占 1 个名额
  const dup = V2.decide(cs, (a, b) => (Number(a.slice(1)) < 10 && Number(b.slice(1)) < 10 ? 0.9 : 0));
  assert.equal([...dup.values()].filter((s) => s.startsWith('NOT_SELECTED_DUPLICATE_OF')).length, 9);
  assert.equal([...dup.values()].filter((s) => s === 'SELECTED').length, 18);
  assert.equal(V2.RULE_V2.cap, 20);
});

test('V2 整条路径（执行器里）：放宽扣费折数让候选活下来 → 去重、上限都在选择记录里；记录带规则 sha；清单里的规则是数据', () => {
  const loose = { ...JSON.parse(JSON.stringify(V2.RULE_V2)), net_of_cost: { ...V2.RULE_V2.net_of_cost, positive_folds_min: 1 }, cap: 1 };
  const out = freshData(); const { r, sel } = toSelection(out, manifestWith(loose));
  const id = (n) => `${r.round_id}:${n}`;
  assert.equal(sel.rule_sha256, V2.ruleSha(loose));
  const st = Object.fromEntries(sel.candidates.map((c) => [c.candidate_id, c.status]));
  assert.equal(st[id('A001')], 'SELECTED', 'highest net, smaller id');
  assert.equal(st[id('A002')], `NOT_SELECTED_DUPLICATE_OF:${id('A001')}`, 'zscore of the same factor');
  assert.equal(sel.selected.length, 1, 'cap 1 from the manifest');
  assert.equal(st[id('A003')], 'NOT_SELECTED_CAP', 'survives conditions 1-3, cut by the cap');
  assert.ok(Object.values(st).includes('NOT_SELECTED_CAP'));
  assert.equal(sel.counts.selected, 1);
  const rec = rounds.selectionOf(r.round_id);
  assert.equal(rec.rule_sha256, V2.ruleSha(loose)); assert.deepEqual(rec.selected, sel.selected); assert.deepEqual(rec.not_selected, sel.not_selected);
  const file = JSON.parse(fs.readFileSync(path.join(runDirOf(out, r.round_id), 'selection.json'), 'utf8'));
  assert.equal(rec.selection_sha256, sha(fs.readFileSync(path.join(runDirOf(out, r.round_id), 'selection.json'))));
  assert.equal(file.rule_sha256, rec.rule_sha256);
});

test('只读验证折：非验证面板被拒；留出段来源进不了选择；每个折与每个调仓日都在验证窗口内', () => {
  freshData();
  const f = runner.loadFrozenSpace();
  const mining = adapter.buildPanel({ sources: sources(), space: f.space, segment: 'MINING', from: segs.SEGMENTS.MINING.from, to: segs.SEGMENTS.MINING.to });
  assert.throws(() => V2.netExcess([[]], mining, [], V2.RULE_V2), code(/MINE_SELECT_NOT_VALIDATION_PANEL/));
  assert.throws(() => V2.tradabilityAudit([[]], mining, [], V2.RULE_V2), code(/MINE_SELECT_NOT_VALIDATION_PANEL/));
  assert.throws(() => V2.select([], mining, [], V2.RULE_V2), code(/MINE_SELECT_NOT_VALIDATION_PANEL/));
  const out = freshData(); const r = runner.requestRound({ generator: GP, cap: KNOWN.length, openedAt: '2026-11-20T02:00:00Z' });
  runner.sealHoldout({ roundId: r.round_id, dataRef: 'synthetic:holdout', dataSha256: HOLDOUT_SUMS_SHA });
  assert.throws(() => runner.select({ roundId: r.round_id, sources: [{ ...sources()[0], holdout: true }], outDir: out }), code(/MINE_RUNNER_HOLDOUT_IN_SELECTION/));
  const v = segs.SEGMENTS.VALIDATION;
  const panel = adapter.buildPanel({ sources: sources(), space: f.space, segment: 'VALIDATION', from: segs.SEGMENTS.MINING.from, to: v.to });
  assert.ok(panel.dates[panel.dates.length - 1] <= v.to, 'the selection panel ends inside the validation window; no holdout / test day is in it');
  // 逐折的统计只含折内的调仓日
  const days = panel.dates.map((d, t) => (d >= v.from ? t : -1)).filter((t) => t >= 0);
  const values = panel.dates.map((_, t) => panel.codes.map((__, j) => ((j * 7 + t) % 13)));
  const n = V2.netExcess(values, panel, days, V2.RULE_V2);
  for (const fl of n.fold_net) assert.ok(fl.periods >= 0);
  assert.equal(n.fold_net.reduce((a, x) => a + x.periods, 0), n.periods, 'every period is in exactly one validation fold');
});

test('V1 的轮：选择输出逐字节与改动之前相同（golden 取自改动之前的 origin/main）；记录里没有 V2 的字段', () => {
  const out = freshData(); const { r, sel } = toSelection(out, manifestWith(R1_SELECTION_RULE));
  assert.equal(sel.schema, 'MINING_VALIDATION_SELECTION_V1');
  const file = JSON.parse(fs.readFileSync(path.join(runDirOf(out, r.round_id), 'selection.json'), 'utf8')); delete file.created_at;
  const canon = JSON.stringify(file);
  assert.equal(sha(canon), V1_GOLDEN_SHA256, 'V1 selection.json sha (without created_at)');
  const rec = rounds.selectionOf(r.round_id);
  assert.equal('rule_sha256' in rec, false); assert.equal('not_selected' in rec, false);
  assert.equal(Object.keys(file).includes('counts'), false);
});

test('重放（只读）：V1 轮的候选套 V2，数出每条件后剩几个；轮清单、选择记录、台账一字不动；可交易性审计只报告', () => {
  const out = freshData(); const { r } = toSelection(out, manifestWith(R1_SELECTION_RULE));
  const snap = () => ['mining_rounds.jsonl', 'mining_selections.jsonl'].map((n) => { const f = path.join(out, 'research', n); return fs.existsSync(f) ? sha(fs.readFileSync(f)) : null; });
  const before = snap(); const trialsBefore = fs.readdirSync(out).sort();
  const rep = runner.replaySelectionV2({ roundId: r.round_id, sources: sources() });
  assert.equal(rep.report_only, true); assert.equal(rep.round_manifest_rule_schema, 'VALIDATION_SELECTION_V1');
  assert.deepEqual([rep.counts.evaluated, rep.counts.pass_v1_conditions, rep.counts.pass_net_of_cost, rep.counts.after_dedup, rep.counts.selected], [6, 4, 1, 1, 1], 'LINEAR_RAW_V1 manifests (R1 test helper): 4 pass V1, 1 survives net-of-cost');
  assert.deepEqual(snap(), before, 'round record and selection record unchanged');
  assert.deepEqual(fs.readdirSync(out).sort(), trialsBefore, 'nothing written');
  assert.equal(rounds.selectionOf(r.round_id).rule.schema, 'VALIDATION_SELECTION_V1');
  const aud = runner.tradabilityAuditFamily({ roundId: r.round_id, sources: sources() });
  assert.equal(aud.report_only, true); assert.equal(aud.gating, false);
  assert.ok(aud.candidates.length >= 1 && aud.candidates.every((c) => c.gating === false && c.legs.rebalance_days > 0));
  assert.ok(aud.candidates.every((c) => c.legs.st === 0 && c.legs.no_open === 0), 'universe excludes ST and suspended names at the decision day');
  assert.deepEqual(fs.readdirSync(out).sort(), trialsBefore, 'the audit writes nothing either');
});

test('测试口子：QRP_TEST_SELECTION_RULE_V1 只在系统临时目录下的数据目录里有效；生产（目录在别处）带着它开轮被拒；不带它就是 V2', () => {
  freshData();
  process.env.QRP_TEST_SELECTION_RULE_V1 = '1';
  try {
    const r = runner.requestRound({ generator: GP, cap: KNOWN.length, openedAt: '2026-11-20T02:00:00Z' });
    assert.equal(r.selection_rule.schema, 'VALIDATION_SELECTION_V1');
    const prior = process.env.QRP_DATA_DIR; process.env.QRP_DATA_DIR = '/srv/not-a-temp-dir/qrp-data';
    try { assert.throws(() => runner.requestRound({ generator: GP, cap: KNOWN.length, openedAt: '2026-11-20T02:00:00Z' }), code(/MINE_RUNNER_TEST_SEAM_OUTSIDE_TMP/)); } finally { process.env.QRP_DATA_DIR = prior; }
  } finally { delete process.env.QRP_TEST_SELECTION_RULE_V1; }
  freshData();
  assert.equal(runner.requestRound({ generator: GP, cap: KNOWN.length, openedAt: '2026-11-20T02:00:00Z' }).selection_rule.schema, 'MINING_VALIDATION_SELECTION_V2');
});

test('命令行 selection-v2-replay / tradability-audit：只读、只报告，报告写进 <out>/reports，台账不动', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-f2-cli-')); const data = path.join(out, 'qrp-data'); process.env.QRP_DATA_DIR = data;
  const { r } = toSelection(out); // requestRound: RANK_GAUSS_V2 + V2 (the child process refuses the legacy LINEAR_RAW_V1 seam rounds)
  const ledger = () => fs.readdirSync(path.join(data, 'research')).sort().map((n) => `${n}:${sha(fs.readFileSync(path.join(data, 'research', n)))}`);
  const before = ledger();
  const CLI = path.join(__dirname, '..', 'services/mining-sandbox/round-runner/cli.js');
  const run = (cmd) => spawnSync(process.execPath, [CLI, cmd, '--out', out, '--round', r.round_id, '--lane', fx.dirs.lane, '--tail', fx.dirs.tail], { env: { ...cleanEnv(), QRP_DATA_DIR: data, QRP_PRODUCT_MILESTONE_AUTHORITY: AUTH }, encoding: 'utf8' });
  const a = run('selection-v2-replay'); assert.equal(a.status, 0, a.stderr);
  assert.deepEqual(JSON.parse(a.stdout).counts.evaluated, 6);
  const b = run('tradability-audit'); assert.equal(b.status, 0, b.stderr);
  assert.ok(JSON.parse(b.stdout).candidates >= 1);
  assert.ok(fs.existsSync(path.join(out, 'reports', `selection-v2-replay.${r.round_id}.json`)));
  assert.deepEqual(ledger(), before, 'the ledger is untouched');
});

test('条件 2（plan-coord Q2）：前 20% 只做多、扣自己的成本，减同期池内等权毛收益；没有空头腿；成本口径 GMINE_ITEM6_COST_GATE_FLOORS 并披露漏掉的两项', () => {
  const n = V2.RULE_V2.net_of_cost;
  assert.equal(n.cost_basis, 'GMINE_ITEM6_COST_GATE_FLOORS');
  assert.equal(n.measure, 'TOP20_LONG_ONLY_NET_MINUS_EQUAL_WEIGHT_UNIVERSE_GROSS');
  assert.deepEqual([n.cost_basis_omitted.exchange_fee_bp, n.cost_basis_omitted.transfer_fee_bp], [0.541, 0.1]);
  assert.equal('legs' in n, false, 'no short leg in the rule');
  assert.equal(require('../services/mining-sandbox/round-runner/holdout-scoring').NET.cost.commission_bps, 2.5);
  freshData();
  const r = runner.requestRound({ generator: GP, cap: KNOWN.length, openedAt: '2026-11-20T02:00:00Z' });
  const f = runner.loadFrozenSpace(); const v = segs.SEGMENTS.VALIDATION;
  const panel = adapter.buildPanel({ sources: sources(), space: f.space, segment: 'VALIDATION', from: segs.SEGMENTS.MINING.from, to: v.to });
  const days = panel.dates.map((d, t) => (d >= v.from ? t : -1)).filter((t) => t >= 0);
  const dsl = require('../services/mining-sandbox/dsl');
  const values = selector.validationStats(dsl.parse('rank((-ret_1d))', f.dslSpace), panel, { holding_period: 5, rule: R1_SELECTION_RULE, neutralization: runner.neutralizationOf(rounds.roundHead(r.round_id)) }).values;
  const ex = V2.netExcess(values, panel, days, V2.RULE_V2);
  const book = require('../services/mining-sandbox/round-runner/holdout-scoring').longOnly(values, panel, 5, days);
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  assert.ok(Math.abs(ex.net_mean - mean(book.periods.map((p) => p.net - p.bench))) < 1e-12, 'mean of (net long-only - equal-weight gross) over the validation periods');
  assert.equal(ex.periods, book.periods.length);
  assert.equal(ex.fold_net.length, 6);
  assert.ok(ex.limit_events && typeof ex.limit_events.entry_blocked_limit_up === 'number');
  assert.ok(ex.positive_folds === ex.fold_net.filter((x) => x.net_mean > 0).length);
});

const V1_GOLDEN_SHA256 = '10a3a84de77815e36ad967e37212a9a85e594757c6ca9edae9dd542e699d501c';
