'use strict';
/**
 * JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1 FREEZE_1 (0fbcbc0f), the desk flow end to end with a scripted gateway (no network, no model):
 *   JD-3 (level is the program's, a model's self-declared level is ignored), JD-6 (REFUSED calls no model),
 *   JD-7 (B-level files one MECHANISM_REQUEST_V1 row, facts only), JD-9 (the archive is readable by factPackSha),
 *   JD-10 (missing data is listed, never invented), default OFF, retry then pro, dedup window.
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const H = require('./_judgment_desk_helpers');
const { buildFactPack } = require('../services/judgment-desk/factpack');
const { createDesk } = require('../services/judgment-desk/desk');
const { readArchive } = require('../services/judgment-desk/archive');
const { scanText } = require('../services/judgment-desk/terms');
const { validateConfig, loadConfig } = require('../services/judgment-desk/config');

const ASKED = '2026-12-02T09:00:00+08:00';
const S0 = () => H.stateDoc({ state: 'S0', previousState: 'S0', nextAction: { kind: 'NONE', earliestSession: null, triggerLevels: [] } });
const tree = (d) => { const out = []; const walk = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); if (e.isDirectory()) walk(q); else out.push(`${q}:${fs.statSync(q).size}`); } }; walk(d); return out.sort(); };

function world({ state = H.stateDoc(), seed = true, cfg, script = [] } = {}) {
  const dirs = H.makeRoot();
  if (state) H.writeState(dirs, state);
  if (seed) H.seedBClassE(dirs);
  const config = cfg || H.baseConfig();
  const gateway = H.fakeGateway(script);
  const desk = createDesk({ config, paths: dirs, gateway, env: {} });
  const packOf = (question = '要不要买？', askedAt = ASKED) => buildFactPack({ askedAt, question, config, paths: dirs });
  return { dirs, config, gateway, desk, packOf };
}

test('default OFF: the shipped config is OFF; with OFF nothing is read, called or written', async () => {
  const shipped = loadConfig();
  assert.equal(shipped.enabled, false);
  const w = world({ cfg: { ...H.baseConfig(), enabled: false }, script: [] });
  const before = tree(w.dirs.root);
  const r = await w.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'OFF');
  assert.equal(w.gateway.calls.length, 0);
  assert.deepEqual(tree(w.dirs.root), before);
});

test('config validation: required keys, no defaults in code; enabling requires the admission sha', () => {
  const ok = H.baseConfig();
  assert.doesNotThrow(() => validateConfig(ok));
  for (const k of ['playbookContractSha256', 'playbookStateMaxAgeDays', 'dedup', 'modelAttempts', 'sources', 'gateway', 'registerFile', 'actionsFile']) {
    const { [k]: _x, ...rest } = ok;
    assert.throws(() => validateConfig(rest), /JD_CONFIG/, k);
  }
  assert.throws(() => validateConfig({ ...ok, gateway: { ...ok.gateway, flash: { ...ok.gateway.flash, admission_sha256: null } } }), /JD_CONFIG/);
  assert.throws(() => validateConfig({ ...ok, extra: 1 }), /JD_CONFIG/);
});

test('JD-3 A-level answer: the level and playbook come from the program; the model self-declared level is ignored; label PLAYBOOK', async () => {
  const w0 = world();
  const pack = w0.packOf().pack;
  const w3 = world({ script: [JSON.stringify({ ...JSON.parse(H.modelA(pack)), level: 'B', label: '未经验证' })] });
  const r = await w3.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  assert.equal(r.response.level, 'A');
  assert.equal(r.response.label, 'PLAYBOOK');
  assert.equal(r.response.playbook.id, H.PB);
  assert.equal(r.response.playbook.state, 'S1');
  assert.equal(r.response.playbook.contractSha, H.CONTRACT_SHA);
  assert.equal(r.response.schema, 'JUDGMENT_DESK_RESPONSE_V1');
  assert.equal(r.response.market, 'CN');
  assert.equal(r.response.factPackSha, w3.packOf().packSha);
  assert.equal(r.response.mechanismRequest.filed, false); // A-level is the manual, not a proposal
  assert.equal(w3.gateway.calls.length, 1);
});

test('JD-3 B-level answer: 未经验证, a model that declares itself A stays B', async () => {
  const w = world({ state: S0() });
  const pack = w.packOf().pack;
  const w2 = world({ state: S0(), script: [JSON.stringify({ ...JSON.parse(H.modelB(pack)), level: 'A' })] });
  const r = await w2.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  assert.equal(r.response.level, 'B');
  assert.equal(r.response.label, '未经验证');
  assert.equal(r.response.playbook.id, null);
  assert.equal(r.response.mechanismRequest.filed, true);
});

test('JD-6 REFUSED never calls the model: no system input, and insufficient input; fixed text and a missing list', async () => {
  const none = world({ state: null, seed: false, script: [] });
  const r = await none.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'REFUSED');
  assert.equal(none.gateway.calls.length, 0);
  assert.equal(r.response.level, 'REFUSED');
  assert.equal(r.response.label, null);
  assert.equal(r.response.response.action, '没有系统输入，不给交易应对。');
  assert.ok(r.response.response.missing.length >= 1);
  assert.deepEqual(r.response.response.basis, []);
  assert.equal(r.response.mechanismRequest.filed, false);
  const w = world({ state: null, seed: false, script: [] });
  H.writeExport(w.dirs, 'market_regime_cn.json', 'B', [{ name: 'market_regime_cn', value: 'REGIME_SYNTH_1' }]);
  const r2 = await w.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r2.status, 'REFUSED');
  assert.equal(r2.response.response.action, '系统输入不足，不给交易应对。');
  assert.equal(w.gateway.calls.length, 0);
});

test('flash twice invalid, then one pro call; all three invalid is the fixed validation failure and nothing leaks', async () => {
  const w0 = world({ state: S0() });
  const pack = w0.packOf().pack;
  const bad = H.modelB(pack, { action: '目标价 3000。' });
  const good = H.modelB(pack);
  const w = world({ state: S0(), script: [bad, 'not json', good] });
  const r = await w.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  assert.deepEqual(w.gateway.calls.map((c) => c.tier), ['flash', 'flash', 'pro']);
  const f = world({ state: S0(), script: [bad, bad, bad] });
  const r2 = await f.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r2.status, 'VALIDATION_FAILED');
  assert.equal(r2.message, '回答未通过校验');
  assert.equal(r2.response, undefined);
  assert.deepEqual(f.gateway.calls.map((c) => c.tier), ['flash', 'flash', 'pro']);
  // a gateway failure is not a validation failure and is not retried by the desk (retry is the queue's business)
  const g = world({ state: S0(), script: [{ ok: false, error: { rq_code: 'RQ_GATEWAY_UNREACHABLE' } }] });
  const r3 = await g.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r3.status, 'GATEWAY_FAILED');
  assert.equal(g.gateway.calls.length, 1);
});

test('the model sees the fact pack and the question and nothing else (the prompt is built from the pack alone)', async () => {
  const w0 = world();
  const pack = w0.packOf().pack;
  const w = world({ script: [H.modelA(pack)] });
  await w.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  const call = w.gateway.calls[0];
  assert.ok(call.user.includes(JSON.stringify(pack.facts.find((f) => f.name === 'playbook_state').value)));
  assert.ok(call.system.length > 100);
  assert.equal(call.system.includes(w.dirs.root), false);
  assert.equal(call.user.includes(w.dirs.root), false);
});

test('JD-9 the archive is readable by factPackSha: question, pack, raw outputs, validation, final answer', async () => {
  const w0 = world({ state: S0() });
  const pack = w0.packOf().pack;
  const bad = H.modelB(pack, { action: '预期收益很高。' });
  const w = world({ state: S0(), script: [bad, H.modelB(pack)] });
  const r = await w.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  const recs = readArchive({ archiveDir: w.dirs.archiveDir, factPackSha: r.response.factPackSha });
  assert.equal(recs.length, 1);
  const a = recs[0];
  assert.equal(a.schema, 'JUDGMENT_DESK_ARCHIVE_V1');
  assert.equal(a.question, '要不要买？');
  assert.equal(a.factPackSha, r.response.factPackSha);
  assert.deepEqual(a.factPack, w.packOf().pack);
  assert.equal(a.attempts.length, 2);
  assert.equal(a.attempts[0].rawOutput, bad);
  assert.equal(a.attempts[0].validation.ok, false);
  assert.ok(a.attempts[0].validation.codes.some((c) => c.startsWith('FORBIDDEN_')));
  assert.equal(a.attempts[1].validation.ok, true);
  assert.deepEqual(a.finalResponse, r.response);
  assert.equal(a.finalStatus, 'ANSWERED');
  // archive files are never overwritten: the same question at the same instant adds a second file
  assert.equal(readArchive({ archiveDir: w.dirs.archiveDir, factPackSha: 'e'.repeat(64) }).length, 0);
  assert.throws(() => readArchive({ archiveDir: w.dirs.archiveDir, factPackSha: '../../etc' }), /JD_ARCHIVE_BAD_SHA/);
  const files = fs.readdirSync(path.join(w.dirs.archiveDir, r.response.factPackSha));
  assert.equal(files.length, 1);
  assert.equal((fs.statSync(path.join(w.dirs.archiveDir, r.response.factPackSha, files[0])).mode & 0o222), 0); // 0444
});

test('JD-9 a REFUSED and a failed validation are archived too (the weekly review reads every ask)', async () => {
  const none = world({ state: null, seed: false });
  const r = await none.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  const recs = readArchive({ archiveDir: none.dirs.archiveDir, factPackSha: r.response.factPackSha });
  assert.equal(recs.length, 1);
  assert.equal(recs[0].finalStatus, 'REFUSED');
  assert.equal(recs[0].attempts.length, 0);
});

test('JD-10 missing data is listed in the answer and no citation reaches it', async () => {
  const state = H.stateDoc({ conditions: H.stateDoc().conditions.map((c) => (c.id === 'V3' ? { ...c, value: null, met: null } : c)), missing: ['V3'] });
  const w0 = world({ state });
  const pack = w0.packOf().pack;
  const w = world({ state, script: [H.modelA(pack)] });
  const r = await w.desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  assert.ok(r.response.response.missing.includes('A:playbook_condition_v3'));
  assert.ok(r.response.response.missing.some((m) => m.startsWith('C:')));
  const missingIds = pack.facts.filter((f) => f.status === 'MISSING').map((f) => f.factId);
  for (const b of r.response.response.basis) assert.equal(missingIds.includes(b.factId), false);
});

// ---- JD-7 ----------------------------------------------------------------------------------------------------------
const requests = (dirs) => { const f = path.join(dirs.archiveDir, 'mechanism_requests.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };

test('JD-7 a B-level answer files one MECHANISM_REQUEST_V1 row: facts only, through the PREDICTIVE_TERMS scan, no action text', async () => {
  const w0 = world({ state: S0() });
  const q = '要不要买入？';
  const pack = w0.packOf(q).pack;
  const out = H.modelB(pack, { action: '系统读数偏向先观察，不新增敞口。', registeredMechanismIds: [H.MECH_IDS[1], H.MECH_IDS[0]] });
  const w = world({ state: S0(), script: [out] });
  const r = await w.desk.ask({ question: q, market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  const rows = requests(w.dirs).filter((x) => x.kind === 'REQUEST');
  assert.equal(rows.length, 1);
  const row = rows[0].row;
  assert.deepEqual(Object.keys(row).sort(), ['decisionPoint', 'evidenceRefs', 'findingId', 'ledgerId', 'readingsAvailable', 'registeredMechanismIds', 'requestSchema', 'week']);
  assert.equal(row.requestSchema, 'MECHANISM_REQUEST_V1');
  assert.equal(row.week, '2026-W49');
  assert.equal(row.ledgerId, null);
  assert.equal(row.findingId, `JD-${ASKED}-${r.response.factPackSha.slice(0, 8)}`);
  assert.equal(row.decisionPoint, 'ADMIT');
  assert.deepEqual(row.registeredMechanismIds, [H.MECH_IDS[0], H.MECH_IDS[1]].sort((a, b) => H.MECH_IDS.indexOf(a) - H.MECH_IDS.indexOf(b)));
  assert.deepEqual(row.readingsAvailable, ['book_plan_ref', 'market_regime_cn', 'playbook_condition_d1', 'playbook_condition_d2', 'playbook_condition_v1', 'playbook_condition_v2', 'playbook_condition_v3', 'playbook_episode', 'playbook_next_action', 'playbook_pause_check', 'playbook_state', 'timing_tier_cn'].sort());
  // evidence refs = the sources of the facts the answer cited, as {file, path, sha256}
  assert.ok(row.evidenceRefs.length >= 2);
  for (const e of row.evidenceRefs) { assert.deepEqual(Object.keys(e).sort(), ['file', 'path', 'sha256']); assert.match(e.sha256, /^[0-9a-f]{64}$/); }
  // no action text, no recommendation in the row; it passes the wording scan
  const text = JSON.stringify(row);
  assert.equal(text.includes('不新增敞口'), false);
  assert.deepEqual(scanText(text), []);
  assert.equal(r.response.mechanismRequest.filed, true);
  assert.equal(r.response.mechanismRequest.requestId, row.findingId);
});

test('JD-7 decisionPoint is mapped by the program from the question; an unmappable question is UNKNOWN', async () => {
  const cases = [['买入多少合适', 'SIZE'], ['要不要卖出', 'EXIT'], ['选哪只好', 'SELECT'], ['能不能买', 'ADMIT'], ['今天天气', 'UNKNOWN']];
  const { decisionPointOf } = require('../services/judgment-desk/mechanism-request');
  for (const [q, dp] of cases) assert.equal(decisionPointOf(q), dp, q);
});

test('JD-7 dedup: same register ids + decision point inside 28 days appends a reference only; after 28 days a new row; F3 defines no window so 28 days is recorded as a judgment', async () => {
  const q = '要不要买入？';
  const w = world({ state: S0(), cfg: H.baseConfig({ playbookStateMaxAgeDays: 60 }) }); // later asks below: this test is about dedup, not freshness (class E now has the age limit too)
  const pack1 =w.packOf(q, ASKED).pack;
  const gw = H.fakeGateway([H.modelB(pack1), H.modelB(w.packOf(q, '2026-12-10T09:00:00+08:00').pack), H.modelB(w.packOf(q, '2026-12-31T09:00:00+08:00').pack)]);
  const desk = createDesk({ config: w.config, paths: w.dirs, gateway: gw, env: {} });
  const a = await desk.ask({ question: q, market: 'CN', askedAt: ASKED });
  const b = await desk.ask({ question: q, market: 'CN', askedAt: '2026-12-10T09:00:00+08:00' });
  const c = await desk.ask({ question: q, market: 'CN', askedAt: '2026-12-31T09:00:00+08:00' });
  const lines = requests(w.dirs);
  assert.equal(lines.filter((x) => x.kind === 'REQUEST').length, 2);
  const ref = lines.filter((x) => x.kind === 'REF');
  assert.equal(ref.length, 1);
  assert.equal(ref[0].refersTo, a.response.mechanismRequest.requestId);
  assert.equal(b.response.mechanismRequest.requestId, a.response.mechanismRequest.requestId); // folded into the first
  assert.equal(c.response.mechanismRequest.requestId, `JD-2026-12-31T09:00:00+08:00-${c.response.factPackSha.slice(0, 8)}`);
  assert.equal(ref[0].evidenceRefs.length >= 1, true);
  assert.equal(w.config.dedup.windowDays, 28);
  assert.equal(w.config.dedup.basis, 'JUDGMENT_F3_DEFINES_NO_KEY_WINDOW');
});

test('JD-7 a different decision point or different ids is a new row, not a duplicate', async () => {
  const w = world({ state: S0() });
  const q1 = '要不要买入？'; const q2 = '要不要卖出？';
  const gw = H.fakeGateway([H.modelB(w.packOf(q1).pack), H.modelB(w.packOf(q2, '2026-12-02T09:00:01+08:00').pack, { registeredMechanismIds: [H.MECH_IDS[1]] })]);
  const desk = createDesk({ config: w.config, paths: w.dirs, gateway: gw, env: {} });
  await desk.ask({ question: q1, market: 'CN', askedAt: ASKED });
  await desk.ask({ question: q2, market: 'CN', askedAt: '2026-12-02T09:00:01+08:00' });
  assert.equal(requests(w.dirs).filter((x) => x.kind === 'REQUEST').length, 2);
});

test('JD-7 a row that fails the wording scan is not filed (fail closed), and the answer says so', async () => {
  const w0 = world({ state: S0() });
  // a fact name containing a banned word would reach readingsAvailable; the program refuses to file it
  H.writeExport(w0.dirs, 'market_regime_cn.json', 'B', [{ name: 'expected_state', value: 'X' }]);
  const pack2 = w0.packOf().pack;
  const gw = H.fakeGateway([JSON.stringify({ action: '先观察。', basis: [{ factId: pack2.facts.find((f) => f.name === 'expected_state').factId, text: '见事实。' }, { factId: pack2.facts.find((f) => f.name === 'playbook_state').factId, text: '见事实。' }], invalidation: ['读数变化即失效。'], againstEvidence: [], registeredMechanismIds: [] })]);
  const desk = createDesk({ config: w0.config, paths: w0.dirs, gateway: gw, env: {} });
  const r = await desk.ask({ question: '要不要买？', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  assert.equal(r.response.mechanismRequest.filed, false);
  assert.equal(requests(w0.dirs).length, 0);
});

// ---- plan-coord condition on #210: B-level rows go through the F3 path; only UNKNOWN goes to the desk archive, counted for the weekly review ----
const unknownRows = (dirs) => { const f = path.join(dirs.archiveDir, 'mechanism_requests_unknown.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };

test('route 1: a row with a known decisionPoint is a MECHANISM_REQUEST_V1 row in the F3 intake file and nowhere else', async () => {
  const w = world({ state: S0() });
  const q = '要不要买入？';
  const gw = H.fakeGateway([H.modelB(w.packOf(q).pack)]);
  const desk = createDesk({ config: w.config, paths: w.dirs, gateway: gw, env: {} });
  const r = await desk.ask({ question: q, market: 'CN', askedAt: ASKED });
  const f3 = requests(w.dirs).filter((x) => x.kind === 'REQUEST');
  assert.equal(f3.length, 1);
  assert.equal(f3[0].row.requestSchema, 'MECHANISM_REQUEST_V1');
  assert.equal(f3[0].row.decisionPoint, 'ADMIT');
  assert.equal(unknownRows(w.dirs).length, 0);
  assert.equal(r.response.mechanismRequest.requestId, f3[0].row.findingId);
  const { unknownCount } = require('../services/judgment-desk/mechanism-request');
  assert.deepEqual(unknownCount({ archiveDir: w.dirs.archiveDir, week: '2026-W49' }), { week: '2026-W49', count: 0 });
});

test('route 2: a row with decisionPoint UNKNOWN goes only to the desk archive, never to the F3 intake file, and is counted per week', async () => {
  const w = world({ state: S0(), cfg: H.baseConfig({ playbookStateMaxAgeDays: 60 }) }); // later asks below: this test is about routing, not freshness (class E now has the age limit too)
  const q = '今天天气如何？';
  const gw = H.fakeGateway([H.modelB(w.packOf(q).pack), H.modelB(w.packOf(q, '2026-12-03T09:00:00+08:00').pack), H.modelB(w.packOf(q, '2026-12-09T09:00:00+08:00').pack)]);
  const desk = createDesk({ config: w.config, paths: w.dirs, gateway: gw, env: {} });
  const r = await desk.ask({ question: q, market: 'CN', askedAt: ASKED });
  await desk.ask({ question: q, market: 'CN', askedAt: '2026-12-03T09:00:00+08:00' });
  await desk.ask({ question: q, market: 'CN', askedAt: '2026-12-09T09:00:00+08:00' });
  assert.equal(requests(w.dirs).length, 0);
  const u = unknownRows(w.dirs);
  assert.equal(u.length, 3); // no dedup: every UNKNOWN is counted
  assert.equal(u[0].row.decisionPoint, 'UNKNOWN');
  assert.equal(r.response.mechanismRequest.filed, true);
  const { unknownCount } = require('../services/judgment-desk/mechanism-request');
  assert.deepEqual(unknownCount({ archiveDir: w.dirs.archiveDir, week: '2026-W49' }), { week: '2026-W49', count: 2 });
  assert.deepEqual(unknownCount({ archiveDir: w.dirs.archiveDir, week: '2026-W50' }), { week: '2026-W50', count: 1 });
  assert.deepEqual(unknownCount({ archiveDir: w.dirs.archiveDir, week: '2026-W48' }), { week: '2026-W48', count: 0 });
  assert.throws(() => unknownCount({ archiveDir: w.dirs.archiveDir, week: 'bad' }), /JD_WEEK_INVALID/);
});
