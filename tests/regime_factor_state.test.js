'use strict';

/**
 * R-REGIME-FACTOR-1 P1 slice 1 (brief c30a8ea6; signed REGIME_FACTOR_SWITCHING_V1 b3e3192a Part II §2, §5 P1; rulings
 * CENSUS_RULINGS_PC_20261130 62d34cf1 incl. Addendum 1). Runs on Linux only: V6 is read from a git dir at a pinned sha
 * (QRP_RF1_V6_GIT_DIR, default the Linux CI bare repo). No database is opened; the DB readers get stub pools.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const S = require('../services/regime-factor-state');
const { assertColumns, assertReadOnly, makePool } = require('../services/regime-factor-state/db-source');

const V6_SHA = 'f18d13aa64392c0d0127f73a6adf8318263afff1';
const V6_GIT_DIR = process.env.QRP_RF1_V6_GIT_DIR || '/srv/v6-prod/ci/git/Ashare-V6.git';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rf1-p1s1-'));

let cached;
function v6bundle() {
  if (!cached) {
    const staged = S.stageV6({ gitDir: V6_GIT_DIR, sha: V6_SHA, destRoot: path.join(tmp(), 'stage') });
    cached = { staged, v6: S.loadV6(staged.root), info: { sha: staged.sha, treeShas: staged.treeShas, filesRead: S.filesRead(staged.root) } };
  }
  return cached;
}

// ---- synthetic market -------------------------------------------------------------------------------------------------
function weekdays(start, n) {
  const out = [];
  const d = new Date(`${start}T00:00:00Z`);
  while (out.length < n) { if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}
function rng(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; }; }
function rows(date, n, declineShare, seed) {
  const u = rng(seed);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const r = i < Math.floor(n * declineShare) ? -(0.025 + u() * 0.01) : (declineShare > 0 ? u() * 0.004 : (u() - 0.5) * 0.04);
    out.push({ security_id: `S${i}`, trade_date: date, close: 10 * (1 + r), previous_close: 10, quality_state: 'READY' });
  }
  return out;
}
const STRESS = new Set([22, 23, 24]);
/** i < 12: 3000 names of 3100 listed (era disjunct); from 12: 4200 of 4300 (deployed floor). */
function market(start, count) {
  const dates = weekdays(start, count);
  const master = [...Array.from({ length: 3100 }, () => ({ listing_date: '2000-01-01', delisting_date: null })),
    ...Array.from({ length: 1200 }, () => ({ listing_date: dates[12], delisting_date: null }))];
  const rowsByDate = new Map(dates.map((d, i) => [d, rows(d, i < 12 ? 3000 : 4200, STRESS.has(i) ? 0.95 : 0, 1000 + i)]));
  return { dates, master, rowsByDate };
}
function readyBlock(date) {
  return { schemaVersion: 'MARKET_STATE_V5_PORT_V1', businessDate: date, status: 'READY', missing: [], timing: {}, structure: { raw: 'NEUTRAL_STRUCTURE' },
    pulse: null, regime6: null, reconciled: null, state: { state: 'NORMAL', selectionStance: 'BALANCED' }, rawProjection: 'NEUTRAL', ceilingRaw: 0.6,
    entryClauses: { TIMING_REGIME: true, MARKET_STATE: true, BEAR_STRUCTURE: true, REGIME6: true, BLOWOFF_HIGH: true }, excluded: [], reproducedQuirks: [] };
}
const stubBlockFor = (gapsUntilIndex = 0, dates = []) => (date) => ({ block: readyBlock(date), gaps: dates.indexOf(date) < gapsUntilIndex ? ['valuation_div'] : [] });

function summariesFor(v6, m, upTo = m.dates.length) {
  const dates = m.dates.slice(0, upTo);
  const rowsAll = dates.flatMap((d) => m.rowsByDate.get(d));
  return new Map(S.summarizeChunk(v6, { rows: rowsAll, master: m.master }).map((s) => [s.tradeDate, s]));
}
function chains(v6, m, upTo, gapsUntil = 0) {
  const dates = m.dates.slice(0, upTo);
  const summaries = summariesFor(v6, m, upTo);
  const blocks = S.foldBlocks({ dates, blockFor: stubBlockFor(gapsUntil, m.dates) });
  const derived = S.deriveDates({ dates, summaries, floor: S.DEPLOYED_FLOOR, inputFirstDates: {} });
  const signed = S.replayChain({ v6, chain: 'signed', dates, from: dates[0], summaries, blocks });
  const era = S.replayChain({ v6, chain: 'era', dates, from: dates[0], summaries, blocks, r4Until: derived.signedStart });
  return { dates, summaries, blocks, derived, signed, era };
}
const json = (x) => JSON.stringify(x);

