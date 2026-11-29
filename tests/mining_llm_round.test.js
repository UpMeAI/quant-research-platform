'use strict';
/**
 * RF1116 P2：大模型生成方经执行器跑一轮（合成数据 + 假的 DeepSeek：tests/fixtures/mining-llm/fake-step.js 在子进程里跑真的网络那一步，transport 是假的）。
 * 冻结的验收（续 mining_llm_generator.test.js 的 A1–A10）：
 *   B1 开轮：模型、知识截止日（= 发布日）、配置的 sha、钉住的版本、本轮的 token 上限都从配置写进轮次清单（预登记）；调用方另给模型 → MINE_RUNNER_LLM_MODEL_NOT_PINNED；
 *      GP 轮的清单不变（没有 llm 块）；开轮到生成之间配置变了 → MINE_RUNNER_LLM_CONFIG_CHANGED（失败即关，不是等待）。
 *   B2 校验与计数：每行都过 DSL 解析；解析不过的 PARSE_REFUSED、已试过的 DEDUPED，都记试验台账、都计入 N 和每轮 200；每次只要「剩下的上限」那么多；到上限停、不补。
 *   B3 反馈只有挖掘段分数：后一次调用的提示词带前几批的挖掘段分数与已试公式；验证折选择（selection.json）、留出段的任何东西都不进提示词；交换目录的请求只有固定几个键。
 *   B4 计量：每次调用一行 MINING_LLM_CALL_V1（用量、计入的 token、模型名、版本、请求 sha）；发之前「已用 + 这次的上界」超过本轮上限 → STOPPED_TOKEN_CAP，不发；调用次数上限 → STOPPED_CALL_CAP。
 *   B5 等待态：密钥不在、额度 / 限流、模型对不上 → 记一行（原始错误照留）、本轮留在 OPEN、不选择、不重试；续跑（--resume）从下一个尝试接着来；N 只算真的尝试。
 *   B6 命令行：开新轮之前先探活；网络那一步不答、没有密钥 → 退出码 75，一轮都不开、N 不变；探活过了才开轮、生成、选择（退出码 0）；续跑的生成方式要和轮次一致。
 *   B7 密钥从不出现在输出目录、台账、交换目录或命令行输出里。
 */
const { dataRoot } = require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const cleanEnv = require('./_clean_env'); // spawned runner CLIs must not inherit the test seam that _mining_manifest.js sets

const AUTH = 'TEST_LLM_ROUND_AUTHORITY';
process.env.QRP_PRODUCT_MILESTONE_AUTHORITY = AUTH;
const { makeMiningDataFixture } = require('./_mining_data_fixture');
const adapter = require('../services/mining-sandbox/data-adapter');
const runner = require('../services/mining-sandbox/round-runner');
const rounds = require('../services/mining-rounds');
const trials = require('../services/trial-ledger');
const llm = require('../services/mining-sandbox/llm');
const segs = require('../services/mining-sandbox/segments');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'services/mining-sandbox/round-runner/cli.js');
const FAKE_STEP = path.join(__dirname, 'fixtures/mining-llm/fake-step.js');
const FAKE_KEY = 'sk-fake-research-key-1111-DO-NOT-USE-b2c4d6';
const fx = makeMiningDataFixture(fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-round-fx-')));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const code = (re) => (e) => { assert.match(e.code || e.message, re); return true; };
const HOLDOUT_SUMS_SHA = sha(fs.readFileSync(path.join(fx.dirs.holdout, 'SHA256SUMS')));
const sources = () => [adapter.csvDirSource(fx.dirs.lane, { mode: 'HISTORY', label: 'lane' }), adapter.csvDirSource(fx.dirs.tail, { mode: 'LIVE', label: 'tail' })];
const freshData = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-round-data-')); process.env.QRP_DATA_DIR = d; return d; };
const roundTrials = (id) => [...trials.heads().values()].filter((t) => t.role === 'MINED_CANDIDATE' && t.mining && t.mining.round_id === id);
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const runDirOf = (out, id) => path.join(out, 'rounds', id.replace(/[^A-Za-z0-9_-]/g, '_'));
const COV = Object.freeze({ min_names_per_day: 5 });
const LLM_OPTS = Object.freeze({ pollMs: 10, waitPolls: 3000 });
const walkFiles = (d, out = []) => { if (!fs.existsSync(d)) return out; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walkFiles(p, out); else out.push(p); } return out; };
const noKeyIn = (dirs, extra = []) => {
  for (const d of dirs) for (const f of walkFiles(d)) assert.ok(!fs.readFileSync(f).includes(FAKE_KEY), `key leaked into ${f}`);
  for (const s of extra) assert.ok(!String(s).includes(FAKE_KEY), 'key leaked into output');
};
const keyFile = () => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-key-')), 'deepseek-research.env'); fs.writeFileSync(f, `DEEPSEEK_RESEARCH_API_KEY=${FAKE_KEY}\n`); fs.chmodSync(f, 0o600); return f; };
const promptText = (body) => body.messages.map((m) => m.content).join('\n');

/** 起一个假的网络那一步（子进程）。 */
function startStep(out, responses, { key = true } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-step-'));
  const scenario = path.join(d, 'scenario.json'); fs.writeFileSync(scenario, JSON.stringify({ responses }));
  const calls = path.join(d, 'calls.jsonl'); const err = path.join(d, 'stderr.log');
  const child = spawn(process.execPath, [FAKE_STEP, path.join(out, 'llm-exchange'), scenario, calls, key ? keyFile() : '/nonexistent/deepseek-research.env'],
    { stdio: ['ignore', 'ignore', fs.openSync(err, 'w')] });
  return { child, calls: () => lines(calls), stderr: () => fs.readFileSync(err, 'utf8'), stop: () => new Promise((res) => { if (child.exitCode !== null) res(); else { child.on('exit', res); child.kill('SIGTERM'); } }) };
}
const C1 = ['rank(pb)', 'zscore((-ret_1d))', 'nope(close_hfq)', 'rank(close)', 'Here are ten formulas:', 'rank( pb )', 'rank((-ts_mean(ret_1d,5)))', 'zscore(turnover_f)',
  'rank(ts_delta(close_hfq,1))', 'rank(dv_ttm)', 'rank(ps_ttm)'];
const C2 = ['rank(pe_ttm)', 'rank(ps_ttm)', 'zscore(amount)', 'rank(ts_std(ret_1d,20))', 'rank(circ_mv)', 'rank((-total_mv))', 'zscore(ts_mean(turnover_f,5))', 'rank(abs(ret_1d))',
  'rank(ts_rank(close_hfq,20))', 'zscore(log(amount))'];
const C3 = ['rank(ts_corr(close_hfq,amount,20))', 'rank(sign(ret_1d))', 'rank(ts_mean(ret_1d,60))', 'zscore(pb)', 'zscore(dv_ttm)'];
const openLlm = (o = {}) => {
  const r = runner.requestRound({ generator: { mode: 'AI_MINED_LLM' }, openedAt: '2026-12-01T02:00:00Z', coverageFloor: COV, ...o });
  runner.sealHoldout({ roundId: r.round_id, dataRef: 'synthetic:holdout', dataSha256: HOLDOUT_SUMS_SHA });
  return r;
};
const gen = (out, roundId, o = {}) => runner.generate({ roundId, sources: sources(), outDir: out, registeredBy: AUTH, coverageFloor: COV, llm: LLM_OPTS, ...o });
const runGenerate = gen;

