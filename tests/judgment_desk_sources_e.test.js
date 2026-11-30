'use strict';
/**
 * JD_SOURCES_E (plan-coord ruling e84d877a + NOTE_1 dfea22de): the judgment desk's class E source file names for the position-management facts,
 * and the one new fact kind posmgmt_position_guard (POSITION_GUARD_V1 readings). Both switches stay OFF. All values are synthetic unit-free
 * numbers (QRP is public): ids and placeholders only.
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const H = require('./_judgment_desk_helpers');
const { buildFactPack } = require('../services/judgment-desk/factpack');
const R = require('../services/judgment-desk/posmgmt-readings');

const ASKED = '2026-12-02T09:00:00+08:00';
const GUARD = 'ashare-v6/posmgmt_position_guard_v1.json';
const ROLL = 'ashare-v6/posmgmt_roll_reading_v1.json';
const T = 'ashare-v6/posmgmt_t_reading_v1.json';
const COUNT = 'smartflow/posmgmt_manual_record_count_v1.json';
const FOUR = [GUARD, ROLL, T, COUNT];
const shipped = () => JSON.parse(fs.readFileSync(path.join(H.ROOT, 'config', 'judgment_desk.v1.json'), 'utf8'));

const guard = (over = {}) => ({ positionId: 'POS_SYNTH_1', securityId: 'SEC_SYNTH_1', cost: 1.5, unrealisedPnl: 0.2, breakevenLine: 1.1, trailLine: 1.3, missing: [], ...over });
const roll = () => ({
  positionId: 'POS_SYNTH_1', securityId: 'SEC_SYNTH_1', addFraction: 0.25, weightedCost: 1.08, breakevenLine: 1.1, stopDistanceAtr: 0.6, stopTooClose: true,
  worstCaseLoss: 0.4, initialRisk: 0.3, exceedsInitialRisk: true, layer1Cap: { regime: 'REGIME_SYNTH_1', capFraction: 0.3, withinCap: true, exemption: null }, missing: [],
});
const tr = () => ({ securityId: 'SEC_SYNTH_2', tType: 'POSITIVE_T', quantityToT: 100, availableQty: 300, breakevenLine: 1.02, continuation: { side: 'UP', thresholdPct: 2, windowDays: 250, touchDays: 120, aboveDays: 78 }, missing: [] });
const count = () => ({ tCount: 3, rollCount: 1, missing: [] });

function world(files = {}) {
  const dirs = H.makeRoot();
  H.writeState(dirs, H.stateDoc());
  const all = { [GUARD]: guard(), [ROLL]: roll(), [T]: tr(), [COUNT]: count(), ...files };
  const names = { [GUARD]: 'posmgmt_position_guard', [ROLL]: 'posmgmt_roll_reading', [T]: 'posmgmt_t_reading', [COUNT]: 'posmgmt_manual_record_count' };
  for (const rel of FOUR) if (all[rel] !== undefined) H.writeExport(dirs, rel, 'E', [{ name: names[rel], value: all[rel] }]);
  return dirs;
}
const pack = (dirs) => buildFactPack({ askedAt: ASKED, question: 'x', config: shipped(), paths: dirs }).pack;

test('config: both switches stay OFF and sources.E is exactly the four ruled paths; the other classes are untouched', () => {
  const c = shipped();
  assert.equal(c.enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(H.ROOT, 'config', 'posmgmt_desk.v1.json'), 'utf8')).enabled, false);
  assert.deepEqual([...c.sources.E].sort(), [...FOUR].sort());
  for (const k of ['B', 'C', 'D', 'F', 'G', 'H', 'I']) assert.deepEqual(c.sources[k], []);
});

test('desk reads exactly these names: all four files present gives class E OK with the four facts, each from its own file', () => {
  const p = pack(world());
  assert.equal(p.classes.E.status, 'OK');
  assert.deepEqual(p.classes.E.files.map((f) => f.file).sort(), FOUR.map((f) => `export/${f}`).sort());
  const e = p.facts.filter((f) => f.class === 'E');
  assert.deepEqual(e.map((f) => f.name).sort(), ['posmgmt_manual_record_count', 'posmgmt_position_guard', 'posmgmt_roll_reading', 'posmgmt_t_reading']);
  for (const f of e) assert.equal(f.status, 'OK');
  assert.ok(!p.missing.some((m) => m.startsWith('E:')));
});

test('a missing file: FILE_NOT_FOUND for that one name, the other three facts still load', () => {
  for (const gone of FOUR) {
    const p = pack(world({ [gone]: undefined }));
    assert.ok(p.missing.includes(`E:FILE_NOT_FOUND:${gone}`), gone);
    assert.equal(p.classes.E.status, 'OK');
    assert.equal(p.facts.filter((f) => f.class === 'E').length, 3);
  }
});

test('all four files missing: class E is MISSING with a named reason, carries no fact, and the desk fails closed', () => {
  const dirs = H.makeRoot(); H.writeState(dirs, H.stateDoc());
  const p = pack(dirs);
  assert.equal(p.classes.E.status, 'MISSING');
  assert.match(p.classes.E.reason, /^FILE_NOT_FOUND:/);
  assert.equal(p.facts.filter((f) => f.class === 'E').length, 0);
  for (const f of FOUR) assert.ok(p.missing.includes(`E:FILE_NOT_FOUND:${f}`));
});

test('an empty facts array (a producer with nothing to report) makes that file invalid, not silently usable', () => {
  const dirs = world();
  H.writeExport(dirs, T, 'E', []);
  const p = pack(dirs);
  assert.ok(p.missing.includes(`E:EXPORT_INVALID:${T}:FACTS`));
  assert.ok(!p.facts.some((f) => f.name === 'posmgmt_t_reading'));
});

test('posmgmt_position_guard: a valid reading passes; an unknown value is null and listed in missing', () => {
  assert.doesNotThrow(() => R.validateReading('posmgmt_position_guard', guard()));
  assert.doesNotThrow(() => R.validateReading('posmgmt_position_guard', guard({ breakevenLine: null, trailLine: null, missing: ['breakevenLine', 'trailLine'] })));
});

test('posmgmt_position_guard: an extra field, a missing field, any probability field, a null not listed, a listed non-null are refused', () => {
  const bad = (v) => assert.throws(() => R.validateReading('posmgmt_position_guard', v), /JD_POSMGMT_SHAPE/);
  bad(guard({ extra: 1 }));
  for (const k of ['positionId', 'securityId', 'cost', 'unrealisedPnl', 'breakevenLine', 'trailLine', 'missing']) { const v = guard(); delete v[k]; bad(v); }
  for (const k of ['probability', 'winProbability', 'hitRate', 'prob', 'confidence']) bad(guard({ [k]: 0.6 }));
  bad(guard({ trailLine: null }));
  bad(guard({ missing: ['trailLine'] }));
  bad(guard({ cost: 'x' }));
  bad(guard({ positionId: '' }));
});

test('a position_guard fact with a probability field makes the whole file invalid in the desk (fail closed); the other files still load', () => {
  const dirs = world({ [GUARD]: guard({ probability: 0.7 }) });
  const p = pack(dirs);
  assert.ok(p.missing.includes(`E:EXPORT_INVALID:${GUARD}:POSMGMT_SHAPE`));
  assert.ok(!p.facts.some((f) => f.name === 'posmgmt_position_guard'));
  assert.equal(p.facts.filter((f) => f.class === 'E').length, 3);
});

test('the T reading file refuses any probability field (ruling 3: a historical frequency with n)', () => {
  for (const extra of [{ probability: 0.6 }, { winRate: 0.6 }]) {
    const t = tr(); const bad = { ...t, ...extra };
    assert.throws(() => R.validateReading('posmgmt_t_reading', bad), /JD_POSMGMT_SHAPE/);
  }
  assert.throws(() => R.validateReading('posmgmt_t_reading', { ...tr(), continuation: { ...tr().continuation, probability: 0.65 } }), /JD_POSMGMT_SHAPE/);
  const dirs = world({ [T]: { ...tr(), probability: 0.6 } });
  assert.ok(pack(dirs).missing.includes(`E:EXPORT_INVALID:${T}:POSMGMT_SHAPE`));
});

test('the shape file lists posmgmt_position_guard with the keys the validator enforces; the three existing entries are unchanged', () => {
  const s = JSON.parse(fs.readFileSync(path.join(H.ROOT, 'config', 'posmgmt_fact_shapes.v1.json'), 'utf8'));
  assert.deepEqual(Object.keys(s.facts).sort(), ['posmgmt_manual_record_count', 'posmgmt_position_guard', 'posmgmt_roll_reading', 'posmgmt_t_reading']);
  assert.deepEqual([...s.facts.posmgmt_position_guard.keys].sort(), Object.keys(guard()).sort());
  assert.deepEqual([...s.facts.posmgmt_position_guard.nullable].sort(), ['breakevenLine', 'cost', 'trailLine', 'unrealisedPnl']);
  assert.ok(!JSON.stringify(s.facts.posmgmt_position_guard).toLowerCase().includes('prob'));
});
