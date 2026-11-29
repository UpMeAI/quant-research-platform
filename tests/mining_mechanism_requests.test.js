'use strict';
/**
 * F3 (RULING_LOOP_1130 section F3, plan-coord, sha256 3b1d44af): MECHANISM_REQUEST_V1 SELECT rows -> the mining space, by register id.
 * Shapes: the portfolio-desk producer's own output (PR #149, head 06c6dfdf), as skeletons (tests/fixtures/mechanism-requests/make-fixtures.desk.cjs):
 *   week-W47-v2: the real W47 inputs through the desk compile with the v3 switch ON (three rows, all routed to F4);
 *   week-W46-R1-v1: the real delivered schemaVersion 1 week;
 *   week-W47-{cn,us,crypto}-select: that week with one finding re-labelled, its row from the desk's own mechanismRequestOf (derived; the real W47 has no CN SELECT finding).
 *   M1 the real W47 week: three F4 rows are IGNORED (recorded with the desk's reason), nothing reaches the mining space; the same bytes twice add nothing.
 *   M2 the CN SELECT row: accepted, ids from the register in register order, readings as the desk computed them.
 *   M3 US and crypto: the desk routes them to F4 (ignored by name); a row that CLAIMS MINING_SPACE for a US / crypto finding, or names an id the readings cannot express, is refused by name.
 *   M4 an id the register does not hold refuses the whole week by name, whatever the row's route; nothing is written.
 *   M5 other refusals (shape, schema version, routes, decision point, non-SELECT id, readings) and the schemaVersion 1 week (NOT_APPLICABLE).
 *   M6 requestRound: a new round with no imported request records the fallback (the config's five ids) explicitly; with requests it freezes the register-backed ids in the manifest.
 *   M7 a round recorded before F3 (nine-key llm block) stays readable and keeps the config's ids; the manifest block is checked.
 *   M8 consumption: rows used by a round are not used twice; a revised week replaces the earlier import; the config file is byte-unchanged.
 *   M9 CLI: the import command.
 */
const { dataRoot } = require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const cleanEnv = require('./_clean_env');

const AUTH = 'TEST_F3_AUTHORITY';
process.env.QRP_PRODUCT_MILESTONE_AUTHORITY = AUTH;
const MR = require('../services/mining-rounds/mechanism-requests');
const runner = require('../services/mining-sandbox/round-runner');
const rounds = require('../services/mining-rounds');
const llm = require('../services/mining-sandbox/llm');
const mech = require('../services/research-mechanism-register');
const { read } = require('../packages/ledger');