test('B1 开轮：模型与上限从配置写进清单；调用方不能换模型；GP 轮清单不变；开轮后配置变了 → MINE_RUNNER_LLM_CONFIG_CHANGED', () => {
  freshData();
  const { config, sha256 } = llm.loadConfig();
  const r = runner.requestRound({ generator: { mode: 'AI_MINED_LLM' }, openedAt: '2026-12-01T02:00:00Z', coverageFloor: COV });
  const g = r.generator;
  assert.deepEqual([g.mode, g.model, g.model_knowledge_cutoff, g.gp_seed], ['AI_MINED_LLM', 'deepseek-v4-pro', '2026-08-13', null]);
  assert.deepEqual(g.llm, { config_path: 'config/mining_llm_generator.v1.json', config_sha256: sha256, provider: 'DEEPSEEK', served_version: 'DeepSeek-V4-Pro-0813',
    release_date: '2026-08-13', tokens_per_round: config.limits.tokens_per_round, calls_per_round: config.limits.calls_per_round,
    formulas_per_call: config.batch.formulas_per_call, max_tokens: config.request.max_tokens,
    // F3: a new round records where its mechanism ids came from; with no imported MECHANISM_REQUEST_V1 row that is the explicit fallback to the config's five ids
    mechanism_source: { kind: 'FALLBACK_CONFIG_PROMPT_IDS', reason: 'NO_IMPORTED_REQUESTS', ids: config.prompt.mechanisms.ids, request_hashes: [],
      register_sha256: sha(fs.readFileSync(path.join(ROOT, 'config/research_mechanism_register.v1.json'))), expressibility_sha256: sha(fs.readFileSync(path.join(ROOT, 'config/mining_mechanism_expressibility.v1.json'))) } });
  assert.equal(r.cap, 200);
  assert.ok(r.holdout.from > g.model_knowledge_cutoff);
  for (const m of [{ model: 'deepseek-flash', model_knowledge_cutoff: '2026-10-17' }, { model: 'deepseek-v4-pro', model_knowledge_cutoff: '2026-09-30' },
    { model: 'deepseek-flash' }, { model: 'deepseek-flash', model_knowledge_cutoff: '2026-08-13' }, { model: 'deepseek-v4-pro-1201', model_knowledge_cutoff: '2026-08-13' }]) {
    assert.throws(() => runner.requestRound({ generator: { mode: 'AI_MINED_LLM', ...m }, openedAt: '2026-12-02T02:00:00Z' }), code(/MINE_RUNNER_LLM_MODEL_NOT_PINNED/));
  }
  freshData();
  const gp = runner.requestRound({ generator: { mode: 'AI_MINED_GP', gp_seed: 3 }, openedAt: '2026-12-01T02:00:00Z' });
  assert.deepEqual(Object.keys(gp.generator).sort(), ['gp_seed', 'mode', 'model', 'model_knowledge_cutoff'], 'GP manifest unchanged');
  // 开轮之后配置变了（换了版本、改了上限）：生成拒绝，不进等待
  const out = freshData();
  const r2 = openLlm();
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/mining_llm_generator.v1.json'), 'utf8'));
  raw.limits.tokens_per_round += 1;
  assert.throws(() => runner.internals.withLlmConfig(Buffer.from(JSON.stringify(raw)), () => gen(out, r2.round_id)), code(/MINE_RUNNER_LLM_CONFIG_CHANGED/));
  assert.equal(roundTrials(r2.round_id).length, 0);
});

test('B2 / B3 / B4 / B7 一轮（上限 24）：每行过 DSL；拒的、重的都计入 N；每次只要剩下的；反馈只有挖掘段分数；每次调用计量；密钥不落盘', async () => {
  const out = freshData();
  const r = openLlm({ cap: 24 });
  const s = startStep(out, [{ content: C1 }, { content: C2 }, { content: C3 }]);
  let g;
  try { g = gen(out, r.round_id); } finally { await s.stop(); }
  assert.equal(g.total, 24);
  assert.deepEqual([g.status, g.llm.state, g.llm.halted], ['CAP_REACHED', null, false]);
  assert.equal(g.attempts.scored + g.attempts.unscorable + g.attempts.parse_refused + g.attempts.deduped, 24);
  assert.deepEqual([g.attempts.parse_refused, g.attempts.deduped], [3, 1], 'refused: nope(), an unregistered reading, chatter; deduped: rank( pb ). Overflow lines (call 1 rank(ps_ttm), call 3 zscore(dv_ttm)) are not attempts');
  const rows = roundTrials(r.round_id);
  assert.equal(rows.length, 24);
  assert.equal(rounds.familyN('CN_A', 5), 24, 'every attempt counts in N');
  const by = (a) => rows.filter((t) => (t.rule_config.attempt || 'SCORED') === a).map((t) => t.rule_config.formula).sort();
  assert.deepEqual(by('PARSE_REFUSED'), ['Here are ten formulas:', 'nope(close_hfq)', 'rank(close)'].sort());
  assert.ok(rows.every((t) => t.mining.generator === 'AI_MINED_LLM'));
  // 网络那一步看到的：三次，每次只是普通补全、模型钉住；第三次只要剩下的 4 个
  const calls = s.calls();
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.deepEqual(Object.keys(c.body).sort(), ['max_tokens', 'messages', 'model', 'stream', 'temperature']);
    assert.deepEqual([c.body.model, c.body.stream, c.auth_ok, c.url], ['deepseek-v4-pro', false, true, 'https://api.deepseek.com/chat/completions']);
    const t = promptText(c.body);
    for (const d of [segs.SEGMENTS.VALIDATION.from, segs.SEGMENTS.VALIDATION.to, segs.SEGMENTS.HOLDOUT.from, segs.SEGMENTS.HOLDOUT.to]) assert.ok(!t.includes(d), d);
  }
  assert.match(promptText(calls[0].body), /exactly 10 /); assert.match(promptText(calls[2].body), /exactly 4 /);
  // 反馈：第二次的提示词带第一批的挖掘段分数（取自试验台账）与已试公式（含被拒的原文）
  const t2 = promptText(calls[1].body);
  const first = rows.filter((t) => t.mining.candidate_id <= `${r.round_id}:A010`);
  for (const t of first) assert.ok(t2.includes(t.rule_config.formula), t.rule_config.formula);
  for (const t of first.filter((x) => typeof x.metrics.mining_segment_score === 'number')) assert.ok(t2.includes(llm.formatScore(t.metrics.mining_segment_score)), t.rule_config.formula);
  assert.equal((promptText(calls[0].body).match(/\(none yet\)/g) || []).length, 2, 'nothing scored or tried before the first call');
  // 计量
  const callRows = rounds.llmCalls(r.round_id);
  assert.equal(callRows.length, 3);
  assert.deepEqual(callRows.map((c) => [c.seq, c.final, c.outcome, c.tokens_metered, c.tokens_basis, c.model_reported, c.served_version]),
    [[1, true, 'OK', 1500, 'USAGE', 'deepseek-v4-pro', 'NOT_REPORTED'], [2, true, 'OK', 1500, 'USAGE', 'deepseek-v4-pro', 'NOT_REPORTED'], [3, true, 'OK', 1500, 'USAGE', 'deepseek-v4-pro', 'NOT_REPORTED']]);
  assert.deepEqual(callRows.map((c) => [c.n_requested, c.formulas_returned, c.lines_overflow]), [[10, 10, 1], [10, 10, 0], [4, 4, 1]]);
  assert.ok(callRows.every((c) => c.request_sha256 === sha(JSON.stringify(calls[c.seq - 1].body)) && c.config_sha256 === llm.loadConfig().sha256));
  assert.deepEqual(callRows[0].usage, { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1200, reasoning_tokens: null });
  assert.deepEqual(rounds.llmUsage(r.round_id), { calls: 3, tokens_metered: 4500, last_outcome: 'OK' });
  const gj = JSON.parse(fs.readFileSync(path.join(runDirOf(out, r.round_id), 'generate.json'), 'utf8'));
  assert.deepEqual([gj.generator.mode, gj.generator.model, gj.generator.config_sha256], ['AI_MINED_LLM', 'deepseek-v4-pro', llm.loadConfig().sha256]);
  assert.deepEqual([gj.llm.calls, gj.llm.tokens_metered, gj.llm.tokens_per_round, gj.llm.state], [3, 4500, r.generator.llm.tokens_per_round, null]);
  // 交换目录的请求只有固定几个键
  const reqs = fs.readdirSync(path.join(out, 'llm-exchange')).filter((n) => n.endsWith('.req.json'));
  assert.equal(reqs.length, 3);
  for (const n of reqs) assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(out, 'llm-exchange', n), 'utf8'))).sort(), ['body', 'key', 'kind', 'request_sha256', 'round_id', 'schema', 'written_at']);
  noKeyIn([out], [JSON.stringify(g), s.stderr()]);

  // B3：第二轮（同月）看不到第一轮的验证折选择；能看到它试过的公式（只有公式），本轮的分数一开始是空的
  const sel = runner.select({ roundId: r.round_id, sources: sources(), outDir: out });
  const selText = fs.readFileSync(path.join(runDirOf(out, r.round_id), 'selection.json'), 'utf8');
  const rB = openLlm({ openedAt: '2026-12-02T02:00:00Z', cap: 3 });
  const s2 = startStep(out, [{ content: ['rank(ts_mean(pb,20))', 'zscore(ts_delta(pb,5))', 'rank(ts_std(turnover_f,60))'] }]);
  try { gen(out, rB.round_id); } finally { await s2.stop(); }
  const tB = promptText(s2.calls()[0].body);
  for (const t of rows) assert.ok(tB.includes(t.rule_config.formula), 'tried formulas of the earlier round');
  for (const t of rows.filter((x) => typeof x.metrics.mining_segment_score === 'number')) assert.ok(!tB.includes(llm.formatScore(t.metrics.mining_segment_score)), 'no score of another round');
  for (const c of sel.candidates) {
    const vals = [c.mean_ic, ...(c.fold_ic || []).map((f) => f.ic_mean)].filter((v) => typeof v === 'number' && Math.abs(v) > 1e-6);
    for (const v of vals) assert.ok(!tB.includes(llm.formatScore(v)), `validation statistic ${v} leaked`);
  }
  for (const w of ['selected', 'validation', 'fold', 'holdout']) assert.ok(!tB.toLowerCase().includes(w), w);
  assert.ok(selText.length > 0);
});

