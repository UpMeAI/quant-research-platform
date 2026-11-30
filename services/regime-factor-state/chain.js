'use strict';

/**
 * Stage B: the day-by-day PIT replay of market_risk_regime_v5_systemic_stress_floor (V6's own functions from the pinned
 * stage), the two chains, the derived dates, and the spliced `stress_floor` series.
 *
 * Chains (they differ only in the observation fed to the stress arm, and in R4):
 *   SIGNED  deployed 4000-name floor. Before the floor is met the stress arm is not evaluable and the day is UNKNOWN.
 *   ERA     MARKET_ELIGIBILITY_ERA_AWARE_V1 gate (observations.js). Pre-signed-start days whose structure index would
 *           use a zero-filled missing component are UNKNOWN (R4); from the signed start on nothing is altered.
 * Series `stress_floor` = ERA chain before the signed start, SIGNED chain from it (R1: from the date the signed floor is
 * met the replayed state is the signed one, byte for byte; a test pins it). Days where the two chains still differ after
 * the signed start are listed in the manifest, not hidden.
 *
 * FX arm (R2): the observation never carries an `fx` reading, so V6 evaluates the arm as unavailable on every day and the
 * predicate is correlation-only. N6 mainline (V6 itself scores it 0 / EXCLUDED_AI), policy phase input, the credit-crowding
 * overlay and market liquidity are not replayed: none of them changes `regimeState` (the overlay only tightens ceilings).
 */
const { observationFor } = require('./observations');

const runCutoff = (date) => new Date(`${date}T15:30:00+08:00`).toISOString();

/** Floor mode as the signed record is applied in production (switch in force); the replay applies it on every day. */
const FLOOR_MODE = Object.freeze({
  contract: 'ASHARE_V6_SYSTEMIC_STRESS_FLOOR_MODE_V1', switches: { V6_SYSTEMIC_STRESS_FLOOR: true }, effectiveFrom: '1900-01-01',
  setBy: 'COORDINATOR', setAt: '2026-11-30T00:00:00+08:00', setBasis: 'RF1_REPLAY_APPLIES_THE_SIGNED_FLOOR_ON_EVERY_DAY',
});

/**
 * Structure-index components that V6 inputs.js scores 0 when missing (`?? 0`), recomputed with V6's own score functions.
 * The zero-fill itself is a finding for V6 (R4); this only names which components were absent.
 */
function structureGaps(v6, structure) {
  const inputs = structure && structure.inputs;
  if (!inputs) return [];
  const gaps = [];
  if (v6.scores.divergence(inputs.breadth) == null) gaps.push('divergence');
  if (v6.scores.dispersion(inputs.dispersion) == null) gaps.push('dispersion');
  if (v6.scores.concentration(inputs.concentration) == null) gaps.push('concentration');
  const both = typeof inputs.cybPePct === 'number' && typeof inputs.shPePct === 'number';
  if (v6.scores.valuation(both ? inputs.cybPePct - inputs.shPePct : null) == null) gaps.push('valuation_div');
  return gaps;
}

/** V6's own per-session input cut and evaluate, for the real run. */
function v6BlockFor(v6, loaded) {
  return (date, prior) => {
    const input = v6.v5Inputs.sessionInput({ date, cutoff: runCutoff(date), loaded });
    return { block: v6.evaluateMarketStateV5({ ...input, prior }), gaps: structureGaps(v6, input.structure) };
  };
}

/** Fold every session through the V5 block (chain-independent). Returns Map date -> { block, gaps }. */
function foldBlocks({ dates, blockFor }) {
  const out = new Map();
  const prior = [];
  for (const date of dates) {
    const item = blockFor(date, prior);
    prior.unshift(item.block);
    out.set(date, item);
  }
  return out;
}

function stressRow({ date, fact, block, gaps, summary, chain, r4Forced }) {
  const ss = fact.systemicStress;
  return {
    date, chain, status: fact.status, regimeState: fact.regimeState, rawRegimeState: fact.rawRegimeState,
    blockStatus: block.status, blockMissing: block.missing, v5State: block.state ? block.state.state : null,
    structureComponentsMissing: gaps, r4Forced,
    gate: summary ? { eligible: summary.eligible, listedUniverse: summary.listedUniverse, admitted: summary.admit.admitted, via: summary.admit.via } : null,
    stress: ss ? {
      candidate: ss.candidate, persistent: ss.persistent, corroborated: ss.corroborated, historyAvailable: ss.historyAvailable,
      corroborationAvailable: ss.corroborationAvailable, sessionsBelow: ss.sessionsBelow, coMovementRatio: ss.coMovementRatio,
      arms: ss.corroborationArms.map((a) => ({ armId: a.armId, available: a.available, satisfied: a.satisfied, valueState: a.valueState })),
      sessionsSinceStress: ss.release.sessionsSinceStress,
    } : null,
    breadth: fact.breadth, grossExposureCap: fact.grossExposureCap, riskScaleK: fact.riskScaleK ?? null,
  };
}