const ROOT = path.join(__dirname, '..');
const FX = path.join(__dirname, 'fixtures', 'mechanism-requests');
const CLI = path.join(ROOT, 'services/mining-sandbox/round-runner/cli.js');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const bytesOf = (name) => fs.readFileSync(path.join(FX, name));
const week = (name) => JSON.parse(bytesOf(name).toString('utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const code = (re) => (e) => { assert.match(e.message, re); return true; }; // message = CODE:detail, so the name of the refused thing is asserted too
const freshData = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-f3-data-')); process.env.QRP_DATA_DIR = d; return d; };
const ledgerRows = () => read(path.join(process.env.QRP_DATA_DIR, 'research', 'mining_mechanism_requests.jsonl'));
const FIVE = ['SEL.XSEC.VALUE_YIELD', 'SEL.XSEC.LOW_TURNOVER', 'SEL.XSEC.REVERSAL', 'SEL.XSEC.LOW_VOLATILITY', 'SEL.XSEC.PRICE_VOLUME_CORR'];
const CN_ROW_ID = 'RLF-2026W47-14';
const rowOf = (w, id = CN_ROW_ID) => w.mechanismRequests.find((r) => r.findingId === id);
const record = (w, o = {}) => MR.recordWeek(Buffer.from(JSON.stringify(w)), { importedBy: AUTH, ...o });
const COV = Object.freeze({ min_names_per_day: 5 });
const open = (o = {}) => runner.requestRound({ generator: { mode: 'AI_MINED_LLM' }, openedAt: '2026-12-01T02:00:00Z', coverageFloor: COV, ...o });

test('M1 the real W47 week (schemaVersion 2): three F4 rows are ignored with the desk reasons, nothing is accepted; the same bytes imported twice add nothing', () => {
  freshData();
  const bytes = bytesOf('week-W47-v2.skeleton.json');
  const out = MR.recordWeek(bytes, { importedBy: AUTH });
  assert.deepEqual([out.state, out.accepted.length, out.written, out.duplicate], ['READ', 0, 3, false]);
  assert.deepEqual(out.ignored.map((i) => [i.finding_id, i.code]), [['RLF-2026W47-12', 'F4:DECISION_POINT_SIZE'], ['RLF-2026W47-14', 'F4:DECISION_POINT_SIZE'], ['RLF-2026W47-16', 'F4:DECISION_POINT_EXIT']]);
  const rows = ledgerRows();
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.outcome === 'IGNORED' && r.week_sha256 === sha(bytes) && r.week_id === '2026-W47' && r.register_sha256 === sha(fs.readFileSync(mech.FILE)) && /^[0-9a-f]{64}$/.test(r.record_hash)));
  const again = MR.recordWeek(bytes, { importedBy: AUTH });
  assert.deepEqual([again.written, again.duplicate], [0, true]);
  assert.equal(ledgerRows().length, 3);
  assert.deepEqual(MR.pendingRows(), []);
});

test('M2 a CN SELECT row: accepted; ids are the register\'s, in register order; readings as the producer computed them; nothing but facts is stored', () => {
  freshData();
  const w = week('week-W47-cn-select.skeleton.json');
  const r = rowOf(w);
  assert.deepEqual([r.decisionPoint, r.routedTo, r.registeredMechanismIds], ['SELECT', 'MINING_SPACE', FIVE]);
  const out = record(w);
  assert.deepEqual([out.accepted.length, out.ignored.length, out.written], [1, 2, 3]);
  assert.deepEqual(out.accepted[0].mechanism_ids, FIVE);
  assert.deepEqual([...out.accepted[0].readings_available].sort(), [...r.readingsAvailable].sort());
  const acc = ledgerRows().filter((x) => x.outcome === 'ACCEPTED');
  assert.equal(acc.length, 1);
  assert.deepEqual(acc[0].evidence_refs, r.evidenceRefs);
  assert.deepEqual(Object.keys(acc[0]).sort(), ['code', 'evidence_refs', 'expressibility_sha256', 'finding_id', 'imported_at', 'imported_by', 'ledger_id', 'mechanism_ids', 'outcome', 'readings_available',
    'record_hash', 'register_sha256', 'schema', 'week_hash', 'week_id', 'week_revision', 'week_sha256']);
  assert.equal(MR.pendingRows().length, 1);
  // the stored ids are register ids of the register's SELECT layer
  for (const id of acc[0].mechanism_ids) assert.ok(mech.isRegistered(id));
});

