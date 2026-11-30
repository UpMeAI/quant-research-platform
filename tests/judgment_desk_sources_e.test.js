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
const { validateConfig } = require('../services/judgment-desk/config');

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
  assert.deepEqual(c.sources.E.map((e) => e.path).sort(), [...FOUR].sort());
  assert.ok(c.sources.E.every((e) => Object.keys(e).sort().join() === 'allowEmpty,path' && e.allowEmpty === true), 'allowEmpty is true on the four posmgmt paths');
  assert.doesNotThrow(() => validateConfig(c));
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
    assert.equal(p.classes.E.status, 'PARTIAL'); // three OK files and one MISSING: not OK overall, not MISSING either
    assert.equal(p.classes.E.files.find((f) => f.file === `export/${gone}`).status, 'MISSING');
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

const AT = '2026-12-01'; const CUT = '2026-12-01T15:00:00+08:00';
const writeRaw = (dirs, rel, doc) => { fs.mkdirSync(path.dirname(path.join(dirs.exportDir, rel)), { recursive: true }); fs.writeFileSync(path.join(dirs.exportDir, rel), typeof doc === 'string' ? doc : `${JSON.stringify(doc)}\n`); };
const emptyDoc = (over = {}) => ({ schema: 'JD_EXPORT_FACTS_V1', class: 'E', asOf: AT, dataCutoff: CUT, facts: [], ...over });
const cfgAllow = (allow) => { const c = shipped(); c.sources.E = c.sources.E.map((e) => ({ path: e.path, allowEmpty: allow.includes(e.path) })); return c; };
const packWith = (dirs, config) => buildFactPack({ askedAt: ASKED, question: 'x', config, paths: dirs }).pack;

test('an allowed path with facts [] is EMPTY (factCount 0, the file\'s own asOf and dataCutoff), never MISSING or INVALID; the other files still load', () => {
  const dirs = world();
  H.writeExport(dirs, T, 'E', [], { asOf: AT, dataCutoff: CUT });
  const p = pack(dirs);
  const entry = p.classes.E.files.find((f) => f.file === `export/${T}`);
  assert.equal(entry.status, 'EMPTY');
  assert.equal(entry.factCount, 0);
  assert.equal(entry.asOf, AT);
  assert.equal(entry.dataCutoff, CUT);
  assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  assert.equal(p.classes.E.status, 'OK'); // three OK files and one EMPTY: nothing is missing or bad, so OK (PARTIAL is for a missing, invalid or stale file)
  assert.ok(!p.missing.some((m) => m.includes(T)), 'an empty file is not listed as missing or invalid');
  assert.equal(p.facts.filter((f) => f.class === 'E').length, 3); // no sentinel fact for the empty file
  assert.ok(!p.facts.some((f) => f.name === 'posmgmt_t_reading'));
});

test('all four allowed files empty (0 positions): class E is EMPTY with no reason, no fact and nothing in missing', () => {
  const dirs = H.makeRoot(); H.writeState(dirs, H.stateDoc());
  for (const rel of FOUR) H.writeExport(dirs, rel, 'E', []);
  const p = pack(dirs);
  assert.equal(p.classes.E.status, 'EMPTY');
  assert.equal(p.classes.E.reason, null);
  assert.deepEqual(p.classes.E.files.map((f) => [f.file, f.status, f.factCount]).sort(), FOUR.map((f) => [`export/${f}`, 'EMPTY', 0]).sort());
  assert.equal(p.facts.filter((f) => f.class === 'E').length, 0);
  assert.ok(!p.missing.some((m) => m.startsWith('E:')));
});

test('a path that is not allowed to be empty: facts [] is still INVALID (FACTS), and it is not recorded EMPTY', () => {
  const dirs = world();
  H.writeExport(dirs, T, 'E', []);
  const p = packWith(dirs, cfgAllow([GUARD, ROLL, COUNT])); // T not allowed
  assert.ok(p.missing.includes(`E:EXPORT_INVALID:${T}:FACTS`));
  assert.ok(!p.classes.E.files.some((f) => f.status === 'EMPTY'));
  const plain = world({ [T]: undefined }); // a bare-string source (any other class-E file) keeps the non-empty rule
  H.writeExport(plain, T, 'E', []);
  const cfg = shipped(); cfg.sources.E = [T];
  assert.ok(packWith(plain, cfg).missing.includes(`E:EXPORT_INVALID:${T}:FACTS`));
  const other = world(); H.writeExport(other, 'market_regime_cn.json', 'B', []);
  const cb = shipped(); cb.sources.B = ['market_regime_cn.json'];
  assert.ok(packWith(other, cb).missing.includes('B:EXPORT_INVALID:market_regime_cn.json:FACTS'));
});