// ---- V6 read only through git at the pinned sha ------------------------------------------------------------------------
test('V6 stage: pinned sha only, tree shas and the files read are recorded, the floor record is the signed one', () => {
  const { v6, info, staged } = v6bundle();
  assert.equal(info.sha, V6_SHA);
  assert.match(info.treeShas.src, /^[0-9a-f]{40}$/);
  assert.match(info.treeShas.config, /^[0-9a-f]{40}$/);
  assert.equal(info.filesRead.length, S.V6_FILES_READ.length);
  assert.ok(info.filesRead.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
  assert.equal(v6.floorRecord.version, 'v5-systemic-stress-floor');
  assert.equal(v6.floorRecord.payload.systemicStressPersistence.sessionsBelow, 2);
  assert.equal(v6.eraDefaults.minimumUniverse, S.DEPLOYED_FLOOR);
  assert.ok(fs.existsSync(path.join(staged.root, '.STAGED.json')));
  assert.throws(() => new (require(path.join(staged.root, 'node_modules/pg')).Pool)(), /RF1_STAGE_PG_STUB/); // V6 code cannot open its own connection
  assert.throws(() => S.stageV6({ gitDir: V6_GIT_DIR, sha: 'main', destRoot: tmp() }), /V6_SHA_INVALID/);
  assert.throws(() => S.stageV6({ gitDir: V6_GIT_DIR, sha: '0'.repeat(40), destRoot: tmp() }), /V6_GIT_FAILED/);
});

// ---- summaries: one session depends on its own rows only (PIT) ---------------------------------------------------------
test('PIT, stage A: appending later sessions leaves every earlier summary byte-identical', () => {
  const { v6 } = v6bundle();
  const m = market('2021-03-01', 30);
  const short = summariesFor(v6, m, 20);
  const long = summariesFor(v6, m, 30);
  for (const [d, s] of short) assert.equal(json(long.get(d)), json(s), d);
  assert.equal(short.size, 20);
});

test('the assembled observation equals V6 buildMarketObservation on the same rows (signed floor)', () => {
  const { v6, staged } = v6bundle();
  const m = market('2021-03-01', 30);
  const cfg = require(path.join(staged.root, 'src/kernel/config/research-configuration.js'));
  const liquidity = cfg.resolveEffectiveRawConfiguration({ key: 'MARKET_LIQUIDITY_COMPONENT', businessDate: v6.floorRecord.effectiveFrom, requestedUse: 'SHADOW' }).record;
  const { buildMarketObservation } = require(path.join(staged.root, 'src/book-allocation/market-observation.js'));
  const summaries = summariesFor(v6, m);
  for (const index of [14, 15, 23, 29]) {
    const date = m.dates[index];
    const direct = buildMarketObservation({ businessDate: date, decisionCutoff: `${date}T10:30:00.000Z`, rows: m.rowsByDate.get(date),
      history: [1, 2].map((k) => ({ tradeDate: m.dates[index - k], rows: m.rowsByDate.get(m.dates[index - k]) })),
      records: { MARKET_CORRELATION_COMPONENT: v6.correlationRecord, MARKET_LIQUIDITY_COMPONENT: liquidity } });
    const mine = S.observationFor({ summaries, dates: m.dates, index, chain: 'signed' });
    const pick = (o) => ({ valueState: o.valueState, breadth: o.breadth, universeCount: o.universeCount, corr: [o.correlation.valueState, o.correlation.coMovementRatio],
      prior: o.priorSessions.map((p) => [p.tradeDate, p.breadth, p.breadthState, p.coMovementRatio, p.correlationState]) });
    assert.equal(json(pick(mine)), json(pick(direct)), date);
  }
});

// ---- the chains --------------------------------------------------------------------------------------------------------
test('dates are derived from the data, not written in code: the same shape on a shifted calendar gives the same positions', () => {
  const { v6 } = v6bundle();
  const a = chains(v6, market('2021-03-01', 36), 36);
  const b = chains(v6, market('2018-07-02', 36), 36);
  assert.equal(a.derived.firstFloorDate, a.dates[12]);
  assert.equal(a.derived.signedStart, a.dates[16]); // the fifth contiguous session, the first counted
  assert.equal(b.derived.firstFloorDate, b.dates[12]);
  assert.equal(b.derived.signedStart, b.dates[16]);
  const none = S.deriveDates({ dates: a.dates, summaries: new Map(), floor: S.DEPLOYED_FLOOR, inputFirstDates: { x: '2014-02-21', y: '2013-05-07', z: null } });
  assert.equal(none.firstFloorDate, null);
  assert.equal(none.signedStart, null);
  assert.equal(none.bindingInputStart, '2014-02-21'); // latest of the inputs' first dates
  for (const f of ['run.js', 'observations.js', 'control-state.js', 'db-source.js']) {
    const code = fs.readFileSync(path.join(__dirname, '../services/regime-factor-state', f), 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(code, /\b(19|20)\d\d-\d\d-\d\d\b/, `${f} must not hard-code a date`);
  }
});

test('signed chain is UNKNOWN below the deployed floor; ERA chain is READY there (R1)', () => {
  const { v6 } = v6bundle();
  const c = chains(v6, market('2021-03-01', 36), 36);
  assert.ok(c.signed.slice(0, 12).every((r) => r.status === 'UNKNOWN' && r.regimeState === null));
  assert.ok(c.signed.slice(12).every((r) => r.status === 'READY'));
  assert.ok(c.era.slice(0, 12).every((r) => r.status === 'READY' && r.gate.via === 'ERA_RATIO'));
  assert.ok(c.era.slice(12).every((r) => r.gate.via === 'DEPLOYED_FLOOR'));
});

test('the stress predicate fires through the correlation arm only; the FX arm is recorded unavailable on every day (R2)', () => {
  const { v6 } = v6bundle();
  const c = chains(v6, market('2021-03-01', 36), 36);
  const stress = c.signed.filter((r) => r.regimeState === 'SYSTEMIC_STRESS');
  assert.ok(stress.length >= 1, 'stress days expected');
  for (const r of [...c.signed, ...c.era].filter((x) => x.stress)) {
    const fx = r.stress.arms.find((a) => a.armId === 'FX_DEPRECIATION_SHOCK');
    assert.ok(fx && fx.available === false && fx.satisfied === false, r.date);
  }
  const fired = c.signed.filter((r) => r.stress && r.stress.candidate && r.stress.persistent && r.stress.corroborated);
  assert.ok(fired.length >= 1, 'the predicate itself must fire');
  assert.ok(fired.every((r) => r.regimeState === 'SYSTEMIC_STRESS' && r.stress.arms.find((a) => a.armId === 'CORRELATION_COMOVEMENT').satisfied));
  assert.ok(fired.every((r) => r.stress.arms.filter((a) => a.satisfied).length === 1), 'correlation is the only witness');
  assert.ok(stress.every((r) => r.riskScaleK === 0.3 && r.grossExposureCap > 0), 'the signed floor applies');
});

test('the signed chain equals an independent loop over V6 buildMarketRiskRegimeFact on V6 buildMarketObservation output', () => {
  const { v6, staged } = v6bundle();
  const m = market('2021-03-01', 36);
  const cfg = require(path.join(staged.root, 'src/kernel/config/research-configuration.js'));
  const liquidity = cfg.resolveEffectiveRawConfiguration({ key: 'MARKET_LIQUIDITY_COMPONENT', businessDate: v6.floorRecord.effectiveFrom, requestedUse: 'SHADOW' }).record;
  const { buildMarketObservation } = require(path.join(staged.root, 'src/book-allocation/market-observation.js'));
  const c = chains(v6, m, 36);
  const facts = [];
  m.dates.forEach((date, index) => {
    const decisionCutoff = S.runCutoff(date);
    const observation = buildMarketObservation({ businessDate: date, decisionCutoff, rows: m.rowsByDate.get(date),
      history: [1, 2].filter((k) => index - k >= 0).map((k) => ({ tradeDate: m.dates[index - k], rows: m.rowsByDate.get(m.dates[index - k]) })),
      records: { MARKET_CORRELATION_COMPONENT: v6.correlationRecord, MARKET_LIQUIDITY_COMPONENT: liquidity } });
    const history = facts.slice(0, 25);
    const fact = v6.buildMarketRiskRegimeFact({ businessDate: date, decisionCutoff, configurationResolution: { status: 'READY', record: v6.floorRecord },
      componentStates: {}, observation, regimeHistory: history.filter((f) => f.status === 'READY'), v5History: history, marketStateV5: readyBlock(date),
      systemicStressFloorMode: S.FLOOR_MODE });
    facts.unshift({ businessDate: date, status: fact.status, regimeState: fact.regimeState, rawRegimeState: fact.rawRegimeState,
      grossExposureCap: fact.grossExposureCap, indexBookExposureCeiling: fact.indexBookExposureCeiling,
      newLongEntryAllowedRaw: fact.newLongEntryAllowedRaw, ceilingAdopted: fact.marketStateV5.projection.ceilingAdopted, ceilingRaw: fact.marketStateV5.projection.ceilingRaw });
    const mine = c.signed[index];
    assert.equal(json([mine.status, mine.regimeState, mine.rawRegimeState, mine.grossExposureCap]), json([fact.status, fact.regimeState, fact.rawRegimeState, fact.grossExposureCap]), date);
  });
});

test('R1 pin: from the signed start the spliced stress_floor state is the signed chain, byte for byte; before it, the ERA chain', () => {
  const { v6 } = v6bundle();
  const c = chains(v6, market('2021-03-01', 36), 36);
  const { rows, chainDiffAfterSignedStart } = S.spliceStressFloor({ signedRows: c.signed, eraRows: c.era, signedStart: c.derived.signedStart });
  const strip = ({ source, ...rest }) => rest; // eslint-disable-line no-unused-vars
  rows.forEach((r, i) => {
    if (c.dates[i] >= c.derived.signedStart) { assert.equal(r.source, 'SIGNED_FLOOR'); assert.equal(json(strip(r)), json(c.signed[i]), c.dates[i]); }
    else { assert.equal(r.source, 'ERA_EXTENSION'); assert.equal(json(strip(r)), json(c.era[i]), c.dates[i]); }
  });
  assert.ok(Array.isArray(chainDiffAfterSignedStart)); // differences after the start are reported, not hidden
  const never = S.spliceStressFloor({ signedRows: c.signed, eraRows: c.era, signedStart: null });
  assert.ok(never.rows.every((r) => r.source === 'ERA_EXTENSION'));
});

test('R4: a missing structure component is UNKNOWN, never zero, before the signed start; the signed chain is not altered', () => {
  const { v6 } = v6bundle();
  const m = market('2021-03-01', 36);
  const gapped = chains(v6, m, 36, 10); // components missing on sessions 0..9
  const clean = chains(v6, m, 36, 0);
  assert.ok(gapped.era.slice(0, 10).every((r) => r.status === 'UNKNOWN' && r.r4Forced && r.structureComponentsMissing[0] === 'valuation_div'));
  assert.ok(gapped.era.slice(0, 10).every((r) => r.blockMissing.includes('STRUCTURE_COMPONENT_UNKNOWN:valuation_div') === false)); // the recorded block is the original
  assert.ok(clean.era.slice(0, 10).every((r) => r.status === 'READY'));
  assert.equal(json(gapped.signed), json(clean.signed.map((r, i) => (i < 10 ? { ...r, structureComponentsMissing: ['valuation_div'] } : r))));
  const late = chains(v6, m, 36, 30); // gaps after the signed start (index 16): nothing is forced there
  assert.ok(late.era.slice(16).every((r) => r.r4Forced === false));
});

test('structureGaps names the components V6 would zero-fill, using V6 score functions', () => {
  const { v6 } = v6bundle();
  const full = { breadth: { index_chg: 0.5, limit_up_count: 30, median_stock_chg: 0.2, advance_decline_ratio: 0.6 }, dispersion: null, concentration: null, cybPePct: null, shPePct: null };
  const gaps = S.structureGaps(v6, { inputs: full });
  assert.ok(gaps.includes('valuation_div'));
  assert.deepEqual(S.structureGaps(v6, null), []);
  assert.deepEqual(S.structureGaps(v6, {}), []);
});

test('PIT, stage B: appending future sessions leaves the output for every earlier day byte-identical (both chains, both states)', () => {
  const { v6 } = v6bundle();
  const m = market('2021-03-01', 40);
  const short = chains(v6, m, 28);
  const long = chains(v6, m, 40);
  for (const key of ['signed', 'era']) assert.equal(json(long[key].slice(0, 28)), json(short[key]), key);
  const changed = market('2021-03-01', 40);
  for (const d of changed.dates.slice(28)) changed.rowsByDate.set(d, rows(d, 4200, 0.95, 77)); // different future
  const other = chains(v6, changed, 40);
  assert.equal(json(other.signed.slice(0, 28)), json(short.signed));
  assert.equal(json(other.era.slice(0, 28)), json(short.era));
  const a = S.controlStateSeries({ sessions: weekdays('2019-01-01', 300), bars: controlBars(weekdays('2019-01-01', 300), 300, 5) });
  const b = S.controlStateSeries({ sessions: weekdays('2019-01-01', 300).slice(0, 280), bars: controlBars(weekdays('2019-01-01', 300), 300, 5).slice(0, 280) });
  assert.equal(json(a.slice(0, 279)), json(b.slice(0, 279))); // the last row's appliesFrom needs the next session
});

// ---- price-only control state: CONTROL_STATE_V1_FREEZE_1 (5458206a) + NOTE_1 (000985.CSI) ----------------------------------
function controlBars(dates, n, seed, path_ = (i) => 100 + i * 0.1) {
  const u = rng(seed);
  return dates.slice(0, n).map((date, i) => ({ date, close: path_(i) + u() }));
}
const barsOf = (sessions, f) => sessions.map((date, i) => ({ date, close: f(i) }));
const FREEZE_SHA = '5458206a2d2e52c8258854297518b31e28b39b0fe42bb0b74a80dda21e0e5bc0';
const NOTE_SHA = 'bce1688c8fb6c3de8f3d9a788e85ede00ed7176bb5be22a07e4a537a14ed5386';
const NOTE2_SHA = '9e0667cd435fa71954b95e2d49521b76983af0aacf9a40372e7424ae39d35d42';test('control state UP: close above MA200 and MA50 above MA200', () => {
  const sessions = weekdays('2019-01-01', 300);
  const r = S.controlStateSeries({ sessions, bars: barsOf(sessions, (i) => 100 + i * 0.5) });
  assert.equal(r[299].state, 'UP');
  assert.equal(r[199].state, 'UP');
});
test('control state DOWN: close below MA200 and MA50 below MA200', () => {
  const sessions = weekdays('2019-01-01', 300);
  const r = S.controlStateSeries({ sessions, bars: barsOf(sessions, (i) => 300 - i * 0.5) });
  assert.equal(r[299].state, 'DOWN');
});
test('control state MIXED: every other case (close below MA200 while MA50 is above it)', () => {
  const sessions = weekdays('2019-01-01', 300);
  const r = S.controlStateSeries({ sessions, bars: barsOf(sessions, (i) => (i < 297 ? 100 + i : 50)) });
  assert.equal(r[299].state, 'MIXED');
  const flat = S.controlStateSeries({ sessions, bars: barsOf(sessions, () => 100) });
  assert.equal(flat[299].state, 'MIXED'); // equality is neither UP nor DOWN
});
test('control state UNKNOWN: fewer than 200 sessions, or the close missing on D; nothing is filled', () => {
  const sessions = weekdays('2019-01-01', 300);
  const r = S.controlStateSeries({ sessions, bars: barsOf(sessions, (i) => 100 + i * 0.5) });
  assert.ok(r.slice(0, 199).every((x) => x.state === null && x.reason === 'SESSIONS_INSUFFICIENT'));
  const holed = barsOf(sessions, (i) => 100 + i * 0.5).filter((b, i) => i !== 250);
  const h = S.controlStateSeries({ sessions, bars: holed });
  assert.equal(h[250].state, null);
  assert.equal(h[250].reason, 'CLOSE_MISSING');
  assert.equal(h[251].state, null); // the window holds a missing close: unknown, not filled
  assert.equal(h[299].reason, 'CLOSE_MISSING'); // still inside the 200-session window of the hole
  const bad = S.controlStateSeries({ sessions, bars: barsOf(sessions, (i) => (i === 299 ? NaN : 100 + i)) });
  assert.equal(bad[299].reason, 'CLOSE_MISSING');
});
test('control state D applies from D+1; the state on D uses closes up to D only (PIT); definition cites the freeze', () => {
  const sessions = weekdays('2019-01-01', 300);
  const bars = barsOf(sessions, (i) => 100 + i * 0.5);
  const r = S.controlStateSeries({ sessions, bars });
  assert.equal(r[250].appliesFrom, sessions[251]);
  assert.equal(r[299].appliesFrom, null);
  const cut = S.controlStateSeries({ sessions: sessions.slice(0, 260), bars: bars.slice(0, 260) });
  assert.equal(json(r.slice(0, 259)), json(cut.slice(0, 259)));
  const crash = bars.map((b, i) => (i > 270 ? { ...b, close: 1 } : b)); // a different future leaves the past alone
  assert.equal(json(S.controlStateSeries({ sessions, bars: crash }).slice(0, 271)), json(r.slice(0, 271)));
  assert.equal(S.DEFINITION.freezeSha256, FREEZE_SHA);
  assert.equal(S.DEFINITION.note1Sha256, NOTE_SHA);
  assert.equal(S.DEFINITION.note2Sha256, NOTE2_SHA);
  assert.equal(S.DEFINITION.storedIndexCode, '000985.CSI');
  assert.equal(S.DEFINITION.freezeTextIndexCode, '000985.SH');
  assert.equal(S.DEFINITION.usesTurnover, false);
  assert.match(S.DEFINITION_SHA256, /^[0-9a-f]{64}$/);
});


// ---- Q0 identity over the overlap -------------------------------------------------------------------------------------
test('Q0 comparison runs only where both series are READY and reports counts, not a verdict', () => {
  const rowsIn = [{ date: 'a', status: 'READY', regimeState: 'NEUTRAL' }, { date: 'b', status: 'UNKNOWN', regimeState: null },
    { date: 'c', status: 'READY', regimeState: 'RISK_OFF' }, { date: 'd', status: 'READY', regimeState: 'RISK_ON' }];
  const q0 = [{ date: 'a', status: 'READY', regimeState: 'NEUTRAL' }, { date: 'b', status: 'READY', regimeState: 'NEUTRAL' },
    { date: 'c', status: 'READY', regimeState: 'NEUTRAL' }, { date: 'd', status: 'UNKNOWN', regimeState: null }, { date: 'e', status: 'READY', regimeState: 'NEUTRAL' }];
  assert.deepEqual(S.compareWithQ0({ rows: rowsIn, q0Facts: q0 }), { overlapBothReady: 2, mismatches: [{ date: 'c', replay: 'RISK_OFF', q0: 'NEUTRAL' }] });
});

// ---- the runner: output, resume, idempotence, guards -------------------------------------------------------------------
function fakeSource(v6, m, { gapsUntil = 0 } = {}) {
  return {
    dbLabel: 'fake_replay', firstPriceDate: m.dates[0], lastPriceDate: m.dates.at(-1), sessions: () => m.dates, master: () => m.master,
    indexBars: () => controlBars(m.dates, m.dates.length, 9), blockFor: stubBlockFor(gapsUntil, m.dates),
    inputFirstDates: () => ({ crossSection: m.dates[0], csi300: m.dates[0], fx30thSession: m.dates[3], industryBreadth25: m.dates[5] }),
    readRows: async (from, toExclusive, last) => m.dates.filter((d) => d >= from && d < toExclusive && d <= last).flatMap((d) => m.rowsByDate.get(d)),
  };
}
const FAR = { floorBytes: 0 };

test('runState writes both series and a manifest; a second run is a no-op; derived dates and rulings are in the manifest', async () => {
  const { v6, info } = v6bundle();
  const m = market('2021-03-01', 60);
  const out = tmp();
  const r = await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR, codeSha: 'abc' });
  assert.equal(r.status, 'COMPLETE');
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'MANIFEST.json'), 'utf8'));
  assert.equal(manifest.v6.sha, V6_SHA);
  assert.equal(manifest.derivedDates.firstFloorDate, m.dates[12]);
  assert.equal(manifest.derivedDates.signedStart, m.dates[16]);
  assert.equal(manifest.ranges.signedOnlySpan.from, m.dates[16]);
  assert.equal(manifest.ranges.fullSpan.from, m.dates[0]);
  assert.equal(manifest.derivedDates.bindingInputStart, m.dates[5]);
  assert.ok(manifest.rulings.some((x) => x.startsWith('R1')) && manifest.rulings.some((x) => x.startsWith('R4')) && manifest.rulings.some((x) => x.startsWith('N6')));
  assert.ok(manifest.unknowns.some((x) => x.startsWith('FX arm')));
  assert.equal(manifest.series['stress_floor.ndjson'].rows, 60);
  const text = fs.readFileSync(path.join(out, 'stress_floor.ndjson'), 'utf8');
  assert.equal(require('node:crypto').createHash('sha256').update(text).digest('hex'), manifest.series['stress_floor.ndjson'].sha256);
  assert.equal(text.trim().split('\n').length, 60);
  assert.equal(manifest.q0Identity.state, 'NOT_RUN');
  const ctl = manifest.series['control_price_only.ndjson'];
  assert.equal(ctl.definition.freezeSha256, FREEZE_SHA);
  assert.equal(ctl.definition.note1Sha256, NOTE_SHA);
  assert.equal(ctl.definition.note2, 'CONTROL_STATE_V1_FREEZE_1.NOTE_2.md');
  assert.equal(ctl.definition.note2Sha256, NOTE2_SHA);
  assert.equal(ctl.definition.freezeSha256, FREEZE_SHA); // the manifest carries all three citations: freeze, NOTE_1, NOTE_2
  assert.equal(ctl.definition.note1Sha256, NOTE_SHA);  assert.equal(ctl.definition.storedIndexCode, '000985.CSI');
  assert.deepEqual(ctl.indexCodeMapping, { freezeText: '000985.SH', stored: '000985.CSI', basis: 'CONTROL_STATE_V1_FREEZE_1.NOTE_1' });
  const again = await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR });
  assert.equal(again.status, 'ALREADY_COMPLETE');
});