test('B5 等待态：额度用完（402）→ WAITING_QUOTA，本轮留在 OPEN、只发一次、原始错误照留；续跑从第 11 个尝试接着来', async () => {
  const out = freshData();
  const r = openLlm({ cap: 20 });
  const s = startStep(out, [{ content: C2 }, { status: 402, json: { error: { message: 'Insufficient Balance', type: 'unknown_error' } } }]);
  let g;
  try { g = gen(out, r.round_id); } finally { await s.stop(); }
  assert.deepEqual([g.status, g.llm.state, g.llm.halted, g.total], ['OPEN', 'WAITING_QUOTA', true, 10]);
  assert.equal(s.calls().length, 2, 'no retry after the quota error');
  const last = rounds.llmCalls(r.round_id).slice(-1)[0];
  assert.deepEqual([last.seq, last.final, last.outcome, last.http_status, last.tokens_metered], [2, true, 'WAITING_QUOTA', 402, 0]);
  assert.match(last.raw_error, /Insufficient Balance/);
  assert.equal(rounds.llmState(r.round_id).outcome, 'WAITING_QUOTA');
  assert.equal(rounds.roundHead(r.round_id).status, 'OPEN');
  assert.equal(rounds.selectionOf(r.round_id), null, 'no selection while waiting');
  assert.equal(rounds.familyN('CN_A', 5), 10);
  const gj = JSON.parse(fs.readFileSync(path.join(runDirOf(out, r.round_id), 'generate.json'), 'utf8'));
  assert.deepEqual([gj.status, gj.llm.state], ['OPEN', 'WAITING_QUOTA']);
  // 续跑（Owner 充值之后，人工 resume）
  const s2 = startStep(out, [{ content: C3.concat(C1) }]);
  let g2;
  try { g2 = gen(out, r.round_id); } finally { await s2.stop(); }
  assert.deepEqual([g2.status, g2.total, g2.llm.state], ['CAP_REACHED', 20, null]);
  assert.equal(s2.calls().length, 1);
  assert.deepEqual(rounds.llmCalls(r.round_id).map((c) => [c.seq, c.outcome]), [[1, 'OK'], [2, 'WAITING_QUOTA'], [3, 'OK']]);
  assert.deepEqual(roundTrials(r.round_id).map((t) => t.mining.candidate_id).sort().slice(10, 12), [`${r.round_id}:A011`, `${r.round_id}:A012`]);
  assert.equal(rounds.familyN('CN_A', 5), 20);
});

test('B5 等待态：密钥不在 → WAITING_KEY_ABSENT、一次网络都不连、N 不变；限流 429 → WAITING_RATE_LIMITED；模型名对不上 → WAITING_MODEL_MISMATCH、那批公式不用', async () => {
  const out = freshData();
  const r = openLlm({ cap: 10 });
  const s = startStep(out, [{ content: C1 }], { key: false });
  let g;
  try { g = gen(out, r.round_id); } finally { await s.stop(); }
  assert.deepEqual([g.status, g.llm.state, g.total], ['OPEN', 'WAITING_KEY_ABSENT', 0]);
  assert.equal(s.calls().length, 0);
  assert.equal(rounds.familyN('CN_A', 5), 0);
  assert.deepEqual(rounds.llmCalls(r.round_id).map((c) => [c.outcome, c.tokens_metered, c.final]), [['WAITING_KEY_ABSENT', 0, true]]);
  const s2 = startStep(out, [{ status: 429, json: { error: { message: 'Rate Limit Reached' } } }]);
  try { g = gen(out, r.round_id); } finally { await s2.stop(); }
  assert.deepEqual([g.llm.state, g.total, s2.calls().length], ['WAITING_RATE_LIMITED', 0, 1]);
  assert.match(rounds.llmState(r.round_id).raw_error, /Rate Limit Reached/);
  const s3 = startStep(out, [{ content: C2, model: 'deepseek-v4-pro-1201' }]);
  try { g = gen(out, r.round_id); } finally { await s3.stop(); }
  assert.deepEqual([g.llm.state, g.total], ['WAITING_MODEL_MISMATCH', 0]);
  assert.equal(rounds.familyN('CN_A', 5), 0, 'formulas from a mismatched model are not used');
  const mm = rounds.llmState(r.round_id);
  assert.deepEqual([mm.model_reported, mm.tokens_metered, mm.final], ['deepseek-v4-pro-1201', 1500, true]);
  noKeyIn([out]);
});

test('B4 上限：发之前「已用 + 这次的上界」超过本轮 token 上限 → STOPPED_TOKEN_CAP、不发；调用次数到上限 → STOPPED_CALL_CAP', async () => {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/mining_llm_generator.v1.json'), 'utf8'));
  const big = { prompt_tokens: 30000, completion_tokens: 10000, total_tokens: 40000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 30000 };
  const capped = JSON.parse(JSON.stringify(raw)); capped.limits.tokens_per_round = 45000; // one call's upper bound ≈ prompt estimate + max_tokens (≈ 19.5k): 40000 used + 19.5k > 45000
  const out = freshData();
  await runner.internals.withLlmConfig(Buffer.from(JSON.stringify(capped)), async () => {
    const r = openLlm({ cap: 40 });
    assert.equal(r.generator.llm.tokens_per_round, 45000);
    const s = startStep(out, [{ content: C2, usage: big }]);
    let g;
    try { g = gen(out, r.round_id); } finally { await s.stop(); }
    assert.deepEqual([g.llm.state, g.llm.halted, g.total, g.status, g.llm.generation_closed], ['STOPPED_TOKEN_CAP', true, 10, 'OPEN', true]);
    assert.equal(s.calls().length, 1, 'the second call is not sent');
    assert.equal(fs.readdirSync(path.join(out, 'llm-exchange')).filter((n) => n.endsWith('.req.json')).length, 1, 'no request written for it');
    const st = rounds.llmState(r.round_id);
    assert.deepEqual([st.outcome, st.final, st.tokens_metered], ['STOPPED_TOKEN_CAP', false, 0]);
    assert.ok(rounds.llmUsage(r.round_id).tokens_metered <= 45000);
    // a provider that reports more than one call can consume is not trusted blindly either: the next pre-check starts from the real used count
    assert.equal(rounds.llmUsage(r.round_id).tokens_metered, 40000);
  });
  const calls1 = JSON.parse(JSON.stringify(raw)); calls1.limits.calls_per_round = 1;
  const out2 = freshData();
  await runner.internals.withLlmConfig(Buffer.from(JSON.stringify(calls1)), async () => {
    const r = openLlm({ cap: 40 });
    const s = startStep(out2, [{ content: C2 }]);
    let g;
    try { g = gen(out2, r.round_id); } finally { await s.stop(); }
    assert.deepEqual([g.llm.state, g.total, s.calls().length, g.llm.generation_closed], ['STOPPED_CALL_CAP', 10, 1, true]);
  });
});

test('F3 the prompt names the mechanism ids the round froze: imported register ids reach the formula request; with none imported all five (the fallback) do; an old round (no mechanism_source) reads the config', async () => {
  const MR = require('../services/mining-rounds/mechanism-requests');
  const FX = path.join(__dirname, 'fixtures', 'mechanism-requests');
  const names = ['SEL.XSEC.VALUE_YIELD', 'SEL.XSEC.LOW_TURNOVER', 'SEL.XSEC.REVERSAL', 'SEL.XSEC.LOW_VOLATILITY', 'SEL.XSEC.PRICE_VOLUME_CORR'];
  const promptOf = async (out, r) => { const s = startStep(out, [{ content: C2 }]); try { gen(out, r.round_id); } finally { await s.stop(); } return promptText(s.calls()[0].body); };
  // imported: the desk's CN SELECT row narrowed to two ids
  const out = freshData();
  const w = JSON.parse(fs.readFileSync(path.join(FX, 'week-W47-cn-select.skeleton.json'), 'utf8'));
  const row = w.mechanismRequests.find((x) => x.findingId === 'RLF-2026W47-14');
  Object.assign(row, { registeredMechanismIds: ['SEL.XSEC.VALUE_YIELD', 'SEL.XSEC.REVERSAL'], readingsAvailable: ['close_hfq', 'ret_1d', 'pe_ttm', 'pb', 'ps_ttm', 'dv_ttm'] });
  MR.recordWeek(Buffer.from(JSON.stringify(w)), { importedBy: AUTH });
  const r = openLlm({ cap: 10 });
  assert.equal(r.generator.llm.mechanism_source.kind, 'IMPORTED_REQUESTS');
  const t = await promptOf(out, r);
  assert.ok(t.includes('SEL.XSEC.VALUE_YIELD') && t.includes('SEL.XSEC.REVERSAL'));
  for (const n of names.filter((x) => !['SEL.XSEC.VALUE_YIELD', 'SEL.XSEC.REVERSAL'].includes(x))) assert.ok(!t.includes(n), `${n} was not requested`);
  // nothing imported (a round after the requests were used): the explicit fallback, all five
  const out2 = freshData();
  const r2 = openLlm({ cap: 10 });
  assert.equal(r2.generator.llm.mechanism_source.kind, 'FALLBACK_CONFIG_PROMPT_IDS');
  const t2 = await promptOf(out2, r2);
  for (const n of names) assert.ok(t2.includes(n), n);
  // an old round: manifest without mechanism_source (the nine-key block), generated through the same path
  const out3 = freshData();
  const r3 = openLlm({ cap: 10 });
  const rec = JSON.parse(fs.readFileSync(path.join(process.env.QRP_DATA_DIR, 'research', 'mining_rounds.jsonl'), 'utf8').split('\n').filter(Boolean).pop());
  delete rec.generator.llm.mechanism_source; delete rec.record_hash; rec.record_hash = trials.recordHash(rec);
  fs.writeFileSync(path.join(process.env.QRP_DATA_DIR, 'research', 'mining_rounds.jsonl'), `${JSON.stringify(rec)}\n`);
  assert.equal('mechanism_source' in rounds.roundHead(r3.round_id).generator.llm, false);
  const t3 = await promptOf(out3, { round_id: rec.round_id });
  for (const n of names) assert.ok(t3.includes(n), `old round: ${n}`);
});