test('M3 US and crypto: ignored by name when the desk routes them to F4; a row that claims MINING_SPACE for them, or names an id the readings cannot express, is refused by name', () => {
  freshData();
  for (const [name, market] of [['week-W47-us-select.skeleton.json', 'US'], ['week-W47-crypto-select.skeleton.json', 'CRYPTO']]) {
    const w = week(name);
    const r = rowOf(w);
    assert.deepEqual([r.routedTo, r.routeReason], ['F4', `F4:MARKET_${market}_NOT_IN_MINING_SPACE`]);
    const out = MR.importWeek(w);
    assert.equal(out.accepted.length, 0);
    assert.ok(out.ignored.some((i) => i.finding_id === CN_ROW_ID && i.code === `F4:MARKET_${market}_NOT_IN_MINING_SPACE`), `${market} row ignored by name`);
    // the producer's claim is not trusted: the same row forced to MINING_SPACE
    const forged = clone(w);
    Object.assign(rowOf(forged), { routedTo: 'MINING_SPACE', routeReason: 'MINING_SPACE:ALL_MECHANISMS_EXPRESSIBLE' });
    assert.throws(() => MR.importWeek(forged), code(new RegExp(`MECH_REQ_MARKET_NOT_CN_A:${CN_ROW_ID}:${market}`)));
  }
  // a CN finding whose ids are the US / crypto register ids (SEL.SECTOR_RS.RANK, SEL.UNIVERSE.NON_MAJOR_SCOPE): the readings cannot express them
  for (const id of ['SEL.SECTOR_RS.RANK', 'SEL.UNIVERSE.NON_MAJOR_SCOPE', 'SEL.MAINLINE.UNIT_DEFINITION']) {
    assert.ok(mech.isRegistered(id), id);
    const w = week('week-W47-cn-select.skeleton.json');
    Object.assign(rowOf(w), { registeredMechanismIds: [FIVE[0], id] });
    assert.throws(() => MR.importWeek(w), code(new RegExp(`MECH_REQ_NOT_EXPRESSIBLE_IN_MINING_SPACE:${CN_ROW_ID}:${id.replace(/\./g, '\\.')}`)));
  }
  assert.equal(fs.existsSync(path.join(process.env.QRP_DATA_DIR, 'research', 'mining_mechanism_requests.jsonl')), false, 'importWeek is pure: nothing written by any refusal');
});

test('M4 an id the register does not hold refuses the whole week by name, whatever the row\'s route; nothing is written', () => {
  freshData();
  const mineRow = week('week-W47-cn-select.skeleton.json');
  rowOf(mineRow).registeredMechanismIds = [...FIVE, 'SEL.XSEC.NO_SUCH_FACTOR'];
  assert.throws(() => record(mineRow), code(/MECH_REQ_UNKNOWN_MECHANISM_ID:SEL\.XSEC\.NO_SUCH_FACTOR$/));
  const f4Row = week('week-W47-v2.skeleton.json');
  rowOf(f4Row, 'RLF-2026W47-16').registeredMechanismIds.push('SEL.EXIT.NOT_REGISTERED', 'RISK.NOPE.X');
  assert.throws(() => record(f4Row), code(/MECH_REQ_UNKNOWN_MECHANISM_ID:SEL\.EXIT\.NOT_REGISTERED,RISK\.NOPE\.X$/), 'an F4 row with an unknown id still refuses the week: the producer map is out of step with the register');
  assert.equal(fs.existsSync(path.join(process.env.QRP_DATA_DIR, 'research', 'mining_mechanism_requests.jsonl')), false, 'nothing written');
});