test('stoppable and resumable: a stop leaves only whole files, and the resumed output equals an uninterrupted run', async () => {
  const { v6, info } = v6bundle();
  const m = market('2021-01-04', 120); // spans several months
  const whole = tmp();
  await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: whole, ...FAR });
  const out = tmp();
  let calls = 0;
  const stopped = await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR, shouldStop: () => (calls += 1) > 2 });
  assert.equal(stopped.status, 'STOPPED');
  assert.ok(stopped.completedMonths >= 2 && stopped.completedMonths < stopped.totalMonths);
  const names = fs.readdirSync(path.join(out, 'obs'));
  assert.ok(names.every((n) => /^obs-\d{4}-\d{2}\.ndjson$/.test(n)), `no partial files: ${names}`);
  assert.ok(!fs.existsSync(path.join(out, 'MANIFEST.json')) && !fs.existsSync(path.join(out, 'stress_floor.ndjson')));
  const resumed = await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR });
  assert.equal(resumed.status, 'COMPLETE');
  assert.ok(resumed.manifest.resume.monthsReused >= 2);
  for (const f of ['stress_floor.ndjson', 'control_price_only.ndjson']) assert.equal(fs.readFileSync(path.join(out, f), 'utf8'), fs.readFileSync(path.join(whole, f), 'utf8'), f);
});

