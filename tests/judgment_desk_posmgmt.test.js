'use strict';
/**
 * POSITION_MGMT_LAYER_V1 FREEZE_1 (5beff2f4) P3 + PG-7, on top of JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1 FREEZE_1 (0fbcbc0f) + NOTE_1 (47af057a).
 * The desk consumes the M2 roll and M3 T readings (computed by V6 P1) as JD_EXPORT_FACTS_V1 class E facts. It computes nothing, calls no model,
 * writes no ledger (JD-8; the M4 records live in the smartflow E6 manual ledger and the desk only reads a count). Ruling 3: M3 is a historical
 * frequency with its sample size, never a probability, and there is no 「正T逆势」 label. All values here are synthetic unit-free numbers.
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const H = require('./_judgment_desk_helpers');
const { createDesk } = require('../services/judgment-desk/desk');
const { buildFactPack } = require('../services/judgment-desk/factpack');
const { scanText } = require('../services/judgment-desk/terms');
const R = require('../services/judgment-desk/posmgmt-readings');
const A = require('../services/judgment-desk/posmgmt-answer');
const { loadPosmgmtConfig, validatePosmgmtConfig } = require('../services/judgment-desk/posmgmt-config');

const ASKED = '2026-12-02T09:00:00+08:00';
const m2 = (over = {}) => ({
  positionId: 'POS_SYNTH_1', securityId: 'SEC_SYNTH_1', addFraction: 0.25, weightedCost: 1.08, breakevenLine: 1.1, stopDistanceAtr: 0.6, stopTooClose: true,
  worstCaseLoss: 0.4, initialRisk: 0.3, exceedsInitialRisk: true, layer1Cap: { regime: 'REGIME_SYNTH_1', capFraction: 0.3, withinCap: true, exemption: null }, missing: [], ...over,
});
const m3 = (over = {}) => ({
  securityId: 'SEC_SYNTH_2', tType: 'POSITIVE_T', quantityToT: 100, availableQty: 300, breakevenLine: 1.02,
  continuation: { side: 'UP', thresholdPct: 2, windowDays: 250, touchDays: 120, aboveDays: 78 }, missing: [], ...over,
});
const count = (over = {}) => ({ tCount: 19, rollCount: 10, missing: [], ...over });
const posCfg = (over = {}) => ({ ...JSON.parse(fs.readFileSync(path.join(H.ROOT, 'config', 'posmgmt_desk.v1.json'), 'utf8')), enabled: true, ...over });

function world({ facts, posOver, deskOver } = {}) {
  const dirs = H.makeRoot();
  H.writeState(dirs, H.stateDoc());
  H.writeExport(dirs, 'market_regime_cn.json', 'B', [{ name: 'market_regime_cn', value: 'REGIME_SYNTH_1' }]);
  H.writeExport(dirs, 'book_view.json', 'E', facts || [
    { name: 'posmgmt_roll_reading', value: m2() }, { name: 'posmgmt_t_reading', value: m3() }, { name: 'posmgmt_manual_record_count', value: count() },
  ]);
  const config = H.baseConfig(deskOver || {});
  const gateway = H.fakeGateway([]);
  const desk = createDesk({ config, paths: dirs, gateway, env: {}, posmgmt: posCfg(posOver) });
  return { dirs, config, gateway, desk };
}
const tree = (d) => { const out = []; const walk = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); if (e.isDirectory()) walk(q); else out.push(`${q}:${fs.statSync(q).size}`); } }; walk(d); return out.sort(); };
const allKeys = (v, out = []) => { if (Array.isArray(v)) v.forEach((x) => allKeys(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); allKeys(x, out); } return out; };
const allStrings = (v, out = []) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach((x) => allStrings(x, out)); else if (v && typeof v === 'object') Object.values(v).forEach((x) => allStrings(x, out)); return out; };

test('config: shipped posmgmt config is OFF with thresholds 20 / 10 and validates; unknown key refused', () => {
  const c = loadPosmgmtConfig();
  assert.equal(c.enabled, false);
  assert.deepEqual(c.recheckThresholds, { T: 20, ROLL: 10 });
  assert.throws(() => validatePosmgmtConfig({ ...c, extra: 1 }), /JD_POSMGMT_CONFIG_INVALID/);
});

test('shapes: valid readings pass; unknown key, forbidden name, null not listed in missing, bad counts refused', () => {
  assert.doesNotThrow(() => R.validateReading('posmgmt_roll_reading', m2()));
  assert.doesNotThrow(() => R.validateReading('posmgmt_t_reading', m3()));
  assert.doesNotThrow(() => R.validateReading('posmgmt_manual_record_count', count()));
  const bad = (n, v) => assert.throws(() => R.validateReading(n, v), /JD_POSMGMT_SHAPE/);
  bad('posmgmt_roll_reading', m2({ extra: 1 }));
  bad('posmgmt_roll_reading', m2({ probability: 0.6 }));
  bad('posmgmt_roll_reading', m2({ targetPrice: 9 }));
  bad('posmgmt_t_reading', m3({ direction: 'UP' })); // no field named direction (plan-coord ruling)
  bad('posmgmt_t_reading', m3({ tType: 'UP' }));
  bad('posmgmt_roll_reading', m2({ weightedCost: null })); // null must be listed in missing
  bad('posmgmt_roll_reading', m2({ missing: ['weightedCost'] })); // listed but not null
  bad('posmgmt_t_reading', m3({ continuation: { side: 'UP', thresholdPct: 2, windowDays: 250, touchDays: 100, aboveDays: 101 } }));
  bad('posmgmt_t_reading', m3({ continuation: { side: 'UP', thresholdPct: 2, windowDays: 10, touchDays: 11, aboveDays: 1 } }));
  bad('posmgmt_t_reading', m3({ continuation: { side: 'UP', thresholdPct: 2, windowDays: 250, touchDays: 120, aboveDays: 78, probability: 0.65 } }));
  bad('posmgmt_manual_record_count', count({ tCount: -1 }));
  bad('posmgmt_unknown_name', {});
  assert.doesNotThrow(() => R.validateReading('posmgmt_roll_reading', m2({ weightedCost: null, missing: ['weightedCost'] })));
});

test('shapes: the schema file is the contract P1 matches and agrees with the validator', () => {
  const s = JSON.parse(fs.readFileSync(path.join(H.ROOT, 'config', 'posmgmt_fact_shapes.v1.json'), 'utf8'));
  assert.equal(s.schema, 'POSMGMT_FACT_SHAPES_V1');
  assert.equal(s.class, 'E');
  assert.deepEqual(Object.keys(s.facts).sort(), ['posmgmt_manual_record_count', 'posmgmt_position_guard', 'posmgmt_roll_reading', 'posmgmt_t_reading']);
  assert.deepEqual([...s.facts.posmgmt_roll_reading.keys].sort(), Object.keys(m2()).sort());
  assert.deepEqual([...s.facts.posmgmt_t_reading.keys].sort(), Object.keys(m3()).sort());
  assert.deepEqual([...s.facts.posmgmt_manual_record_count.keys].sort(), Object.keys(count()).sort());
  assert.deepEqual(s.facts.posmgmt_t_reading.tTypeValues, ['POSITIVE_T', 'INVERSE_T']);
  assert.ok(!JSON.stringify(s.facts).includes('"direction"'));
});

test('factpack: a malformed posmgmt reading makes the export invalid (fail closed); a posmgmt fact in a non-E class is refused', () => {
  const w = world({ facts: [{ name: 'posmgmt_roll_reading', value: m2({ probability: 0.5 }) }] });
  const { pack } = buildFactPack({ askedAt: ASKED, question: 'x', config: w.config, paths: w.dirs });
  assert.ok(!pack.facts.some((f) => f.name === 'posmgmt_roll_reading'));
  assert.ok(pack.missing.some((m) => /EXPORT_INVALID:book_view.json:POSMGMT_SHAPE/.test(m)));
  const w2 = world();
  H.writeExport(w2.dirs, 'market_regime_cn.json', 'B', [{ name: 'posmgmt_t_reading', value: m3() }]);
  const p2 = buildFactPack({ askedAt: ASKED, question: 'x', config: w2.config, paths: w2.dirs }).pack;
  assert.ok(!p2.facts.some((f) => f.name === 'posmgmt_t_reading' && f.class === 'B'));
  assert.ok(p2.missing.some((m) => /EXPORT_INVALID:market_regime_cn.json:POSMGMT_CLASS/.test(m)));
});

test('M2: program-composed answer from the exported reading; no model call; archived; flags quoted from the reading', async () => {
  const w = world();
  const r = await w.desk.askPosition({ kind: 'M2', ref: 'POS_SYNTH_1', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  assert.equal(w.gateway.calls.length, 0);
  const x = r.response;
  assert.equal(x.schema, 'JUDGMENT_DESK_POSMGMT_RESPONSE_V1');
  assert.equal(x.label, 'READINGS_ONLY');
  assert.deepEqual(x.flags, ['EXCEEDS_INITIAL_RISK', 'STOP_TOO_CLOSE']);
  assert.ok(x.lines.length >= 4 && x.lines.every((l) => /^F-\d+$/.test(l.factId)));
  assert.ok(x.lines.some((l) => l.text.includes('太近，容易被扫掉')));
  assert.equal(x.frequency, null);
  assert.ok(fs.readdirSync(path.join(w.dirs.archiveDir, x.factPackSha)).length === 1);
  const again = await w.desk.askPosition({ kind: 'M2', ref: 'POS_SYNTH_1', market: 'CN', askedAt: ASKED });
  assert.equal(again.response.factPackSha, x.factPackSha); // deterministic
});

test('M2: an unknown value is null, listed in missing and shown as missing, never as a number', async () => {
  const w = world({ facts: [{ name: 'posmgmt_roll_reading', value: m2({ weightedCost: null, worstCaseLoss: null, exceedsInitialRisk: null, missing: ['weightedCost', 'worstCaseLoss', 'exceedsInitialRisk'] }) }] });
  const r = await w.desk.askPosition({ kind: 'M2', ref: 'POS_SYNTH_1', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  assert.deepEqual(r.response.missing, ['weightedCost', 'worstCaseLoss', 'exceedsInitialRisk']);
  assert.ok(!r.response.flags.includes('EXCEEDS_INITIAL_RISK'));
  assert.ok(r.response.lines.some((l) => l.text.includes('缺失')));
});

test('M3: historical frequency with n (ruling 3); no probability word, no 正T逆势', async () => {
  const w = world();
  const r = await w.desk.askPosition({ kind: 'M3', ref: 'SEC_SYNTH_2', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  const f = r.response.frequency;
  assert.equal(f.text, '过去 250 个交易日中 120 日首次触及 +2%，其中 78 日收盘仍高于该价位（n=120）');
  assert.equal(f.n, 120);
  const text = allStrings(r.response).join('\n');
  assert.doesNotMatch(text, /正T逆势|逆势|概率|可能性|probab/i);
  assert.match(text, /n=120/);
  assert.ok(r.response.lines.some((l) => l.text.includes('T+1')));
});

test('M3: a DOWN touch reads as the plain fact too', async () => {
  const w = world({ facts: [{ name: 'posmgmt_t_reading', value: m3({ tType: 'INVERSE_T', continuation: { side: 'DOWN', thresholdPct: 2, windowDays: 250, touchDays: 100, aboveDays: 40 } }) }] });
  const r = await w.desk.askPosition({ kind: 'M3', ref: 'SEC_SYNTH_2', market: 'CN', askedAt: ASKED });
  assert.equal(r.response.frequency.text, '过去 250 个交易日中 100 日首次触及 -2%，其中 40 日收盘仍低于该价位（n=100）');
});

test('PG-7: M2 and M3 answers carry no target price, probability or buy/sell advice field or wording', async () => {
  const w = world();
  const FORBIDDEN_KEY = /target|prob|win_?rate|confidence|advice|advis|recommend|suggest|signal|expect|forecast|buy|sell|(?:^|[^a-z])action|direction|目标|概率|建议|胜率|置信/i;
  for (const [kind, ref] of [['M2', 'POS_SYNTH_1'], ['M3', 'SEC_SYNTH_2']]) {
    const r = await w.desk.askPosition({ kind, ref, market: 'CN', askedAt: ASKED });
    assert.equal(r.status, 'ANSWERED');
    assert.deepEqual(allKeys(r.response).filter((k) => FORBIDDEN_KEY.test(k)), [], `${kind} keys`);
    for (const s of allStrings(r.response)) {
      assert.deepEqual(scanText(s), [], `${kind}: ${s}`);
      assert.doesNotMatch(s, /正T逆势|逆势|建议|可加|买入|卖出|推荐|应当|应该|目标/, `${kind}: ${s}`);
    }
    // the validator itself rejects each forbidden field and wording on an otherwise valid response
    const pack = buildFactPack({ askedAt: ASKED, question: `POSMGMT_${kind} ${ref}`, config: w.config, paths: w.dirs }).pack;
    assert.equal(A.validatePosmgmtResponse(r.response, { pack }).ok, true);
    for (const k of ['targetPrice', 'probability', 'winRate', 'confidence', 'buyAdvice', 'sellAdvice', 'action', 'recommendation']) {
      const v = A.validatePosmgmtResponse({ ...r.response, [k]: 1 }, { pack });
      assert.equal(v.ok, false, k);
    }
    for (const t of ['目标价 12', '概率 60%', '建议买入', '正T逆势', '止盈价位']) {
      const bad = { ...r.response, lines: [...r.response.lines, { factId: r.response.lines[0].factId, text: t }] };
      assert.equal(A.validatePosmgmtResponse(bad, { pack }).ok, false, t);
    }
  }
});

test('missing reading: NO_READING, no model call, the missing id is listed', async () => {
  const w = world();
  const r = await w.desk.askPosition({ kind: 'M2', ref: 'POS_NOPE', market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'NO_READING');
  assert.equal(w.gateway.calls.length, 0);
  assert.equal(r.response, null);
  await assert.rejects(() => w.desk.askPosition({ kind: 'M9', ref: 'x', market: 'CN', askedAt: ASKED }), /JD_POSMGMT_KIND_INVALID/);
});

test('re-check triggers: the exported record count is read as a fact (20 T / 10 ROLL); the desk writes nothing of its own', async () => {
  const w = world();
  const r = await w.desk.askRecheckTriggers({ market: 'CN', askedAt: ASKED });
  assert.equal(r.status, 'ANSWERED');
  assert.deepEqual(r.triggers, { T: { count: 19, threshold: 20, reached: false }, ROLL: { count: 10, threshold: 10, reached: true } });
  const w2 = world({ facts: [{ name: 'posmgmt_manual_record_count', value: count({ tCount: 20, rollCount: 3 }) }] });
  const r2 = await w2.desk.askRecheckTriggers({ market: 'CN', askedAt: ASKED });
  assert.deepEqual(r2.triggers, { T: { count: 20, threshold: 20, reached: true }, ROLL: { count: 3, threshold: 10, reached: false } });
  const w3 = world({ facts: [{ name: 'posmgmt_manual_record_count', value: count({ tCount: null, rollCount: null, missing: ['tCount', 'rollCount'] }) }] });
  const r3 = await w3.desk.askRecheckTriggers({ market: 'CN', askedAt: ASKED });
  assert.deepEqual(r3.triggers, { T: { count: null, threshold: 20, reached: null }, ROLL: { count: null, threshold: 10, reached: null } });
  // no records file exists anywhere in the archive: the desk holds no manual ledger (JD-8)
  const files = tree(w.dirs.archiveDir).join('\n');
  assert.doesNotMatch(files, /manual|records|ledger/i);
});

test('switch OFF: either switch off reads, calls and writes nothing', async () => {
  for (const [posOver, deskOver] of [[{ enabled: false }, undefined], [undefined, { enabled: false }]]) {
    const w = world({ posOver, deskOver });
    const before = tree(w.dirs.root);
    assert.equal((await w.desk.askPosition({ kind: 'M2', ref: 'POS_SYNTH_1', market: 'CN', askedAt: ASKED })).status, 'OFF');
    assert.equal((await w.desk.askRecheckTriggers({ market: 'CN', askedAt: ASKED })).status, 'OFF');
    assert.equal(w.gateway.calls.length, 0);
    assert.deepEqual(tree(w.dirs.root), before);
  }
  const noCfg = createDesk({ config: H.baseConfig(), paths: H.makeRoot(), gateway: H.fakeGateway([]), env: {} });
  assert.equal((await noCfg.askPosition({ kind: 'M2', ref: 'x', market: 'CN', askedAt: ASKED })).status, 'OFF');
});