test('B6 命令行：开新轮之前先探活；网络那一步不答或没有密钥 → 退出码 75、一轮都不开；探活过了才开轮、生成到上限、选择；续跑的生成方式要和轮次一致', async () => {
  const base = (out) => ['generate', '--generator', 'AI_MINED_LLM', '--out', out, '--lane', fx.dirs.lane, '--tail', fx.dirs.tail, '--min-names-per-day', '5',
    '--holdout-ref', 'synthetic:holdout', '--holdout-sha256', HOLDOUT_SUMS_SHA, '--llm-poll-ms', '10'];
  const env = (out) => ({ ...cleanEnv(), QRP_DATA_DIR: path.join(out, 'qrp-data'), QRP_PRODUCT_MILESTONE_AUTHORITY: AUTH });
  const cliAsync = (args, e) => new Promise((res) => {
    const c = spawn(process.execPath, [CLI, ...args], { env: e }); let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    c.on('exit', (status) => res({ status, stdout, stderr }));
  });
  // 网络那一步没起：探活等不到 → 75，没开轮
  const o1 = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-cli-'));
  const a = spawnSync(process.execPath, [CLI, ...base(o1), '--llm-wait-seconds', '1'], { env: env(o1), encoding: 'utf8' });
  assert.equal(a.status, 75, a.stderr);
  const ao = JSON.parse(a.stdout);
  assert.deepEqual([ao.command, ao.round_id, ao.status, ao.llm_state], ['generate', null, 'WAITING', 'WAITING_STEP_NO_RESPONSE']);
  assert.ok(!fs.existsSync(path.join(o1, 'qrp-data', 'research', 'mining_rounds.jsonl')), 'no round opened');
  assert.equal(fs.statSync(path.join(o1, 'llm-exchange')).mode & 0o777, 0o777, 'exchange dir is shared with the step container (a different host uid)');
  assert.ok(fs.statSync(path.join(o1, 'llm-exchange')).mode & 0o1000, 'sticky bit: each side deletes only its own files');
  // 没有密钥：探活答 WAITING_KEY_ABSENT → 75，没开轮
  const o2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-cli-'));
  const s2 = startStep(o2, [{ content: ['OK'] }], { key: false });
  const b = await cliAsync([...base(o2), '--llm-wait-seconds', '20'], env(o2)); await s2.stop();
  assert.equal(b.status, 75, b.stderr);
  assert.deepEqual([JSON.parse(b.stdout).llm_state, JSON.parse(b.stdout).round_id], ['WAITING_KEY_ABSENT', null]);
  assert.ok(!fs.existsSync(path.join(o2, 'qrp-data', 'research', 'mining_rounds.jsonl')));
  assert.equal(s2.calls().length, 0);
  // 都好：探活 → 开轮 → 生成到 12 → 选择
  const o3 = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-cli-'));
  const s3 = startStep(o3, [{ content: ['OK'] }, { content: C2 }, { content: C3 }]);
  const c = await cliAsync([...base(o3), '--cap', '12', '--llm-wait-seconds', '60', '--opened-at', '2026-12-01T02:00:00Z'], env(o3)); await s3.stop();
  assert.equal(c.status, 0, c.stderr);
  const co = JSON.parse(c.stdout);
  assert.deepEqual([co.command, co.status, co.total], ['generate', 'CAP_REACHED', 12]);
  assert.equal(co.ping.outcome, 'OK');
  const calls = s3.calls();
  assert.equal(calls.length, 3);
  assert.ok(!/formula/i.test(promptText(calls[0].body)), 'the first call is the non-formula ping');
  process.env.QRP_DATA_DIR = path.join(o3, 'qrp-data');
  assert.equal(rounds.familyN('CN_A', 5), 12, 'the ping counts nothing in N');
  assert.equal(rounds.llmCalls(co.round_id).length, 2, 'the ping is not a round call');
  assert.ok(rounds.selectionOf(co.round_id));
  // 续跑：生成方式和轮次不一致 → 拒；--seed 不给大模型
  const d = spawnSync(process.execPath, [CLI, 'generate', '--generator', 'AI_MINED_GP', '--out', o3, '--lane', fx.dirs.lane, '--tail', fx.dirs.tail, '--min-names-per-day', '5', '--resume', co.round_id],
    { env: env(o3), encoding: 'utf8' });
  assert.equal(d.status, 2); assert.equal(JSON.parse(d.stderr).error, 'MINE_RUNNER_GENERATOR_MISMATCH');
  const e = spawnSync(process.execPath, [CLI, ...base(o3), '--seed', '3'], { env: env(o3), encoding: 'utf8' });
  assert.equal(e.status, 2); assert.equal(JSON.parse(e.stderr).error, 'MINE_RUNNER_OPTION_NOT_FOR_LLM');
  noKeyIn([o1, o2, o3], [a.stdout, a.stderr, b.stdout, b.stderr, c.stdout, c.stderr, s3.stderr()]);
});