test('a missing file is still FILE_NOT_FOUND; with the others EMPTY the class is PARTIAL (a measured 0 positions is not hidden behind "no data")', () => {
  const dirs = H.makeRoot(); H.writeState(dirs, H.stateDoc());
  for (const rel of [GUARD, ROLL, T]) H.writeExport(dirs, rel, 'E', []);
  const p = pack(dirs);
  assert.ok(p.missing.includes(`E:FILE_NOT_FOUND:${COUNT}`));
  assert.equal(p.classes.E.status, 'PARTIAL');
  assert.deepEqual(p.classes.E.files.map((f) => [f.file.split('/').pop(), f.status]).sort(), [['posmgmt_manual_record_count_v1.json', 'MISSING'], ['posmgmt_position_guard_v1.json', 'EMPTY'], ['posmgmt_roll_reading_v1.json', 'EMPTY'], ['posmgmt_t_reading_v1.json', 'EMPTY']]);
});

// ---- JD_SOURCES_E follow-up: class E age rule (playbookStateMaxAgeDays = 4, a judgment, from each file's dataCutoff) and a class status derived per file ----
const FRESH = '2026-12-01T15:00:00+08:00'; // 1 calendar day before ASKED
const OLD = '2026-11-26T15:00:00+08:00'; // 6 days: older than the limit
const writeE = (dirs, rel, facts, dataCutoff) => H.writeExport(dirs, rel, 'E', facts, { dataCutoff });
const NAME = { [GUARD]: 'posmgmt_position_guard', [ROLL]: 'posmgmt_roll_reading', [T]: 'posmgmt_t_reading', [COUNT]: 'posmgmt_manual_record_count' };
const VAL = { [GUARD]: guard(), [ROLL]: roll(), [T]: tr(), [COUNT]: count() };
const okFile = (dirs, rel, cut = FRESH) => writeE(dirs, rel, [{ name: NAME[rel], value: VAL[rel] }], cut);
const state = (p, rel) => p.classes.E.files.find((f) => f.file === `export/${rel}`);
const fresh = () => { const d = H.makeRoot(); H.writeState(d, H.stateDoc()); return d; };

test('age rule: the limit is the config\'s playbookStateMaxAgeDays = 4, measured from the file\'s dataCutoff in calendar days; 4 days old is fresh, 5 is STALE', () => {
  assert.equal(shipped().playbookStateMaxAgeDays, 4);
  const edge = (cut) => { const d = fresh(); for (const rel of FOUR) okFile(d, rel, rel === T ? cut : FRESH); return state(pack(d), T).status; };
  assert.equal(edge('2026-11-28T15:00:00+08:00'), 'OK'); // 2026-12-02 minus 2026-11-28 = 4
  assert.equal(edge('2026-11-27T15:00:00+08:00'), 'STALE'); // 5
});

test('stale non-empty: STALE, its facts are not in the pack (never shown as current), listed in missing; the fresh files still load', () => {
  const d = fresh(); for (const rel of FOUR) okFile(d, rel, rel === T ? OLD : FRESH);
  const p = pack(d);
  const s = state(p, T);
  assert.equal(s.status, 'STALE');
  assert.equal(s.ageDays, 6);
  assert.equal(s.dataCutoff, OLD);
  assert.ok(!p.facts.some((f) => f.name === 'posmgmt_t_reading'));
  assert.ok(p.missing.includes(`E:STALE_EXPORT:${T}`));
  assert.equal(p.facts.filter((f) => f.class === 'E').length, 3);
  assert.equal(p.classes.E.status, 'PARTIAL');
});

test('stale empty: STALE, not EMPTY', () => {
  const d = fresh(); for (const rel of [GUARD, ROLL, COUNT]) okFile(d, rel); writeE(d, T, [], OLD);
  const p = pack(d);
  assert.equal(state(p, T).status, 'STALE');
  assert.ok(!p.classes.E.files.some((f) => f.status === 'EMPTY'));
  assert.ok(p.missing.includes(`E:STALE_EXPORT:${T}`));
});