/**
 * One chain, over `dates` (ascending, including warm-up), emitting rows from `from`.
 * `r4Until`: ERA chain only; days before it with a structure gap are forced UNKNOWN. null = applies to every day.
 */
function replayChain({ v6, chain, dates, from, summaries, blocks, r4Until = null, record = v6.floorRecord, mode = FLOOR_MODE }) {
  const facts = [];
  const rows = [];
  dates.forEach((date, index) => {
    if (date < from) return;
    const { block, gaps } = blocks.get(date);
    const forced = chain === 'era' && gaps.length > 0 && (r4Until === null || date < r4Until);
    const blockForFact = forced ? { ...block, status: 'UNKNOWN', missing: [...block.missing, ...gaps.map((g) => `STRUCTURE_COMPONENT_UNKNOWN:${g}`)] } : block;
    const history = facts.slice(0, 25);
    const fact = v6.buildMarketRiskRegimeFact({
      businessDate: date, decisionCutoff: runCutoff(date), configurationResolution: { status: 'READY', record },
      componentStates: {}, observation: observationFor({ summaries, dates, index, chain }),
      regimeHistory: history.filter((f) => f.status === 'READY'), v5History: history, marketStateV5: blockForFact,
      systemicStressFloorMode: mode,
    });
    facts.unshift({
      businessDate: date, status: fact.status, regimeState: fact.regimeState, rawRegimeState: fact.rawRegimeState,
      grossExposureCap: fact.grossExposureCap, indexBookExposureCeiling: fact.indexBookExposureCeiling,
      newLongEntryAllowedRaw: fact.newLongEntryAllowedRaw,
      ceilingAdopted: fact.marketStateV5 && fact.marketStateV5.projection.ceilingAdopted,
      ceilingRaw: fact.marketStateV5 && fact.marketStateV5.projection.ceilingRaw,
    });
    rows.push(stressRow({ date, fact, block, gaps, summary: summaries.get(date) || null, chain, r4Forced: forced }));
  });
  return rows;
}

/**
 * Every date below comes from the data; none is written into code.
 *  firstFloorDate  first session whose eligible count reaches the deployed floor;
 *  signedStart     the fifth contiguous session of the run that starts there (the first day counts as the first);
 *  inputFirstDates the first date of each input; bindingInputStart = the latest of them.
 */
function deriveDates({ dates, summaries, floor, inputFirstDates }) {
  const known = dates.filter((d) => summaries.has(d));
  const firstFloorDate = known.find((d) => summaries.get(d).eligible >= floor) || null;
  let signedStart = null;
  let contiguous = 0;
  if (firstFloorDate) {
    for (let i = dates.indexOf(firstFloorDate); i < dates.length; i += 1) {
      const s = summaries.get(dates[i]);
      if (!s || s.eligible < floor) break;
      contiguous += 1;
      if (contiguous === 5) { signedStart = dates[i]; break; }
    }
  }
  const firsts = Object.fromEntries(Object.entries(inputFirstDates).filter(([, v]) => v));
  const bindingInputStart = Object.values(firsts).toSorted().at(-1) || null;
  return { firstFloorDate, signedStart, inputFirstDates: firsts, bindingInputStart };
}

/** The `stress_floor` series: ERA before the signed start, SIGNED from it. */
function spliceStressFloor({ signedRows, eraRows, signedStart }) {
  const signed = new Map(signedRows.map((r) => [r.date, r]));
  const era = new Map(eraRows.map((r) => [r.date, r]));
  const dates = [...new Set([...signed.keys(), ...era.keys()])].toSorted();
  const rows = dates.map((date) => {
    const useSigned = signedStart !== null && date >= signedStart;
    const row = useSigned ? signed.get(date) : era.get(date);
    return { ...row, source: useSigned ? 'SIGNED_FLOOR' : 'ERA_EXTENSION' };
  });
  const diffs = signedStart === null ? [] : dates.filter((d) => d >= signedStart && signed.get(d) && era.get(d)
    && (signed.get(d).regimeState !== era.get(d).regimeState || signed.get(d).status !== era.get(d).status));
  return { rows, chainDiffAfterSignedStart: diffs };
}

/**
 * Q9 / ruling 2: compare with stored Q0 s00 regime facts only where both series are READY.
 * q0Facts: [{ date, status, regimeState }]. No verdict is made here, only counts and the dates that differ.
 */
function compareWithQ0({ rows, q0Facts }) {
  const mine = new Map(rows.map((r) => [r.date, r]));
  let overlap = 0;
  const mismatches = [];
  for (const fact of q0Facts) {
    const row = mine.get(fact.date);
    if (!row || row.status !== 'READY' || fact.status !== 'READY') continue;
    overlap += 1;
    if (row.regimeState !== fact.regimeState) mismatches.push({ date: fact.date, replay: row.regimeState, q0: fact.regimeState });
  }
  return { overlapBothReady: overlap, mismatches };
}

module.exports = { FLOOR_MODE, compareWithQ0, deriveDates, foldBlocks, replayChain, runCutoff, spliceStressFloor, structureGaps, v6BlockFor };