test('B8 run.sh（假的 docker）：llm-ping 先建交换目录再探活；generate-llm 依次建目录 → 起网络那一步（-d）→ 生成（--network none）→ 无论成败都停掉网络那一步；退出码照传（75 = 等待）', () => {
  const RUN_SH = path.join(ROOT, 'deploy/research-lane/round-runner/run.sh');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-fake-docker-llm-'));
  // `ps` (the busy check) is answered from FAKE_PS_OUT and logged to a different file, so the call sequence below stays the container commands only; `run -d` can be made to fail with FAKE_UP_EXIT
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\ncase "$1" in ps) echo "$*" >> "$DOCKER_LOG.ps"; printf "%s" "${FAKE_PS_OUT:-}"; exit "${FAKE_PS_EXIT:-0}" ;; esac\necho "$*" >> "$DOCKER_LOG"\ncase "$*" in "run -d"*) exit "${FAKE_UP_EXIT:-0}" ;; *rf1116-generate-llm*) exit "${FAKE_GEN_EXIT:-0}" ;; esac\nexit 0\n', { mode: 0o755 });
  const run = (args, genExit = 0, extra = {}) => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-docker-log-')), 'log');
    const r = spawnSync('bash', [RUN_SH, ...args], { encoding: 'utf8', env: { ...cleanEnv(), PATH: `${bin}:${process.env.PATH}`, RF1116_RUNNER_IMAGE: 'qrp-round-runner:test', DOCKER_LOG: log, FAKE_GEN_EXIT: String(genExit), ...extra } });
    return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [], ps: fs.existsSync(`${log}.ps`) ? fs.readFileSync(`${log}.ps`, 'utf8').split('\n').filter(Boolean) : [] };
  };
  const p = run(['llm-ping']);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.calls.length, 2);
  assert.ok(!p.calls[1].includes('/run/secrets/'), 'ping: no key mount when the key file is absent (the step then reports FILE_ABSENT)');
  assert.match(p.calls[0], /--network none .* llm-init --out \/out$/);
  assert.match(p.calls[1], /--network bridge .*services\/mining-llm-step\/cli\.js ping --exchange \/exchange$/);
  for (const [args, extra] of [[['generate-llm', 'a'.repeat(64)], `--holdout-sha256 ${'a'.repeat(64)}`], [['resume-llm', 'MR-CN_A-2026-12-x'], '--resume MR-CN_A-2026-12-x']]) {
    for (const exit of [0, 75, 2]) {
      const r = run(args, exit);
      assert.equal(r.status, exit, `${args[0]} exit ${exit}: ${r.stderr}`);
      assert.equal(r.calls.length, 4, r.calls.join('\n'));
      assert.match(r.calls[0], /llm-init --out \/out$/);
      assert.match(r.calls[1], /^run -d --rm --name rf1116-llm-step --network bridge .*serve --exchange \/exchange$/);
      assert.match(r.calls[2], /--name rf1116-generate-llm(-resume)? --network none .*generate --generator AI_MINED_LLM /);
      assert.ok(r.calls[2].includes(extra), extra);
      assert.match(r.calls[3], /^stop rf1116-llm-step$/, 'the step is stopped whatever generate returns');
      assert.equal(r.calls.filter((c) => c.startsWith('stop ')).length, 1, 'stopped once (EXIT trap), not twice');
      assert.ok(!r.calls[1].includes('/run/secrets/'), 'no key file on this host: the key mount is left out (Docker would create a directory at a missing path)');
    }
  }
  assert.notEqual(run(['generate-llm']).status, 0, 'holdout sha required');
  // 互斥：另一次 LLM 运行（网络那一步或 generate 容器）还在 → 一个 docker 命令都不跑，更不能撤回它的请求、停它的容器（复审 2026-11-22 新 #2）
  for (const args of [['llm-ping'], ['generate-llm', 'a'.repeat(64)], ['resume-llm', 'MR-CN_A-2026-12-x']]) {
    const busy = run(args, 0, { FAKE_PS_OUT: 'abc123def456\n' });
    assert.equal(busy.status, 73, `${args[0]}: ${busy.stderr}`);
    assert.match(busy.stderr, /another LLM run is active/);
    assert.deepEqual(busy.calls, [], `${args[0]}: no container command, so no withdrawal and no stop of the live run`);
    assert.ok(busy.ps.some((l) => l.includes('rf1116-llm-step') && l.includes('rf1116-generate-llm')), 'the busy check looks at the step and the generate containers');
  }
  // docker ps 自己失败：不知道有没有别的运行在，宁可不启动（不能把「读不到」当成「没有」）
  for (const args of [['llm-ping'], ['generate-llm', 'a'.repeat(64)], ['resume-llm', 'MR-CN_A-2026-12-x']]) {
    const unreadable = run(args, 0, { FAKE_PS_EXIT: '1' });
    assert.equal(unreadable.status, 74, `${args[0]}: ${unreadable.stderr}`);
    assert.match(unreadable.stderr, /cannot list containers/);
    assert.deepEqual(unreadable.calls, [], `${args[0]}: nothing started when the busy check cannot read the container list`);
  }
  // 起步骤容器失败（比如名字被占用）：EXIT 陷阱还没装，不会去停别人的容器
  const failedUp = run(['generate-llm', 'a'.repeat(64)], 0, { FAKE_UP_EXIT: '125' });
  assert.equal(failedUp.status, 125);
  assert.deepEqual(failedUp.calls.map((c) => c.split(' ')[0]), ['run', 'run'], 'llm-init, then the failed step start; no generate, no stop');
});

test('B9 台账：MINING_LLM_CALL_V1 的 seq 必须是下一个、只能记在 LLM 轮、记 token 必须是非负整数；LLM 轮清单的 llm 块缺键或带多余键被拒；累计用量按行算', () => {
  freshData();
  const gp = runner.requestRound({ generator: { mode: 'AI_MINED_GP', gp_seed: 1 }, openedAt: '2026-12-01T02:00:00Z' });
  const row = (seq, o = {}) => ({ seq, key: `x:C${seq}`, outcome: 'OK', final: true, sent: true, http_status: 200, n_requested: 10, formulas_returned: 10, lines_dropped: 0, lines_overflow: 0, usage: null,
    tokens_metered: 100, tokens_basis: 'USAGE', model_requested: 'm', model_reported: 'm', served_version: null, finish_reason: null, system_fingerprint: null, request_sha256: null, response_sha256: null,
    prompt_sha256: null, config_sha256: 'a'.repeat(64), raw_error: null, reason: null, ...o });
  assert.throws(() => rounds.recordLlmCall(gp.round_id, row(1)), code(/MINE_ROUND_LLM_CALL_NOT_LLM_ROUND/));
  freshData();
  const r = runner.requestRound({ generator: { mode: 'AI_MINED_LLM' }, openedAt: '2026-12-01T02:00:00Z' });
  assert.deepEqual(rounds.llmUsage(r.round_id), { calls: 0, tokens_metered: 0, last_outcome: null });
  assert.equal(rounds.llmState(r.round_id), null);
  assert.throws(() => rounds.recordLlmCall(r.round_id, row(2)), code(/MINE_ROUND_LLM_CALL_SEQ/), 'the first row must be seq 1');
  rounds.recordLlmCall(r.round_id, row(1, { tokens_metered: 100 }));
  rounds.recordLlmCall(r.round_id, row(2, { outcome: 'WAITING_KEY_ABSENT', sent: false, tokens_metered: 0, tokens_basis: 'NONE' }));
  assert.throws(() => rounds.recordLlmCall(r.round_id, row(2)), code(/MINE_ROUND_LLM_CALL_SEQ/), 'no repeat');
  assert.throws(() => rounds.recordLlmCall(r.round_id, row(4)), code(/MINE_ROUND_LLM_CALL_SEQ/), 'no skip');
  for (const bad of [{ tokens_metered: -1 }, { tokens_metered: 1.5 }, { tokens_basis: 'GUESS' }]) assert.throws(() => rounds.recordLlmCall(r.round_id, row(3, bad)), code(/MINE_ROUND_LLM_CALL_INVALID|MINE_ROUND_SCHEMA_INVALID/), JSON.stringify(bad));
  assert.deepEqual(rounds.llmUsage(r.round_id), { calls: 1, tokens_metered: 100, last_outcome: 'WAITING_KEY_ABSENT' }, 'calls counts only rows that reached the provider');
  assert.equal(rounds.llmCalls(r.round_id).length, 2);
  assert.ok(rounds.llmCalls(r.round_id).every((x) => /^[0-9a-f]{64}$/.test(x.record_hash)));
  // 清单的 llm 块
  freshData();
  const base = { market: 'CN_A', space: { space_ref: 'S', sha256: 'a'.repeat(64), freeze: { path: 'p', sha256: 'b'.repeat(64) } }, holding_periods: [5], holdout: { from: '2026-10-19', to: '2026-12-31' },
    openedAt: '2026-12-01T02:00:00Z', rulings: [{ path: runner.FROZEN_INPUTS.ruling_r1.coordinator_path, sha256: runner.FROZEN_INPUTS.ruling_r1.sha256 }], selection_rule: JSON.parse(JSON.stringify(require('../services/mining-sandbox/round-runner/selector').RULE)) };
  const llmBlockOk = runner.requestRound({ generator: { mode: 'AI_MINED_LLM' }, openedAt: '2026-12-01T02:00:00Z' }).generator.llm;
  freshData();
  const open = (llmBlock) => rounds.openRound({ ...base, generator: { mode: 'AI_MINED_LLM', model: 'm', model_knowledge_cutoff: '2026-08-13', ...(llmBlock === undefined ? {} : { llm: llmBlock }) } });
  const { config_sha256: _drop, ...missing } = llmBlockOk;
  assert.throws(() => open(missing), code(/MINE_ROUND_GENERATOR_INVALID/));
  assert.throws(() => open({ ...llmBlockOk, extra: 1 }), code(/MINE_ROUND_GENERATOR_INVALID/));
  assert.throws(() => open({ ...llmBlockOk, tokens_per_round: 0 }), code(/MINE_ROUND_GENERATOR_INVALID/));
  assert.throws(() => open({ ...llmBlockOk, config_sha256: 'xyz' }), code(/MINE_ROUND_GENERATOR_INVALID/));
  assert.equal(open(llmBlockOk).generator.llm.config_sha256, llmBlockOk.config_sha256);
});

