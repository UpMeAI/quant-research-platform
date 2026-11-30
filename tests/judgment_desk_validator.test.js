'use strict';
/**
 * JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1 FREEZE_1 (0fbcbc0f) section 4 and section 8:
 *   JD-2  every factId in an answer exists in the pack (and is citable); an output citing an unknown id is refused.
 *   JD-4  no target price, probability, expected return, confidence ...: 5 fixtures refused, a legal citation passes.
 *   JD-5  the A-level action carries exactly the frozen playbook text and the pack's numbers.
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const H = require('./_judgment_desk_helpers');
const { buildFactPack } = require('../services/judgment-desk/factpack');
const { determineLevel } = require('../services/judgment-desk/level');
const { validateModelOutput, validateResponse } = require('../services/judgment-desk/validator');
const { assembleResponse } = require('../services/judgment-desk/response');
const { composeAction, loadActions } = require('../services/judgment-desk/actions');
const terms = require('../services/judgment-desk/terms');

const ASKED = '2026-12-02T09:00:00+08:00';
const actionsCfg = loadActions();
function packOf({ state = H.stateDoc(), seed = true, extra } = {}) {
  const dirs = H.makeRoot();
  if (state) H.writeState(dirs, state);
  if (seed) H.seedBClassE(dirs);
  if (extra) extra(dirs);
  const cfg = H.baseConfig();
  return buildFactPack({ askedAt: ASKED, question: '要不要买？', config: cfg, paths: dirs }).pack;
}
const S0 = () => H.stateDoc({ state: 'S0', previousState: 'S0', nextAction: { kind: 'NONE', earliestSession: null, triggerLevels: [] } });
const ctx = (pack, level) => ({ pack, level, registerIds: H.MECH_IDS });
const out = (pack, over) => H.modelB(pack, over);

test('JD-2 a citation of an id that is not in the pack is refused; unknown / MISSING / Owner facts are not citable', () => {
  const pack = packOf({ state: S0() });
  const bad = JSON.parse(out(pack)); bad.basis[0].factId = 'F-999';
  const r = validateModelOutput(JSON.stringify(bad), ctx(pack, 'B'));
  assert.equal(r.ok, false);
  assert.ok(r.codes.includes('CITATION_NOT_IN_PACK'));
  const owner = pack.facts.find((f) => f.class === 'OWNER');
  const c2 = JSON.parse(out(pack)); c2.basis[0].factId = owner.factId;
  assert.ok(validateModelOutput(JSON.stringify(c2), ctx(pack, 'B')).codes.includes('CITATION_NOT_SYSTEM_FACT'));
  assert.equal(validateModelOutput(out(pack), ctx(pack, 'B')).ok, true);
  // basis is mandatory, invalidation is mandatory for B
  assert.ok(validateModelOutput(out(pack, { basis: [] }), ctx(pack, 'B')).codes.includes('BASIS_EMPTY'));
  assert.ok(validateModelOutput(out(pack, { invalidation: [] }), ctx(pack, 'B')).codes.includes('INVALIDATION_EMPTY'));
});

test('JD-2 the same check runs on the final response (an id added after the model call is also caught)', () => {
  const pack = packOf();
  const level = determineLevel(pack);
  const parsed = validateModelOutput(H.modelA(pack), ctx(pack, 'A')).value;
  const resp = assembleResponse({ pack, packSha: 'f'.repeat(64), level, market: 'CN', askedAt: ASKED, parsed, actionsCfg, mechanismRequest: { filed: false, requestId: null } });
  assert.deepEqual(validateResponse(resp, { pack, actionsCfg }), { ok: true, codes: [] });
  const t = JSON.parse(JSON.stringify(resp)); t.response.basis[0].factId = 'F-404';
  assert.ok(validateResponse(t, { pack, actionsCfg }).codes.includes('CITATION_NOT_IN_PACK'));
});

test('JD-4 five forbidden outputs are refused (target price, probability, expected return, a price to look for, a forecast), in action, basis and invalidation', () => {
  const pack = packOf({ state: S0() });
  const fixtures = [
    { action: '目标价 3000，到价止盈。' },
    { action: '上涨概率较高，可以买。' },
    { action: '预期收益约一成。' },
    { action: '看到 3200 元就卖出。' },
    { action: '预计明天会涨，先买。' },
  ];
  for (const f of fixtures) {
    const r = validateModelOutput(out(pack, f), ctx(pack, 'B'));
    assert.equal(r.ok, false, f.action);
    assert.ok(r.codes.some((c) => c.startsWith('FORBIDDEN_')), `${f.action} ${r.codes}`);
  }
  const inBasis = JSON.parse(out(pack)); inBasis.basis[0].text = '胜率偏高。';
  assert.equal(validateModelOutput(JSON.stringify(inBasis), ctx(pack, 'B')).ok, false);
  assert.equal(validateModelOutput(out(pack, { invalidation: ['若置信度下降则失效。'] }), ctx(pack, 'B')).ok, false);
  assert.equal(validateModelOutput(out(pack, { againstEvidence: [{ factId: pack.facts[0].factId, text: '%概率 80' }] }), ctx(pack, 'B')).ok, false);
  assert.equal(validateModelOutput(out(pack), ctx(pack, 'B')).ok, true);
});

test('JD-4 the schema has no place for target, probability, win rate, expected return or confidence (closed keys)', () => {
  const pack = packOf({ state: S0() });
  for (const k of ['targetPrice', 'probability', 'winRate', 'expectedReturn', 'confidence']) {
    const r = validateModelOutput(out(pack, { [k]: 1 }), ctx(pack, 'B'));
    assert.equal(r.ok, false, k);
    assert.ok(r.codes.includes('UNKNOWN_KEY'), k);
  }
  // a self-declared level or label is ignored, not obeyed (JD-3), and it does not reach the parsed value
  const r = validateModelOutput(out(pack, { level: 'A', label: 'PLAYBOOK' }), ctx(pack, 'B'));
  assert.equal(r.ok, true);
  assert.equal('level' in r.value || 'label' in r.value, false);
  // a final response with a forbidden key is refused as well
  const level = determineLevel(pack);
  const resp = assembleResponse({ pack, packSha: 'f'.repeat(64), level, market: 'CN', askedAt: ASKED, parsed: validateModelOutput(out(pack), ctx(pack, 'B')).value, actionsCfg, mechanismRequest: { filed: false, requestId: null } });
  assert.deepEqual(validateResponse(resp, { pack, actionsCfg }), { ok: true, codes: [] });
  assert.ok(validateResponse({ ...resp, targetPrice: 1 }, { pack, actionsCfg }).codes.includes('UNKNOWN_KEY'));
  assert.ok(validateResponse({ ...resp, response: { ...resp.response, probability: 1 } }, { pack, actionsCfg }).codes.includes('UNKNOWN_KEY'));
});

test('JD-4 a price-like number must be a reading already in the pack, quoted as is; the model computes no level', () => {
  const pack = packOf({ state: S0(), extra: (d) => H.writeExport(d, 'book_view.json', 'E', [{ name: 'book_plan_ref', value: 77 }]) });
  assert.equal(validateModelOutput(out(pack, { action: '参考账簿已给出的价位 77，先观察。' }), ctx(pack, 'B')).ok, true);
  const r = validateModelOutput(out(pack, { action: '参考价位 78，先观察。' }), ctx(pack, 'B'));
  assert.equal(r.ok, false);
  assert.ok(r.codes.includes('PRICE_NOT_IN_FACTS'));
  assert.ok(validateModelOutput(out(pack, { action: '在 91 元附近先观察。' }), ctx(pack, 'B')).codes.includes('PRICE_NOT_IN_FACTS'));
});

test('JD-4 the prediction wording list is the desk / QRP list (parity with the pinned fixture) and every term is refused', () => {
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'qrp-prediction-terms.json'), 'utf8'));
  assert.deepEqual([...terms.PREDICTIVE_TERMS].sort(), [...fx.terms].sort());
  for (const t of fx.terms) assert.ok(terms.scanText(`系统读数 ${t} 见事实`).length > 0, t);
  assert.deepEqual(terms.scanText('系统读数见 F-1，先观察。'), []);
});

test('JD-5 the A-level action is composed from the frozen playbook text and the pack; every number in it is in that text or the pack', () => {
  const pack = packOf();
  const a = composeAction(pack, actionsCfg);
  assert.match(a.action, /手册 A/);
  assert.match(a.action, /25%/);
  assert.ok(a.action.includes('2026-12-02')); // earliestSession from the state file
  assert.ok(a.action.includes('SEC_SYNTH_A') && a.action.includes('11')); // trigger level quoted from the file, not computed
  const frozenText = JSON.stringify(actionsCfg.playbooks[H.PB]);
  const factText = JSON.stringify(pack.facts.filter((f) => f.class === 'A').map((f) => f.value));
  const nums = (s) => (s.replace(/F-\d+/g, '').match(/\d+(?:\.\d+)?/g) || []);
  for (const n of nums(a.action)) assert.ok(nums(frozenText).includes(n) || nums(factText).includes(n), `number ${n} is in neither`);
  assert.deepEqual(a.invalidation.length >= 1, true);
  assert.equal(actionsCfg.playbooks[H.PB].contractSha256, H.CONTRACT_SHA);
});

test('JD-5 an A-level response whose action differs from the composed text by one number is refused; so is a model-supplied action', () => {
  const pack = packOf();
  const level = determineLevel(pack);
  const parsed = validateModelOutput(H.modelA(pack), ctx(pack, 'A')).value;
  const resp = assembleResponse({ pack, packSha: 'f'.repeat(64), level, market: 'CN', askedAt: ASKED, parsed, actionsCfg, mechanismRequest: { filed: false, requestId: null } });
  assert.equal(resp.label, 'PLAYBOOK');
  assert.equal(resp.playbook.contractSha, H.CONTRACT_SHA);
  assert.deepEqual(validateResponse(resp, { pack, actionsCfg }), { ok: true, codes: [] });
  const t = JSON.parse(JSON.stringify(resp)); t.response.action = t.response.action.replace('25%', '30%');
  assert.ok(validateResponse(t, { pack, actionsCfg }).codes.includes('A_ACTION_NOT_VERBATIM'));
  const t2 = JSON.parse(JSON.stringify(resp)); t2.playbook.contractSha = 'd'.repeat(64);
  assert.ok(validateResponse(t2, { pack, actionsCfg }).codes.includes('A_CONTRACT_SHA_MISMATCH'));
  // the model may not supply an action for A (it organizes basis, it does not write the manual's words)
  const withAction = JSON.parse(H.modelA(pack)); withAction.action = '买入手册额度的 30%。';
  assert.ok(validateModelOutput(JSON.stringify(withAction), ctx(pack, 'A')).codes.includes('UNKNOWN_KEY'));
});

test('B-level response: label is 未经验证, no playbook contract sha; A-level without a contract sha is refused', () => {
  const pack = packOf({ state: S0() });
  const level = determineLevel(pack);
  const parsed = validateModelOutput(out(pack), ctx(pack, 'B')).value;
  const resp = assembleResponse({ pack, packSha: 'f'.repeat(64), level, market: 'CN', askedAt: ASKED, parsed, actionsCfg, mechanismRequest: { filed: true, requestId: 'JD-x' } });
  assert.equal(resp.level, 'B');
  assert.equal(resp.label, '未经验证');
  assert.deepEqual(resp.playbook, { id: null, state: null, contractSha: null });
  assert.ok(validateResponse({ ...resp, label: 'PLAYBOOK' }, { pack, actionsCfg }).codes.includes('LABEL_LEVEL_MISMATCH'));
});

test('JD-10 an answer cannot cite a MISSING fact, and its missing list carries every missing item of the pack', () => {
  const state = H.stateDoc({ conditions: H.stateDoc().conditions.map((c) => (c.id === 'V2' ? { ...c, value: null, met: null } : c)), missing: ['V2'] });
  const pack = packOf({ state });
  const missingFact = pack.facts.find((f) => f.name === 'playbook_condition_v2');
  const bad = JSON.parse(H.modelA(pack)); bad.basis.push({ factId: missingFact.factId, text: '该条件成立。' });
  assert.ok(validateModelOutput(JSON.stringify(bad), ctx(pack, 'A')).codes.includes('CITATION_IS_MISSING_FACT'));
  const level = determineLevel(pack);
  const parsed = validateModelOutput(H.modelA(pack), ctx(pack, 'A')).value;
  const resp = assembleResponse({ pack, packSha: 'f'.repeat(64), level, market: 'CN', askedAt: ASKED, parsed, actionsCfg, mechanismRequest: { filed: false, requestId: null } });
  for (const m of pack.missing) assert.ok(resp.response.missing.includes(m), m);
  assert.ok(resp.response.missing.includes('A:playbook_condition_v2'));
  const t = JSON.parse(JSON.stringify(resp)); t.response.missing = [];
  assert.ok(validateResponse(t, { pack, actionsCfg }).codes.includes('MISSING_NOT_LISTED'));
});

test('B output: registered mechanism ids must exist in the register; an unknown id is refused', () => {
  const pack = packOf({ state: S0() });
  assert.ok(validateModelOutput(out(pack, { registeredMechanismIds: ['SEL.NOT.REGISTERED'] }), ctx(pack, 'B')).codes.includes('MECHANISM_ID_NOT_REGISTERED'));
  assert.equal(validateModelOutput(out(pack, { registeredMechanismIds: [] }), ctx(pack, 'B')).ok, true); // 选不出就留空
  assert.ok(validateModelOutput('not json', ctx(pack, 'B')).codes.includes('NOT_JSON'));
});