test('M5 other refusals by name; the schemaVersion 1 week has no rows (NOT_APPLICABLE, one NO_ROWS record)', () => {
  freshData();
  const cn = () => week('week-W47-cn-select.skeleton.json');
  let w = cn(); rowOf(w).extra = 1;
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_ROW_INVALID:mechanismRequests\[\d\]:keys extra=\[extra\]/));
  w = cn(); delete rowOf(w).readingsAvailable;
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_ROW_INVALID:.*missing=\[readingsAvailable\]/));
  w = cn(); w.schemaVersion = 3;
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_WEEK_SCHEMA_VERSION:3/));
  w = cn(); w.routes = 'REVIEW_LOOP_DEFAULT_ROUTES@v2';
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_WEEK_INVALID:routes REVIEW_LOOP_DEFAULT_ROUTES@v2/));
  w = cn(); Object.assign(rowOf(w), { decisionPoint: 'SIZE' });
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_DECISION_POINT_NOT_SELECT:RLF-2026W47-14:SIZE/));
  w = cn(); Object.assign(rowOf(w), { registeredMechanismIds: ['SEL.EXIT.NO_PROGRESS_EXIT'], readingsAvailable: [] });
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_ID_NOT_A_SELECT_MECHANISM:RLF-2026W47-14:SEL\.EXIT\.NO_PROGRESS_EXIT/));
  w = cn(); rowOf(w).registeredMechanismIds = [];
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_NO_MECHANISM_ID:RLF-2026W47-14/));
  w = cn(); rowOf(w).readingsAvailable = ['close_hfq'];
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_READINGS_MISMATCH:RLF-2026W47-14/));
  w = cn(); w.findings = w.findings.filter((f) => f.findingId !== CN_ROW_ID);
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_FINDING_NOT_IN_WEEK:RLF-2026W47-14/));
  w = cn(); w.mechanismRequests.push(clone(rowOf(w)));
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_ROW_INVALID:duplicate finding RLF-2026W47-14/));
  w = cn(); rowOf(w).week = '2026-W46';
  assert.throws(() => MR.importWeek(w), code(/MECH_REQ_ROW_INVALID/));
  // the real delivered schemaVersion 1 week
  const v1 = week('week-W46-R1-v1.skeleton.json');
  assert.equal(v1.schemaVersion, 1);
  const out = MR.importWeek(v1);
  assert.deepEqual([out.state, out.reason, out.accepted, out.ignored], ['NOT_APPLICABLE', 'SCHEMA_VERSION_1_HAS_NO_MECHANISM_REQUESTS', [], []]);
  const rec = record(v1);
  assert.deepEqual([rec.written, ledgerRows().map((x) => x.outcome)], [1, ['NO_ROWS']]);
  assert.throws(() => MR.importWeek({ ...v1, mechanismRequests: [] }), code(/MECH_REQ_WEEK_INVALID:schemaVersion 1 carries mechanismRequests/));
});

test('M6 a new round: no imported request -> the config\'s five ids and an explicit FALLBACK record; with an imported request -> the register ids, frozen in the manifest', () => {
  freshData();
  const { config } = llm.loadConfig();
  const r0 = open();
  const src0 = r0.generator.llm.mechanism_source;
  assert.deepEqual([src0.kind, src0.reason, src0.ids, src0.request_hashes], ['FALLBACK_CONFIG_PROMPT_IDS', 'NO_IMPORTED_REQUESTS', config.prompt.mechanisms.ids, []]);
  assert.deepEqual(src0.ids, FIVE);
  assert.equal(src0.register_sha256, sha(fs.readFileSync(mech.FILE)));
  assert.deepEqual(runner.internals.llmMechanisms(config, rounds.roundHead(r0.round_id)).map((m) => m.mechanism_id), FIVE);
  // a subset request set: two of the five (rows with two ids, the readings of exactly those)
  freshData();
  const w = week('week-W47-cn-select.skeleton.json');
  Object.assign(rowOf(w), { registeredMechanismIds: ['SEL.XSEC.VALUE_YIELD', 'SEL.XSEC.REVERSAL'], readingsAvailable: ['close_hfq', 'ret_1d', 'pe_ttm', 'pb', 'ps_ttm', 'dv_ttm'] });
  record(w);
  const r1 = open();
  const src = r1.generator.llm.mechanism_source;
  assert.deepEqual([src.kind, src.reason, src.ids], ['IMPORTED_REQUESTS', null, ['SEL.XSEC.VALUE_YIELD', 'SEL.XSEC.REVERSAL']]);
  assert.deepEqual(src.request_hashes, ledgerRows().filter((x) => x.outcome === 'ACCEPTED').map((x) => x.record_hash));
  assert.deepEqual(runner.internals.llmMechanisms(config, rounds.roundHead(r1.round_id)).map((m) => m.mechanism_id), ['SEL.XSEC.VALUE_YIELD', 'SEL.XSEC.REVERSAL']);
  assert.deepEqual(r1.generator.llm.config_sha256, llm.loadConfig().sha256, 'the config sha in the manifest is unchanged');
  // not mining-space expressible any more at the time of use (the expressibility file moved): refused, not dropped silently
  freshData();
  record(w);
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/mining_mechanism_expressibility.v1.json'), 'utf8'));
  delete raw.expressible['SEL.XSEC.REVERSAL'];
  MR.withExpressibility(Buffer.from(JSON.stringify(raw)), () => assert.throws(() => open(), code(/MECH_REQ_NOT_EXPRESSIBLE_IN_MINING_SPACE:SEL\.XSEC\.REVERSAL/)));
});