test('fresh: a fresh non-empty file is OK and a fresh empty file is EMPTY', () => {
  const d = fresh(); for (const rel of [GUARD, ROLL, COUNT]) okFile(d, rel); writeE(d, T, [], FRESH);
  const p = pack(d);
  assert.equal(state(p, GUARD).status, 'OK');
  assert.equal(state(p, T).status, 'EMPTY');
  assert.ok(!p.missing.some((m) => m.startsWith('E:')));
});

test('a stale file is distinct from MISSING and INVALID, and an unreadable dataCutoff is INVALID (TIMES), never silently fresh', () => {
  const d = fresh(); okFile(d, GUARD, OLD); okFile(d, ROLL); writeE(d, T, [], 'not-a-time');
  const p = pack(d);
  assert.deepEqual([state(p, GUARD).status, state(p, ROLL).status, state(p, T).status, state(p, COUNT).status], ['STALE', 'OK', 'INVALID', 'MISSING']);
  assert.ok(p.missing.includes(`E:EXPORT_INVALID:${T}:TIMES`));
  assert.ok(p.missing.includes(`E:FILE_NOT_FOUND:${COUNT}`));
  assert.ok(p.missing.includes(`E:STALE_EXPORT:${GUARD}`));
});

test('the age rule is class E only: a class B export of any age is not STALE', () => {
  const d = fresh(); H.writeExport(d, 'market_regime_cn.json', 'B', [{ name: 'market_regime_cn', value: 'REGIME_SYNTH_1' }], { dataCutoff: OLD });
  const cfg = shipped(); cfg.sources.B = ['market_regime_cn.json'];
  const p = packWith(d, cfg);
  assert.equal(p.classes.B.status, 'OK');
  assert.ok(p.facts.some((f) => f.class === 'B' && f.status === 'OK'));
});

test('class status derived per file: all OK is OK; all EMPTY is EMPTY; all MISSING is MISSING; three EMPTY plus one MISSING is PARTIAL', () => {
  const allOk = fresh(); for (const rel of FOUR) okFile(allOk, rel);
  const a = pack(allOk); assert.equal(a.classes.E.status, 'OK'); assert.deepEqual(a.classes.E.files.map((f) => f.status), ['OK', 'OK', 'OK', 'OK']);
  const allEmpty = fresh(); for (const rel of FOUR) writeE(allEmpty, rel, [], FRESH);
  assert.equal(pack(allEmpty).classes.E.status, 'EMPTY');
  const none = fresh(); const n = pack(none);
  assert.equal(n.classes.E.status, 'MISSING');
  assert.deepEqual(n.classes.E.files.map((f) => f.status), ['MISSING', 'MISSING', 'MISSING', 'MISSING']);
  const threeEmpty = fresh(); for (const rel of [GUARD, ROLL, T]) writeE(threeEmpty, rel, [], FRESH);
  const t = pack(threeEmpty);
  assert.equal(t.classes.E.status, 'PARTIAL');
  assert.equal(t.classes.E.reason, null);
});

test('class status table: OK + EMPTY with no bad file is OK (some files have positions, some have none); PARTIAL only with a MISSING, INVALID or STALE file beside an OK or EMPTY one', () => {
  const oneEmpty = fresh(); for (const rel of [GUARD, ROLL, COUNT]) okFile(oneEmpty, rel); writeE(oneEmpty, T, [], FRESH);
  assert.equal(pack(oneEmpty).classes.E.status, 'OK');
  const twoEmpty = fresh(); okFile(twoEmpty, GUARD); okFile(twoEmpty, COUNT); writeE(twoEmpty, ROLL, [], FRESH); writeE(twoEmpty, T, [], FRESH);
  assert.equal(pack(twoEmpty).classes.E.status, 'OK');
  const emptyMissing = fresh(); writeE(emptyMissing, GUARD, [], FRESH); // EMPTY + MISSING
  assert.equal(pack(emptyMissing).classes.E.status, 'PARTIAL');
  const emptyStale = fresh(); writeE(emptyStale, GUARD, [], FRESH); okFile(emptyStale, ROLL, OLD); writeE(emptyStale, T, [], FRESH); writeE(emptyStale, COUNT, [], FRESH); // EMPTY + STALE
  assert.equal(pack(emptyStale).classes.E.status, 'PARTIAL');
  const mix = fresh(); fs.mkdirSync(path.join(mix.exportDir, 'ashare-v6'), { recursive: true }); fs.writeFileSync(path.join(mix.exportDir, GUARD), '{'); okFile(mix, ROLL, OLD); // INVALID + STALE + MISSING, nothing OK or EMPTY
  const m = pack(mix); assert.equal(m.classes.E.status, 'MISSING');
  assert.deepEqual(m.classes.E.files.map((f) => f.status).sort(), ['INVALID', 'MISSING', 'MISSING', 'STALE']); // the per-file states are kept
});