test('B10 网络那一步在调用途中崩了：不再发，记 WAITING_STEP_CRASHED_MID_CALL，这次调用可能已计费，按上界计量（宁多不少），本轮留在 OPEN', () => {
  const out = freshData();
  const r = openLlm({ cap: 10 });
  const L = llm.loadConfig();
  const register = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/research_mechanism_register.v1.json'), 'utf8'));
  const generator = require('../services/mining-sandbox/generators').generatorFor(rounds.roundHead(r.round_id).generator,
    { space: runner.loadFrozenSpace().dslSpace, holdingPeriod: 5, llm: { config: L.config, mechanisms: llm.mechanismsFor(register, L.config.prompt.mechanisms) } });
  const prep = generator.prepare(rounds.generatorView(r.round_id), { n: 10 });
  // 网络那一步留下的应答：调用途中崩了（.inflight 还在、没有答案）后再起来，答的就是这个
  const key = `${r.round_id}:C001-${prep.request_sha256.slice(0, 8)}`;
  const dir = llm.ensureExchangeDir(path.join(out, 'llm-exchange'));
  fs.writeFileSync(path.join(dir, `${llm.exchangeName(key)}.res.json`), `${JSON.stringify({ schema: 'MINING_LLM_RESPONSE_V1', key, kind: 'GENERATE', round_id: r.round_id,
    request_sha256: prep.request_sha256, answered_at: '2026-12-01T10:00:00+08:00', outcome: 'WAITING_STEP_CRASHED_MID_CALL', sent: true, reason: 'INFLIGHT_MARKER_WITHOUT_RESPONSE',
    http_status: null, content: null, model: null, finish_reason: null, system_fingerprint: null, usage: null, raw_error: null, response_sha256: null })}\n`);
  const g = runGenerate(out, r.round_id);
  assert.deepEqual([g.llm.state, g.llm.halted, g.total, g.status], ['WAITING_STEP_CRASHED_MID_CALL', true, 0, 'OPEN']);
  const row = rounds.llmState(r.round_id);
  assert.deepEqual([row.seq, row.final, row.sent, row.outcome, row.tokens_basis, row.tokens_metered], [1, true, true, 'WAITING_STEP_CRASHED_MID_CALL', 'UPPER_BOUND', prep.tokens_upper_bound]);
  assert.ok(row.tokens_metered > 0);
  assert.deepEqual(rounds.llmUsage(r.round_id), { calls: 1, tokens_metered: prep.tokens_upper_bound, last_outcome: 'WAITING_STEP_CRASHED_MID_CALL' });
  assert.equal(rounds.familyN('CN_A', 5), 0);
});

test('B8b run.sh：run.sh 被杀（整个进程组）时，网络那一步容器照样被停掉（EXIT 陷阱）', async () => {
  const RUN_SH = path.join(ROOT, 'deploy/research-lane/round-runner/run.sh');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-fake-docker-kill-'));
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-docker-log-')), 'log');
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\ncase "$1" in ps) exit 0 ;; esac\necho "$*" >> "$DOCKER_LOG"\ncase "$*" in *rf1116-generate-llm*) sleep 20 ;; esac\nexit 0\n', { mode: 0o755 });
  const child = spawn('bash', [RUN_SH, 'generate-llm', 'a'.repeat(64)], { detached: true, stdio: 'ignore', env: { ...cleanEnv(), PATH: `${bin}:${process.env.PATH}`, RF1116_RUNNER_IMAGE: 'qrp-round-runner:test', DOCKER_LOG: log } });
  const exited = new Promise((res) => child.on('exit', (code, sig) => res({ code, sig })));
  for (let i = 0; i < 200 && !(fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('rf1116-generate-llm')); i += 1) await new Promise((r) => setTimeout(r, 25));
  assert.ok(fs.readFileSync(log, 'utf8').includes('rf1116-generate-llm'), 'generate started');
  process.kill(-child.pid, 'SIGTERM');
  await exited;
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.equal(calls.filter((c) => c === 'stop rf1116-llm-step').length, 1, calls.join('\n'));
});

/** 预先替网络那一步写好一个应答（一次调用的键由请求的 sha 决定），测试进程内的 generate 是同步的，等不到子进程。 */
function prewrite(out, roundId, n, res) {
  const L = llm.loadConfig();
  const register = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/research_mechanism_register.v1.json'), 'utf8'));
  const generator = require('../services/mining-sandbox/generators').generatorFor(rounds.roundHead(roundId).generator,
    { space: runner.loadFrozenSpace().dslSpace, holdingPeriod: 5, llm: { config: L.config, mechanisms: llm.mechanismsFor(register, L.config.prompt.mechanisms) } });
  const prep = generator.prepare(rounds.generatorView(roundId), { n });
  const seq = rounds.llmCalls(roundId).length + 1;
  const key = `${roundId}:C${String(seq).padStart(3, '0')}-${prep.request_sha256.slice(0, 8)}`;
  const dir = llm.ensureExchangeDir(path.join(out, 'llm-exchange'));
  const usage = { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1200, reasoning_tokens: null };
  fs.writeFileSync(path.join(dir, `${llm.exchangeName(key)}.res.json`), `${JSON.stringify({ schema: 'MINING_LLM_RESPONSE_V1', key, kind: 'GENERATE', round_id: roundId, request_sha256: prep.request_sha256,
    answered_at: '2026-12-01T10:00:00+08:00', sent: true, http_status: 200, content: null, model: 'deepseek-v4-pro', finish_reason: 'stop', system_fingerprint: null, usage, raw_error: null, reason: null,
    response_sha256: null, outcome: 'OK', ...res })}\n`);
  return { prep, key, dir };
}
const KNOWN = ['rank((-ret_1d))', 'zscore((-ret_1d))', 'rank((-ts_mean(ret_1d,5)))', 'rank(pb)', 'rank(ts_delta(close_hfq,1))', 'zscore(turnover_f)'];

test('B11 计量不明（应答没有 usage）→ 失败即关：WAITING_METER_UNKNOWN，按上界计量，这批公式不用，本轮等待（plan-coord 2026-11-22）', async () => {
  const out = freshData();
  const r = openLlm({ cap: 20 });
  const s = startStep(out, [{ content: C2, noUsage: true }]);
  let g;
  try { g = gen(out, r.round_id); } finally { await s.stop(); }
  assert.deepEqual([g.llm.state, g.llm.halted, g.total, g.status], ['WAITING_METER_UNKNOWN', true, 0, 'OPEN']);
  const row = rounds.llmState(r.round_id);
  assert.deepEqual([row.outcome, row.final, row.sent, row.tokens_basis, row.formulas_returned, row.usage], ['WAITING_METER_UNKNOWN', true, true, 'UPPER_BOUND', 0, null]);
  assert.ok(row.tokens_metered > 0 && rounds.llmUsage(r.round_id).tokens_metered === row.tokens_metered);
  assert.equal(rounds.familyN('CN_A', 5), 0, 'no formula of an unmetered reply is used');
  // 下一次续跑（Owner / 协调会话看过之后）：正常应答就接着来，seq 接在后面
  const s2 = startStep(out, [{ content: C3 }]);
  let g2;
  try { g2 = gen(out, r.round_id); } finally { await s2.stop(); }
  assert.deepEqual([g2.llm.state === null || g2.llm.state === undefined, g2.total >= 5], [true, true]);
  assert.deepEqual(rounds.llmCalls(r.round_id).slice(0, 2).map((c) => [c.seq, c.outcome]), [[1, 'WAITING_METER_UNKNOWN'], [2, 'OK']]);
});

test('B12 LLM 轮的留出段结果记 AI_MINED_LLM，不能写成 GP（复审 2026-11-22 #1）', () => {
  const out = freshData();
  // A November round (R1): December rounds select R2 whose end is UNKNOWN, and the holdout of a round on R2 is refused (RF1116 second segment, tests/mining_holdout_segment_registry.test.js).
  const r = openLlm({ cap: KNOWN.length, openedAt: '2026-11-24T02:00:00Z' });
  prewrite(out, r.round_id, KNOWN.length, { content: KNOWN.join('\n') });
  const g = gen(out, r.round_id);
  assert.deepEqual([g.status, g.total, g.llm.state], ['CAP_REACHED', KNOWN.length, null]);
  const sel = runner.select({ roundId: r.round_id, sources: sources(), outDir: out });
  assert.ok(sel.selected.length >= 1, 'the planted reversal passes the folds');
  require('./_mining_manifest').reviewAll(r.round_id);
  const res = runner.scoreHoldout({ roundId: r.round_id, sources: sources(), holdoutDir: fx.dirs.holdout, outDir: out, scoredAt: '2027-01-06T10:00:00+08:00', holdoutFloor: COV });
  assert.equal(res.opened, true);
  const score = JSON.parse(fs.readFileSync(path.join(runDirOf(out, r.round_id), 'score.json'), 'utf8'));
  assert.ok(score.results.length >= 1 && score.results.every((x) => x.generator === 'AI_MINED_LLM'), JSON.stringify(score.results.map((x) => x.generator)));
  const hr = require('../services/mining-sandbox/round-runner/holdout-scoring');
  assert.throws(() => hr.roundResults([{ candidate_id: 'x', formula: 'rank(pb)', parsed: {} }], null, { holding_period: 5, market: 'CN_A', familyTrialCount: 1, scoredAt: '2027-01-06T10:00:00+08:00' }),
    code(/MINE_HOLDOUT_SCORE_GENERATOR_MISSING/), 'a result is never silently labelled GP');
});