test('M7 a round recorded before F3 (nine-key llm block, no mechanism_source) stays readable and keeps the config\'s ids; the new block is checked; GP rounds are untouched', () => {
  freshData();
  const { config } = llm.loadConfig();
  const ok = open().generator.llm;
  freshData();
  const { mechanism_source: _s, ...legacy } = ok;
  assert.equal(Object.keys(legacy).length, 9);
  const base = { market: 'CN_A', space: { space_ref: 'S', sha256: 'a'.repeat(64), freeze: { path: 'p', sha256: 'b'.repeat(64) } }, holding_periods: [5], holdout: { from: '2026-10-19', to: '2026-12-31' },
    openedAt: '2026-12-01T02:00:00Z', rulings: [{ path: runner.FROZEN_INPUTS.ruling_r1.coordinator_path, sha256: runner.FROZEN_INPUTS.ruling_r1.sha256 }],
    selection_rule: JSON.parse(JSON.stringify(require('../services/mining-sandbox/round-runner/selector').RULE)) };
  const openRaw = (llmBlock) => rounds.openRound({ ...base, generator: { mode: 'AI_MINED_LLM', model: 'm', model_knowledge_cutoff: '2026-08-13', llm: llmBlock } });
  const old = openRaw(legacy);
  assert.equal('mechanism_source' in old.generator.llm, false);
  assert.deepEqual(runner.internals.llmMechanisms(config, rounds.roundHead(old.round_id)).map((m) => m.mechanism_id), FIVE, 'the old round reads the config ids');
  assert.deepEqual(runner.internals.llmMechanisms(config).map((m) => m.mechanism_id), FIVE, 'and with no round at all');
  for (const bad of [{ ...ok, other_key: 1 }, { ...ok, mechanism_source: { ...ok.mechanism_source, kind: 'MADE_UP' } }, { ...ok, mechanism_source: { ...ok.mechanism_source, ids: [] } },
    { ...ok, mechanism_source: { ...ok.mechanism_source, request_hashes: ['x'] } }, { ...ok, mechanism_source: { ...ok.mechanism_source, reason: null } }, { ...ok, mechanism_source: { kind: 'IMPORTED_REQUESTS' } }]) {
    freshData();
    assert.throws(() => openRaw(bad), code(/MINE_ROUND_GENERATOR_INVALID/), JSON.stringify(bad).slice(0, 120));
  }
  freshData();
  assert.equal(openRaw(ok).generator.llm.mechanism_source.kind, 'FALLBACK_CONFIG_PROMPT_IDS');
  const gp = runner.requestRound({ generator: { mode: 'AI_MINED_GP', gp_seed: 3 }, openedAt: '2026-12-01T02:00:00Z' });
  assert.deepEqual(Object.keys(gp.generator).sort(), ['gp_seed', 'mode', 'model', 'model_knowledge_cutoff'], 'GP manifest unchanged');
  // a recorded round whose source names an id the register no longer holds: generation refuses (CONFIG_INVALID), it does not run on a smaller set
  const forged = clone(old); forged.generator.llm.mechanism_source = { ...ok.mechanism_source, ids: ['SEL.XSEC.GONE'] };
  assert.throws(() => runner.internals.llmMechanisms(config, forged), code(/CONFIG_INVALID/));
});

