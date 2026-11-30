'use strict';
/**
 * JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1 FREEZE_1 (0fbcbc0f) + NOTE_1 (47af057a): fact pack, PLAYBOOK_STATE_V1 reader, level decision.
 *   JD-1  the fact pack is deterministic: same instant + same input files = the same bytes twice.
 *   JD-3  the level is decided by the program (A / B / REFUSED) from the pack alone.
 *   JD-10 a missing class or input is listed as missing and carries no citable fact.
 * Fixtures are synthetic and carry ids only.
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const H = require('./_judgment_desk_helpers');
const { buildFactPack } = require('../services/judgment-desk/factpack');
const { determineLevel } = require('../services/judgment-desk/level');
const { canonicalJson } = require('../services/judgment-desk/common');
const { validatePlaybookState } = require('../services/judgment-desk/playbook-state');

const ASKED = '2026-12-02T09:00:00+08:00';
const build = (dirs, cfg, over = {}) => buildFactPack({ askedAt: ASKED, question: '要不要买？', config: cfg, paths: dirs, ...over });

function world({ state = H.stateDoc(), seed = true, cfg } = {}) {
  const dirs = H.makeRoot();
  if (state) H.writeState(dirs, state);
  if (seed) H.seedBClassE(dirs);
  return { dirs, cfg: cfg || H.baseConfig() };
}

test('JD-1 same instant and same input files give byte-identical packs and the same sha', () => {
  const { dirs, cfg } = world();
  const a = build(dirs, cfg); const b = build(dirs, cfg);
  assert.equal(canonicalJson(a.pack), canonicalJson(b.pack));
  assert.equal(a.packSha, b.packSha);
  assert.match(a.packSha, /^[0-9a-f]{64}$/);
  assert.deepEqual(a.pack.facts.map((f) => f.factId), a.pack.facts.map((_, i) => `F-${i + 1}`));
  // a different instant is a different pack; a changed input file is a different pack
  assert.notEqual(build(dirs, cfg, { askedAt: '2026-12-02T09:00:01+08:00' }).packSha, a.packSha);
  H.writeExport(dirs, 'market_regime_cn.json', 'B', [{ name: 'market_regime_cn', value: 'REGIME_SYNTH_2' }]);
  assert.notEqual(build(dirs, cfg).packSha, a.packSha);
});

test('JD-1 every fact carries its source file, path and sha256, and the data cutoff', () => {
  const { dirs, cfg } = world();
  const { pack } = build(dirs, cfg);
  for (const f of pack.facts.filter((x) => x.class !== 'OWNER')) {
    assert.match(f.source.sha256, /^[0-9a-f]{64}$/, f.name);
    assert.ok(f.source.file && f.source.path, f.name);
    assert.ok(f.dataCutoff && f.asOf && f.fetchedAt === ASKED, f.name);
  }
  const owner = pack.facts.find((f) => f.class === 'OWNER');
  assert.equal(owner.name, 'owner_statement');
  assert.equal(pack.facts[pack.facts.length - 1], owner);
});

test('NOTE_1 the reader takes the newest state file listed in STATE_INDEX.jsonl, and checks its sha256 against the index', () => {
  const { dirs, cfg } = world({ state: null });
  H.writeState(dirs, H.stateDoc({ evaluatedAt: '2026-11-30T15:30:00+08:00', sessionDate: '2026-11-30', state: 'S0', previousState: 'S0', nextAction: { kind: 'NONE', earliestSession: null, triggerLevels: [] } }), '20261130_153000');
  H.writeState(dirs, H.stateDoc(), '20261201_153000'); // newer, S1
  const { pack } = build(dirs, cfg);
  assert.equal(pack.facts.find((f) => f.name === 'playbook_state').value.state, 'S1');
  // tamper: the index sha no longer matches the newest file -> class A is MISSING (named), never silently the older file
  const dir = path.join(dirs.playbookStateDir, H.PB);
  const idx = fs.readFileSync(path.join(dir, 'STATE_INDEX.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  idx[1].sha256 = '0'.repeat(64);
  fs.writeFileSync(path.join(dir, 'STATE_INDEX.jsonl'), `${idx.map((x) => JSON.stringify(x)).join('\n')}\n`);
  const t = build(dirs, cfg).pack;
  assert.equal(t.classes.A.status, 'MISSING');
  assert.match(t.classes.A.reason, /STATE_SHA_MISMATCH/);
  assert.equal(t.facts.some((f) => f.class === 'A'), false);
});

test('NOTE_1 schema: closed (unknown key refused), null value needs null met and a missing entry, round-trips', () => {
  const ok = H.stateDoc();
  assert.deepEqual(validatePlaybookState(JSON.parse(JSON.stringify(ok))), ok);
  assert.throws(() => validatePlaybookState({ ...ok, extra: 1 }), /UNKNOWN_KEY/);
  assert.throws(() => validatePlaybookState({ ...ok, conditions: [{ ...ok.conditions[0], extra: 1 }] }), /UNKNOWN_KEY/);
  assert.throws(() => validatePlaybookState({ ...ok, state: 'S9' }), /BAD_VALUE/);
  assert.throws(() => validatePlaybookState({ ...ok, playbookId: 'PB-CRYPTO-RANGE-GRID-FOMC' }), /BAD_VALUE/); // playbook B is on hold: class A is playbook A only
  assert.throws(() => validatePlaybookState({ ...ok, conditions: [{ ...ok.conditions[0], value: null, met: null }] }), /MISSING_NOT_LISTED/);
  assert.throws(() => validatePlaybookState({ ...ok, conditions: [{ ...ok.conditions[0], value: null, met: true }] }), /NULL_VALUE_REQUIRES_NULL_MET/);
  const { schema: _s, ...noSchema } = ok;
  assert.throws(() => validatePlaybookState(noSchema), /MISSING_KEY/);
});

test('an invalid state file, a wrong contract sha and a stale state each make class A unusable, with the reason named', () => {
  const bad = world({ state: H.stateDoc({ extra: 1 }) });
  assert.match(build(bad.dirs, bad.cfg).pack.classes.A.reason, /STATE_INVALID/);
  const wrong = world({ state: H.stateDoc({ contractSha256: 'c'.repeat(64) }) });
  assert.match(build(wrong.dirs, wrong.cfg).pack.classes.A.reason, /CONTRACT_SHA_MISMATCH/);
  const stale = world({ state: H.stateDoc({ sessionDate: '2026-11-20', evaluatedAt: '2026-11-20T15:30:00+08:00' }) });
  const t = build(stale.dirs, stale.cfg).pack;
  assert.equal(t.classes.A.status, 'STALE');
  assert.equal(t.facts.some((f) => f.class === 'A'), false);
  assert.ok(t.missing.includes('A:STALE_STATE'));
  const none = world({ state: null });
  assert.ok(build(none.dirs, none.cfg).pack.missing.includes('A:NO_STATE_FILE'));
});

test('JD-3 level fixtures: playbook hit -> A; no hit but two B-H classes -> B; no system input -> REFUSED', () => {
  const a = world(); const pa = build(a.dirs, a.cfg).pack;
  assert.equal(determineLevel(pa).level, 'A');
  assert.equal(determineLevel(pa).playbook.id, H.PB);
  assert.equal(determineLevel(pa).playbook.state, 'S1');
  const s0 = H.stateDoc({ state: 'S0', previousState: 'S0', nextAction: { kind: 'NONE', earliestSession: null, triggerLevels: [] }, episode: { id: null, startedOn: null, batchesBought: 0, firstBigUpDay: null, tradingDaysSinceBigUp: null } });
  const b = world({ state: s0 }); const pb = build(b.dirs, b.cfg).pack;
  assert.equal(determineLevel(pb).level, 'B');
  const none = world({ state: null, seed: false }); const pn = build(none.dirs, none.cfg).pack;
  const d = determineLevel(pn);
  assert.equal(d.level, 'REFUSED');
  assert.equal(d.reason, 'NO_SYSTEM_INPUT');
  assert.deepEqual(pn.facts.map((f) => f.class), ['OWNER']);
});

test('JD-3 S1_PAUSED and S2 are non-watch states (A); a same-day transition is A even when the state is S0 or ENDED; S0 without one is not', () => {
  const mk = (state, transition) => { const w = world({ state: H.stateDoc({ state, transition, nextAction: { kind: 'NONE', earliestSession: null, triggerLevels: [] } }), seed: false }); return determineLevel(build(w.dirs, w.cfg, { askedAt: '2026-12-01T20:00:00+08:00' }).pack); };
  assert.equal(mk('S1_PAUSED', null).level, 'A');
  assert.equal(mk('S2', null).level, 'A');
  assert.equal(mk('S0', { from: 'S1', to: 'S0', reasonCode: 'SYNTH' }).level, 'A');
  assert.equal(mk('ENDED', { from: 'S2', to: 'ENDED', reasonCode: 'SYNTH' }).level, 'A');
  assert.equal(mk('S0', null).level, 'REFUSED'); // class A alone, S0, no transition: nothing to answer with
});

test('JD-3 one B-H class is not enough: REFUSED with INSUFFICIENT_INPUT; the Owner statement never counts as input', () => {
  const w = world({ state: null, seed: false });
  H.writeExport(w.dirs, 'market_regime_cn.json', 'B', [{ name: 'market_regime_cn', value: 'REGIME_SYNTH_1' }]);
  const d = determineLevel(build(w.dirs, w.cfg, { question: '市场现在是什么状态，要不要买' }).pack);
  assert.equal(d.level, 'REFUSED');
  assert.equal(d.reason, 'INSUFFICIENT_INPUT');
});

test('JD-10 a class with no source or no file is MISSING with a reason and no fact; a condition with a null value is listed and not citable', () => {
  const w = world();
  const { pack } = build(w.dirs, w.cfg);
  for (const c of ['C', 'D', 'F', 'G', 'H', 'I']) { assert.equal(pack.classes[c].status, 'MISSING', c); assert.ok(pack.missing.some((m) => m.startsWith(`${c}:`)), c); }
  assert.equal(pack.facts.some((f) => ['C', 'D', 'F', 'G', 'H', 'I'].includes(f.class)), false);
  // file configured but absent
  const cfg = H.baseConfig({ sources: { ...H.baseConfig().sources, C: ['fomc.json'] } });
  assert.ok(build(w.dirs, cfg).pack.missing.includes('C:FILE_NOT_FOUND:fomc.json'));
  // an export that breaks the format is refused as a whole, by name
  fs.writeFileSync(path.join(w.dirs.exportDir, 'fomc.json'), '{"schema":"WRONG"}');
  assert.ok(build(w.dirs, cfg).pack.missing.some((m) => m.startsWith('C:EXPORT_INVALID:fomc.json')));
  // null condition value
  const state = H.stateDoc({ conditions: H.stateDoc().conditions.map((c) => (c.id === 'V2' ? { ...c, value: null, met: null } : c)), missing: ['V2'] });
  const w2 = world({ state });
  const p2 = build(w2.dirs, w2.cfg).pack;
  const f = p2.facts.find((x) => x.name === 'playbook_condition_v2');
  assert.equal(f.status, 'MISSING');
  assert.ok(p2.missing.includes('A:playbook_condition_v2'));
  assert.ok(p2.missing.includes('A:input:V2'));
});

test('an export fact name that is not a snake_case reading name is refused (it becomes readingsAvailable later)', () => {
  const w = world();
  H.writeExport(w.dirs, 'market_regime_cn.json', 'B', [{ name: 'Not A Reading', value: 'X' }]);
  assert.ok(build(w.dirs, w.cfg).pack.missing.some((m) => m.startsWith('B:EXPORT_INVALID:market_regime_cn.json')));
});