test('a changed fingerprint moves the old outputs aside, deletes nothing', async () => {
  const { v6, info } = v6bundle();
  const m = market('2021-03-01', 30);
  const out = tmp();
  await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR });
  const r = await S.runState({ v6, v6Info: { ...info, sha: '1'.repeat(40) }, source: fakeSource(v6, m), outDir: out, ...FAR });
  assert.equal(r.status, 'COMPLETE');
  const names = fs.readdirSync(out);
  assert.ok(names.some((n) => n.startsWith('stress_floor.ndjson.aside-')) && names.some((n) => n.startsWith('MANIFEST.json.aside-')));
  assert.ok(fs.readdirSync(path.join(out, 'obs')).some((n) => n.includes('.aside-')));
});

// rf1-tool-fingerprint-q0 (INTEGRITY_NOTE_20261201 §5.1/§5.2): the q0 facts file's sha is part of the run fingerprint, so a
// finished run without (or with other) q0 facts is not ALREADY_COMPLETE and q0Identity is computed. Stage A months keep their
// own fingerprint (q0 facts do not change them), so they are reused, never recomputed.
test('q0 facts in the run fingerprint: adding or changing --q0-facts reruns stage B only; the same q0 file is a no-op', async () => {
  const { v6, info } = v6bundle();
  const m = market('2021-03-01', 60);
  const out = tmp();
  const plain = await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR });
  assert.equal(plain.manifest.q0Identity.state, 'NOT_RUN');
  const obsHeader = JSON.parse(fs.readFileSync(path.join(out, 'obs', fs.readdirSync(path.join(out, 'obs'))[0]), 'utf8').split('\n', 1)[0]);
  assert.equal(plain.manifest.runFingerprint, obsHeader.fingerprint, 'without q0 facts the run fingerprint is the stage A fingerprint (unchanged)');
  const ready = plain.stressRows.filter((r) => r.status === 'READY');
  assert.ok(ready.length >= 2);
  const q0Text = ready.map((r) => JSON.stringify({ date: r.date, status: 'READY', regimeState: r.regimeState })).join('\n') + '\n';
  const q0Facts = q0Text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const q0Sha = require('node:crypto').createHash('sha256').update(q0Text).digest('hex');

  const withQ0 = await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR, q0Facts, q0FactsSha256: q0Sha });
  assert.equal(withQ0.status, 'COMPLETE', 'a run without q0 facts must not make the q0 run ALREADY_COMPLETE');
  assert.notEqual(withQ0.fingerprint, plain.fingerprint);
  assert.equal(withQ0.manifest.q0Identity.overlapBothReady, ready.length);
  assert.deepEqual(withQ0.manifest.q0Identity.mismatches, []);
  assert.equal(withQ0.manifest.q0Identity.factsSha256, q0Sha);
  assert.equal(withQ0.manifest.obsFingerprint, obsHeader.fingerprint);
  assert.deepEqual([withQ0.manifest.resume.monthsComputed, withQ0.manifest.resume.monthsReused], [0, withQ0.manifest.resume.months]);
  assert.ok(fs.readdirSync(out).some((n) => n.startsWith('MANIFEST.json.aside-')), 'the q0-less manifest is moved aside, not deleted');
  assert.equal(withQ0.manifest.series['stress_floor.ndjson'].sha256, plain.manifest.series['stress_floor.ndjson'].sha256, 'series bytes do not depend on q0 facts');

  const same = await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR, q0Facts, q0FactsSha256: q0Sha });
  assert.deepEqual([same.status, same.fingerprint], ['ALREADY_COMPLETE', withQ0.fingerprint]);

  const changed = q0Facts.map((f, i) => (i === 0 ? { ...f, regimeState: f.regimeState === 'NEUTRAL' ? 'RISK_OFF' : 'NEUTRAL' } : f));
  const other = await S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, ...FAR, q0Facts: changed });
  assert.equal(other.status, 'COMPLETE', 'other q0 facts (sha computed from the facts when no file sha is given) rerun stage B');
  assert.equal(other.manifest.q0Identity.mismatches.length, 1);
  assert.match(other.manifest.q0Identity.factsSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(other.fingerprint, withQ0.fingerprint);
});