test('M8 rows used by a round are not used twice (the next round records the fallback); a revised week replaces its earlier import; config/mining_llm_generator.v1.json is byte-unchanged', () => {
  freshData();
  const w = week('week-W47-cn-select.skeleton.json');
  record(w);
  const r1 = open();
  assert.equal(r1.generator.llm.mechanism_source.kind, 'IMPORTED_REQUESTS');
  assert.deepEqual(MR.pendingRows(), [], 'used by r1');
  const r2 = open({ openedAt: '2026-12-02T02:00:00Z' });
  assert.deepEqual([r2.generator.llm.mechanism_source.kind, r2.generator.llm.mechanism_source.reason], ['FALLBACK_CONFIG_PROMPT_IDS', 'NO_IMPORTED_REQUESTS']);
  // a revision: the same week id, other bytes (R1): only the later import is pending
  freshData();
  record(w);
  const rev = clone(w); rev.revision = 1; rev.hash = 'f'.repeat(64);
  Object.assign(rowOf(rev), { registeredMechanismIds: ['SEL.XSEC.LOW_TURNOVER'], readingsAvailable: ['amount', 'turnover_f'] });
  record(rev);
  assert.deepEqual(MR.pendingRows().map((x) => x.mechanism_ids), [['SEL.XSEC.LOW_TURNOVER']]);
  assert.deepEqual(open().generator.llm.mechanism_source.ids, ['SEL.XSEC.LOW_TURNOVER']);
  // the config is untouched, so every earlier round's recorded sha still matches
  assert.ok(sha(fs.readFileSync(path.join(ROOT, 'config/mining_llm_generator.v1.json'))).startsWith('7068b181'), 'config sha256 unchanged (7068b181...)');
  const x = MR.loadExpressibility();
  assert.deepEqual(Object.keys(x.config.expressible), llm.loadConfig().config.prompt.mechanisms.ids, 'the expressible set is exactly the five the config names');
});

test('M9 CLI mechanism-requests: imports one week file into the out dir\'s ledger; an unknown id exits 2 by name and writes nothing; the same file again is a duplicate', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-f3-cli-'));
  const env = { ...cleanEnv(), QRP_DATA_DIR: path.join(out, 'qrp-data'), QRP_PRODUCT_MILESTONE_AUTHORITY: AUTH };
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-f3-week-')), 'week.json');
  fs.copyFileSync(path.join(FX, 'week-W47-cn-select.skeleton.json'), f);
  const run = (file) => spawnSync(process.execPath, [CLI, 'mechanism-requests', '--out', out, '--week', file], { env, encoding: 'utf8' });
  const a = run(f);
  assert.equal(a.status, 0, a.stderr);
  const o = JSON.parse(a.stdout);
  assert.deepEqual([o.command, o.week_id, o.written, o.duplicate, o.accepted.map((x) => x.finding_id), o.accepted[0].mechanism_ids], ['mechanism-requests', '2026-W47', 3, false, [CN_ROW_ID], FIVE]);
  assert.deepEqual(JSON.parse(run(f).stdout).duplicate, true);
  const bad = week('week-W47-cn-select.skeleton.json'); rowOf(bad).registeredMechanismIds.push('SEL.XSEC.NO_SUCH_FACTOR');
  const g = path.join(path.dirname(f), 'bad.json'); fs.writeFileSync(g, JSON.stringify(bad));
  const b = run(g);
  assert.equal(b.status, 2);
  assert.match(JSON.parse(b.stderr).error, /MECH_REQ_UNKNOWN_MECHANISM_ID/);
  assert.equal(read(path.join(out, 'qrp-data', 'research', 'mining_mechanism_requests.jsonl')).length, 3);
  const c = spawnSync(process.execPath, [CLI, 'mechanism-requests', '--out', out], { env, encoding: 'utf8' });
  assert.equal(c.status, 2); assert.match(JSON.parse(c.stderr).error, /MINE_RUNNER_OPTION_REQUIRED/);
});