test('B13 CLI：连续空应答 → STOPPED_EMPTY_REPLIES；有尝试就继续选择（预算 / 能力用尽 = 生成结束），退出码 3；一个尝试都没有就不选择；请求体不合规是硬停', async () => {
  const cfg = llm.loadConfig().config;
  const base = (out) => ['generate', '--generator', 'AI_MINED_LLM', '--out', out, '--lane', fx.dirs.lane, '--tail', fx.dirs.tail, '--min-names-per-day', '5',
    '--holdout-ref', 'synthetic:holdout', '--holdout-sha256', HOLDOUT_SUMS_SHA, '--llm-poll-ms', '10', '--llm-wait-seconds', '60', '--opened-at', '2026-12-01T02:00:00Z'];
  const env = (out) => ({ ...cleanEnv(), QRP_DATA_DIR: path.join(out, 'qrp-data'), QRP_PRODUCT_MILESTONE_AUTHORITY: AUTH });
  const cliAsync = (args, e) => new Promise((res) => {
    const c = spawn(process.execPath, [CLI, ...args], { env: e }); let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    c.on('exit', (status) => res({ status, stdout, stderr }));
  });
  // 有尝试，然后空应答
  const o1 = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-cli-'));
  const s1 = startStep(o1, [{ content: ['OK'] }, { content: C2 }, { content: [] }]);
  const a = await cliAsync(base(o1), env(o1)); await s1.stop();
  const ao = JSON.parse(a.stdout);
  assert.deepEqual([a.status, ao.status, ao.llm_state, ao.total], [3, 'STOPPED', 'STOPPED_EMPTY_REPLIES', 10], a.stderr + a.stdout);
  assert.ok(Number.isInteger(ao.selected), 'selection ran on the attempts so far');
  process.env.QRP_DATA_DIR = path.join(o1, 'qrp-data');
  assert.ok(rounds.selectionOf(ao.round_id), 'the round can go on to review and scoring');
  const rows = rounds.llmCalls(ao.round_id);
  assert.deepEqual(rows.map((c) => [c.seq, c.outcome, c.formulas_returned]), [[1, 'OK', 10], [2, 'OK', 0], [3, 'OK', 0], [4, 'OK', 0], [5, 'STOPPED_EMPTY_REPLIES', 0]].slice(0, cfg.limits.empty_replies_stop + 2).map((x, k) => (k === cfg.limits.empty_replies_stop + 1 ? [x[0], 'STOPPED_EMPTY_REPLIES', 0] : x)));
  assert.equal(s1.calls().length, 1 + 1 + cfg.limits.empty_replies_stop, 'the ping, one real reply, then the allowed empty replies; nothing after the stop');
  // 一个尝试都没有
  const o2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-cli-'));
  const s2 = startStep(o2, [{ content: ['OK'] }, { content: [] }]);
  const b = await cliAsync(base(o2), env(o2)); await s2.stop();
  const bo = JSON.parse(b.stdout);
  assert.deepEqual([b.status, bo.status, bo.llm_state, bo.total, bo.selected], [3, 'STOPPED', 'STOPPED_EMPTY_REPLIES', 0, undefined]);
  process.env.QRP_DATA_DIR = path.join(o2, 'qrp-data');
  assert.equal(rounds.selectionOf(bo.round_id), null, 'no attempts: nothing to select, the coordinator decides (fail-evaluation)');
  // 请求体不合规 / 接口拒绝（400）：硬停，不选择
  const o3 = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-cli-'));
  const s3 = startStep(o3, [{ content: ['OK'] }, { content: C2 }, { status: 400, json: { error: { message: 'Invalid max_tokens' } } }]);
  const c = await cliAsync(base(o3), env(o3)); await s3.stop();
  const co = JSON.parse(c.stdout);
  assert.deepEqual([c.status, co.status, co.llm_state, co.total, co.selected], [3, 'STOPPED', 'STOPPED_REQUEST_INVALID', 10, undefined]);
  process.env.QRP_DATA_DIR = path.join(o3, 'qrp-data');
  assert.equal(rounds.selectionOf(co.round_id), null, 'a refused request is a hard stop: a person looks first');
  // 等待态走 75，不选择
  const o4 = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-cli-'));
  const s4 = startStep(o4, [{ content: ['OK'] }, { content: C2 }, { status: 402, json: { error: { message: 'Insufficient Balance' } } }]);
  const d = await cliAsync(base(o4), env(o4)); await s4.stop();
  const dO = JSON.parse(d.stdout);
  assert.deepEqual([d.status, dO.status, dO.llm_state, dO.total, dO.selected], [75, 'WAITING', 'WAITING_QUOTA', 10, undefined]);
  // 已经选择过的轮：续跑在探活之前就拒（不花探活的钱，也不写续跑记录）
  const exBefore = fs.readdirSync(path.join(o1, 'llm-exchange')).length;
  const resumeSelected = await cliAsync(['generate', '--generator', 'AI_MINED_LLM', '--out', o1, '--lane', fx.dirs.lane, '--tail', fx.dirs.tail, '--min-names-per-day', '5', '--resume', ao.round_id,
    '--llm-poll-ms', '10', '--llm-wait-seconds', '5'], env(o1));
  assert.equal(resumeSelected.status, 2, resumeSelected.stdout);
  assert.equal(JSON.parse(resumeSelected.stderr).error, 'MINE_RUNNER_GENERATION_CLOSED');
  assert.equal(fs.readdirSync(path.join(o1, 'llm-exchange')).length, exBefore, 'no probe request was written');
  // 连续空应答停下的轮，续跑还是停（不再多给 3 次空应答）；探活照做一次
  const s5 = startStep(o2, [{ content: ['OK'] }, { content: C2 }]);
  const again = await cliAsync(['generate', '--generator', 'AI_MINED_LLM', '--out', o2, '--lane', fx.dirs.lane, '--tail', fx.dirs.tail, '--min-names-per-day', '5', '--resume', bo.round_id,
    '--llm-poll-ms', '10', '--llm-wait-seconds', '30'], env(o2)); await s5.stop();
  const againO = JSON.parse(again.stdout);
  assert.deepEqual([again.status, againO.status, againO.llm_state, againO.total], [3, 'STOPPED', 'STOPPED_EMPTY_REPLIES', 0], again.stderr);
  assert.equal(s5.calls().length, 1, 'only the probe reached the provider: the stopped round sends no further generation request');
  noKeyIn([o1, o2, o3, o4], [a.stdout, b.stdout, c.stdout, d.stdout]);
});