test('lane2 floor and the 5 GB cap refuse before anything is written', async () => {
  const { v6, info } = v6bundle();
  const m = market('2021-03-01', 30);
  const out = tmp();
  await assert.rejects(S.runState({ v6, v6Info: info, source: fakeSource(v6, m), outDir: out, floorBytes: 1e18 }), /LANE2_FLOOR_WOULD_BE_CROSSED/);
  const huge = { ...fakeSource(v6, m), sessions: () => ({ length: 2e6, filter: () => [] }) };
  await assert.rejects(S.runState({ v6, v6Info: info, source: huge, outDir: out, ...FAR }), /OUTPUT_ESTIMATE_OVER_CAP/);
  assert.ok(!fs.existsSync(path.join(out, 'MANIFEST.json')));
  assert.equal(S.OUTPUT_ROOT, '/srv/research-lane2/research/regime-factor-1/state');
  assert.equal(S.LANE2_FLOOR_BYTES, 40e9);
  assert.ok(S.OUTPUT_CAP_BYTES <= 5e9);
  assert.ok(S.freeBytes(os.tmpdir()) > 0);
});

// ---- the DB readers: read-only is checked, nothing is opened here ------------------------------------------------------
test('DB readers refuse a writable session and missing columns; the pool needs its URL variable (no connection is made)', async () => {
  const pool = (rowsFor) => ({ query: async (sql) => ({ rows: rowsFor(sql) }) });
  await assert.rejects(assertReadOnly(pool(() => [{ transaction_read_only: 'off' }])), /DB_NOT_READ_ONLY/);
  await assertReadOnly(pool(() => [{ transaction_read_only: 'on' }]));
  await assert.rejects(assertColumns(pool(() => [{ column_name: 'security_id' }])), /PRICES_DAILY_COLUMNS_MISSING/);
  assert.throws(() => makePool({ pgModule: 'pg', urlEnv: 'RF1_NO_SUCH_VARIABLE_FOR_TEST' }), /DATABASE_URL_ENV_NOT_SET|Cannot find module/);
});

test('the module has no delete verbs and no write path outside the output directory helpers', () => {
  const dir = path.join(__dirname, '../services/regime-factor-state');
  for (const f of fs.readdirSync(dir)) {
    const code = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(code, /unlinkSync|rmSync|rmdirSync|fs\.rm\b|fs\.unlink|\brm -|git clean|worktree remove/, f);
    assert.doesNotMatch(code, /INSERT |UPDATE |DELETE FROM|DROP |TRUNCATE|ALTER /, f);
  }
});