test('PARTIAL also when OK and INVALID mix, or OK and STALE mix; MISSING only when no file is OK or EMPTY; all STALE is STALE', () => {
  const m = fresh(); okFile(m, GUARD); fs.writeFileSync(path.join(m.exportDir, ROLL), '{');
  assert.equal(pack(m).classes.E.status, 'PARTIAL');
  const s = fresh(); okFile(s, GUARD, OLD); okFile(s, ROLL);
  assert.equal(pack(s).classes.E.status, 'PARTIAL');
  const bad = fresh(); fs.mkdirSync(path.join(bad.exportDir, 'ashare-v6'), { recursive: true }); fs.writeFileSync(path.join(bad.exportDir, GUARD), '{');
  const b = pack(bad); assert.equal(b.classes.E.status, 'MISSING'); assert.match(b.classes.E.reason, /^EXPORT_INVALID:|^FILE_NOT_FOUND:/);
  const allStale = fresh(); for (const rel of FOUR) okFile(allStale, rel, OLD);
  const st = pack(allStale); assert.equal(st.classes.E.status, 'STALE'); assert.equal(st.classes.E.reason, 'STALE_EXPORT');
});

test('per-file states reach the fact pack unchanged: every configured path has exactly one entry with its own state', () => {
  const d = fresh(); okFile(d, GUARD); writeE(d, ROLL, [], FRESH); okFile(d, T, OLD); fs.mkdirSync(path.join(d.exportDir, 'smartflow'), { recursive: true }); fs.writeFileSync(path.join(d.exportDir, COUNT), '{');
  const p = pack(d);
  assert.deepEqual(p.classes.E.files.map((f) => [f.file.split('/').pop(), f.status]), [['posmgmt_position_guard_v1.json', 'OK'], ['posmgmt_roll_reading_v1.json', 'EMPTY'], ['posmgmt_t_reading_v1.json', 'STALE'], ['posmgmt_manual_record_count_v1.json', 'INVALID']]); // the config's own order (sorted by path)
  assert.equal(p.classes.E.files[3].code, 'JSON');
});

test('an empty file with anything else wrong is still INVALID: an extra key, a wrong class, bad times, a wrong schema, a non-array, bad JSON, a missing key', () => {
  const cases = [[{ producer: {} }, 'KEYS'], [{ reason: 'x' }, 'KEYS'], [{ class: 'B' }, 'CLASS'], [{ schema: 'X' }, 'SCHEMA'], [{ asOf: 5 }, 'TIMES'], [{ facts: {} }, 'FACTS']];
  for (const [over, code] of cases) {
    const dirs = world(); writeRaw(dirs, T, emptyDoc(over));
    const p = pack(dirs);
    assert.ok(p.missing.includes(`E:EXPORT_INVALID:${T}:${code}`), `${code} ${JSON.stringify(over)}`);
    assert.ok(!p.classes.E.files.some((f) => f.status === 'EMPTY'));
  }
  const noKey = world(); const d = emptyDoc(); delete d.dataCutoff; writeRaw(noKey, T, d);
  assert.ok(pack(noKey).missing.includes(`E:EXPORT_INVALID:${T}:KEYS`));
  const junk = world(); writeRaw(junk, T, '{');
  assert.ok(pack(junk).missing.includes(`E:EXPORT_INVALID:${T}:JSON`));
});

test('config: allowEmpty is accepted only on class E entries with exactly {path, allowEmpty: boolean}; a bare string stays valid; anything else is refused', () => {
  const ok = (e) => { const c = shipped(); c.sources.E = e; return validateConfig(c); };
  assert.doesNotThrow(() => ok([T]));
  assert.doesNotThrow(() => ok([{ path: T, allowEmpty: false }]));
  for (const bad of [[{ path: T }], [{ path: T, allowEmpty: 'yes' }], [{ path: T, allowEmpty: true, extra: 1 }], [{ path: '/abs.json', allowEmpty: true }], [{ path: '../x.json', allowEmpty: true }], [5]]) assert.throws(() => ok(bad), /JD_CONFIG_INVALID|sources\.E/);
  const c = shipped(); c.sources.B = [{ path: 'b.json', allowEmpty: true }];
  assert.throws(() => validateConfig(c), /sources\.B/);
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