test('B14 没人答的旧请求被撤回（llm-init 在网络那一步起来之前撤全部；generate 写新请求之前撤本轮的旧请求，别的轮不动）；超时 / 连接重置按上界计量', async () => {
  // 阶段 1：llm-init（这时没有网络那一步）：留在目录里的请求全部撤回，同键的也撤回；之后新起的那一步一个都不答，生成换一个键重发
  const out = freshData();
  const r = openLlm({ cap: 20 });
  const dir = llm.ensureExchangeDir(path.join(out, 'llm-exchange'));
  const staleBody = { ...llm.pingRequest(llm.loadConfig().config), messages: [{ role: 'system', content: 'stale' }, { role: 'user', content: 'stale prompt from before the view changed' }] };
  const staleKey = `${r.round_id}:C001-deadbeef`;
  llm.writeRequest(dir, { kind: 'GENERATE', key: staleKey, round_id: r.round_id, body: staleBody });
  const otherKey = 'MR-OTHER-2026-12-x:C001-cafe0000';
  llm.writeRequest(dir, { kind: 'GENERATE', key: otherKey, round_id: 'MR-OTHER-2026-12-x', body: staleBody });
  llm.writeRequest(dir, { kind: 'PING', key: 'PING-old', round_id: null, body: llm.pingRequest(llm.loadConfig().config) });
  const L = llm.loadConfig();
  const register = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/research_mechanism_register.v1.json'), 'utf8'));
  const g0 = require('../services/mining-sandbox/generators').generatorFor(rounds.roundHead(r.round_id).generator,
    { space: runner.loadFrozenSpace().dslSpace, holdingPeriod: 5, llm: { config: L.config, mechanisms: llm.mechanismsFor(register, L.config.prompt.mechanisms) } });
  const prep0 = g0.prepare(rounds.generatorView(r.round_id), { n: 10 });
  const sameKey = `${r.round_id}:C001-${prep0.request_sha256.slice(0, 8)}`;
  llm.writeRequest(dir, { kind: 'GENERATE', key: sameKey, round_id: r.round_id, body: prep0.body });
  assert.deepEqual(llm.withdrawUnanswered(dir).sort(), [otherKey, 'PING-old', sameKey, staleKey].sort());
  for (const k of [staleKey, otherKey, 'PING-old', sameKey]) assert.equal(llm.readResponse(dir, k).outcome, 'WITHDRAWN_BY_RUNNER', k);
  assert.deepEqual(llm.withdrawUnanswered(dir), [], 'a second pass finds nothing');
  const s = startStep(out, [{ content: C2 }]);
  let g;
  try { g = gen(out, r.round_id); } finally { await s.stop(); }
  assert.deepEqual([g.llm.state, g.total], [null, 20]);
  assert.equal(s.calls().length, 2, 'the step answered only the two new requests; none of the four withdrawn ones reached the provider');
  assert.deepEqual(rounds.llmCalls(r.round_id).map((c) => c.key), [`${sameKey}-w1`, `${r.round_id}:C002-${rounds.llmCalls(r.round_id)[1].request_sha256.slice(0, 8)}`], 'the withdrawn key is not reused as an answer');
  // 阶段 2：generate 写新请求之前，本轮的旧请求（键不同）被撤回；别的轮的请求、探活请求不动（这里没有网络那一步，应答是预先写好的）
  const outP2 = freshData();
  const rP2 = openLlm({ cap: 10 });
  const dirP2 = llm.ensureExchangeDir(path.join(outP2, 'llm-exchange'));
  const staleP2 = `${rP2.round_id}:C001-deadbeef`;
  llm.writeRequest(dirP2, { kind: 'GENERATE', key: staleP2, round_id: rP2.round_id, body: staleBody });
  llm.writeRequest(dirP2, { kind: 'GENERATE', key: otherKey, round_id: 'MR-OTHER-2026-12-x', body: staleBody });
  llm.writeRequest(dirP2, { kind: 'PING', key: 'PING-old', round_id: null, body: llm.pingRequest(llm.loadConfig().config) });
  prewrite(outP2, rP2.round_id, 10, { content: C2.join('\n') });
  const gP2 = gen(outP2, rP2.round_id);
  assert.deepEqual([gP2.llm.state, gP2.total], [null, 10]);
  assert.equal(llm.readResponse(dirP2, staleP2).outcome, 'WITHDRAWN_BY_RUNNER');
  assert.equal(llm.readResponse(dirP2, otherKey), null, "another round's request is not touched");
  assert.equal(llm.readResponse(dirP2, 'PING-old'), null, 'a probe request is not touched');
  // 超时：请求发出去了，是否计费不知道 → 按上界计量；402 / 429 / 401 是接口明确拒绝，不计
  const out2 = freshData();
  const r2 = openLlm({ cap: 20 });
  const s2 = startStep(out2, [{ throw: 'ETIMEDOUT' }]);
  try { gen(out2, r2.round_id); } finally { await s2.stop(); }
  const row = rounds.llmState(r2.round_id);
  assert.deepEqual([row.outcome, row.sent, row.tokens_basis], ['WAITING_PROVIDER_UNAVAILABLE', true, 'UPPER_BOUND']);
  assert.ok(row.tokens_metered > 0);
  const out3 = freshData();
  const r3 = openLlm({ cap: 20 });
  const s3 = startStep(out3, [{ status: 429, json: { error: { message: 'Rate Limit Reached' } } }]);
  try { gen(out3, r3.round_id); } finally { await s3.stop(); }
  const row3 = rounds.llmState(r3.round_id);
  assert.deepEqual([row3.outcome, row3.tokens_basis, row3.tokens_metered], ['WAITING_RATE_LIMITED', 'NONE', 0]);
});

test('B15 CLI llm-init：建交换目录（粘滞位）并撤回上一次运行留下的、没人答的请求；已有应答的不动', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-llm-init-'));
  const ex = path.join(out, 'llm-exchange');
  llm.ensureExchangeDir(ex);
  const cfg = llm.loadConfig().config;
  llm.writeRequest(ex, { kind: 'GENERATE', key: 'MR-X:C001-aaaa0000', round_id: 'MR-X', body: llm.pingRequest(cfg) });
  llm.writeRequest(ex, { kind: 'GENERATE', key: 'MR-X:C002-bbbb0000', round_id: 'MR-X', body: llm.pingRequest(cfg) });
  fs.writeFileSync(path.join(ex, `${llm.exchangeName('MR-X:C002-bbbb0000')}.res.json`), `${JSON.stringify({ schema: 'MINING_LLM_RESPONSE_V1', key: 'MR-X:C002-bbbb0000', outcome: 'OK' })}\n`);
  const r = spawnSync(process.execPath, [CLI, 'llm-init', '--out', out], { env: { ...cleanEnv(), QRP_DATA_DIR: path.join(out, 'qrp-data'), QRP_PRODUCT_MILESTONE_AUTHORITY: AUTH }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.deepEqual([o.command, o.withdrawn], ['llm-init', ['MR-X:C001-aaaa0000']]);
  assert.equal(llm.readResponse(ex, 'MR-X:C001-aaaa0000').outcome, 'WITHDRAWN_BY_RUNNER');
  assert.equal(llm.readResponse(ex, 'MR-X:C002-bbbb0000').outcome, 'OK', 'an answered request is left alone');
  assert.ok(fs.statSync(ex).mode & 0o1000, 'sticky');
});

test('B16 调用途中崩了的请求（.inflight 在，或网络那一步答了 CRASHED）：不被撤回，generate 先按上界记一行再继续；之后的续跑照常', () => {
  const out = freshData();
  const r = openLlm({ cap: 20 });
  const dir = llm.ensureExchangeDir(path.join(out, 'llm-exchange'));
  const L = llm.loadConfig();
  const register = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/research_mechanism_register.v1.json'), 'utf8'));
  const generator = require('../services/mining-sandbox/generators').generatorFor(rounds.roundHead(r.round_id).generator,
    { space: runner.loadFrozenSpace().dslSpace, holdingPeriod: 5, llm: { config: L.config, mechanisms: llm.mechanismsFor(register, L.config.prompt.mechanisms) } });
  const prep = generator.prepare(rounds.generatorView(r.round_id), { n: 10 });
  const k1 = `${r.round_id}:C001-${prep.request_sha256.slice(0, 8)}`;
  llm.writeRequest(dir, { kind: 'GENERATE', key: k1, round_id: r.round_id, body: prep.body });
  fs.writeFileSync(path.join(dir, `${llm.exchangeName(k1)}.inflight`), '{}\n'); // 步骤容器被停时正在调用
  // llm-init 撤回没人答的请求，但不动调用途中的
  assert.deepEqual(llm.withdrawUnanswered(dir), [], 'an in-flight request is not withdrawn: the call may have been billed');
  assert.equal(llm.readResponse(dir, k1), null);
  // generate：先把它记成一行（按上界），本轮等待；不发新请求
  const g = gen(out, r.round_id);
  assert.deepEqual([g.llm.state, g.llm.halted, g.total], ['WAITING_STEP_CRASHED_MID_CALL', true, 0]);
  const rows = rounds.llmCalls(r.round_id);
  assert.deepEqual(rows.map((c) => [c.seq, c.key, c.outcome, c.sent, c.final, c.tokens_basis, c.tokens_metered]), [[1, k1, 'WAITING_STEP_CRASHED_MID_CALL', true, true, 'UPPER_BOUND', prep.tokens_upper_bound]]);
  assert.equal(llm.readResponse(dir, k1).outcome, 'WAITING_STEP_CRASHED_MID_CALL', 'closed, so a step that starts later does not answer it again');
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.req.json')).length, 1, 'no new request was written while the round waits');
  // 同一个请求被网络那一步答成 CRASHED（它先起来、见到 .inflight）：generate 也要记（它没人等）
  const out2 = freshData();
  const r2 = openLlm({ cap: 10 });
  const dir2 = llm.ensureExchangeDir(path.join(out2, 'llm-exchange'));
  const k2 = `${r2.round_id}:C001-${prep.request_sha256.slice(0, 8)}x`;
  llm.writeRequest(dir2, { kind: 'GENERATE', key: k2, round_id: r2.round_id, body: prep.body });
  fs.writeFileSync(path.join(dir2, `${llm.exchangeName(k2)}.res.json`), `${JSON.stringify({ schema: 'MINING_LLM_RESPONSE_V1', key: k2, kind: 'GENERATE', round_id: r2.round_id, request_sha256: llm.readJson(path.join(dir2, `${llm.exchangeName(k2)}.req.json`)).request_sha256,
    outcome: 'WAITING_STEP_CRASHED_MID_CALL', sent: true, reason: 'INFLIGHT_MARKER_WITHOUT_RESPONSE' })}\n`);
  const g2 = gen(out2, r2.round_id);
  assert.deepEqual([g2.llm.state, rounds.llmCalls(r2.round_id).map((c) => [c.key, c.outcome, c.tokens_basis])], ['WAITING_STEP_CRASHED_MID_CALL', [[k2, 'WAITING_STEP_CRASHED_MID_CALL', 'UPPER_BOUND']]]);
  // 记过之后的续跑：正常发新请求，seq 接在后面
  prewrite(out2, r2.round_id, 10, { content: C2.join('\n') });
  const g3 = gen(out2, r2.round_id);
  assert.deepEqual([g3.llm.state, g3.total], [null, 10]);
  assert.deepEqual(rounds.llmCalls(r2.round_id).map((c) => [c.seq, c.outcome]), [[1, 'WAITING_STEP_CRASHED_MID_CALL'], [2, 'OK']]);
});
