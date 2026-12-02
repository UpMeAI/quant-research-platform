'use strict';

/**
 * K2 A0 CRYPTO_RANGE_GRID_V1 runner: pass A and pass B entry points (same code, same inputs, byte-identical result files; G-AB compares them).
 * Deterministic. Resumable per symbol (a finished results_<SYMBOL>.json whose recorded input sha matches is reused). Single thread: the operator
 * pins the cpuset and runs it under nice. Writes only under the explicit output directory, never overwrites a different file, never reads
 * production state. Refuses (RefusalError) on any unverified input.
 */

const fs = require('node:fs');
const path = require('node:path');
const D = require('./data');
const E = require('./engine');
const T = require('./stats');
const Lines = require('./lines');

// F12: a code version in the resume key: the sha256 of the five service files, so a result written by another build is never reused
const ENGINE_VERSION = D.sha256Buf(Buffer.concat(['data.js', 'engine.js', 'stats.js', 'lines.js', 'runner.js'].map((f) => fs.readFileSync(path.join(__dirname, f)))));
const SPEC = { freeze_page: 'K2_A0_CRYPTO_RANGE_GRID_V1_FREEZE_1', freeze_sha256: '6fa7e81cd29711e41f9c2031ccc600047b8b5cd626fabb0786732a13d9074844',
  f4_freeze_sha256_prefix: '37e13a2f', version: 1, engine_version: ENGINE_VERSION };
const DEFAULTS = { capital: 10000, m: 1 };

const configs = () => {
  const out = [];
  for (const N of E.GRID_PARAMS.N) for (const X of E.GRID_PARAMS.X) for (const A of E.GRID_PARAMS.A) for (const S of E.GRID_PARAMS.S) out.push({ id: out.length, N, X, A, S });
  return out;
};
const sha256Text = (s) => D.sha256Buf(Buffer.from(s));
const r10 = (x) => (Number.isFinite(x) ? Number(x.toPrecision(12)) : x);
const round = (a) => Array.from(a, r10);

function writeNew(file, text) {
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file, 'utf8') === text) return false;
    throw new Error(`OUTPUT_EXISTS_DIFFERENT ${file}`);
  }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { flag: 'wx' });
  fs.renameSync(tmp, file);
  return true;
}

/** Compute one symbol's full result (81 combinations, base cost and 2x stress). */
function runSymbol(k, { capital, m, fomc, splits, log = () => {} }) {
  const P = E.prepare(k);
  const risk = E.FIXED.riskPerGrid * m;
  const fomcDays = fomc.routine; const simBase = { capital, risk, fomcDays, fomcUnscheduled: fomc.unscheduled, noStartBefore: fomc.no_start_before };
  const closes = P.daily.c; const dayT = P.daily.t;
  const labelCache = new Map(); const labelSummary = {};
  const results = []; const dailyEq = [];
  for (const cfg of configs()) {
    const lk = `${cfg.N}_${cfg.X}_${cfg.A}`;
    if (!labelCache.has(lk)) {
      const lab = E.labelDays(P, cfg); labelCache.set(lk, lab);
      const counts = [0, 0, 0, 0]; for (const c of lab.code) counts[c] += 1;
      let s = ''; for (const c of lab.code) s += E.LABEL_CHAR[c];
      labelSummary[lk] = { N: cfg.N, X: cfg.X, A: cfg.A, counts: { UNKNOWN: counts[0], RANGE: counts[1], TREND_UP: counts[2], TREND_DOWN: counts[3] }, string: s,
        breakouts: lab.breakouts.map(([d, dir]) => [T.ymd(dayT[d]), dir]) };
    }
    const lab = labelCache.get(lk);
    const base = E.simulate(P, lab, cfg.S, { ...simBase, feeSide: E.FIXED.feeSide });
    const stress = E.simulate(P, lab, cfg.S, { ...simBase, feeSide: E.FIXED.feeSide * E.FIXED.stressMultiplier });
    // AMENDMENT_2 s1: the literal daily-close stop of the freeze page, same data and parameters: a sensitivity row, not decisional
    const daily = E.simulate(P, lab, cfg.S, { ...simBase, feeSide: E.FIXED.feeSide, stopMode: 'DAILY_CLOSE' });
    const readings = T.configReadings({ sim: base, simStress: stress, dayT, closes, firstOpen: k.o[0], K: capital, fee: E.FIXED.feeSide, splits });
    const rd = T.configReadings({ sim: daily, simStress: daily, dayT, closes, firstOpen: k.o[0], K: capital, fee: E.FIXED.feeSide, splits });
    readings.sensitivity_daily_close = { non_decisional: true, periods: rd.periods, stop_reasons: rd.stop_reasons, risk: rd.risk };
    results.push({ ...cfg, readings });
    dailyEq.push(round(base.eq));
    if (cfg.id % 9 === 8) log(`${k.sym} config ${cfg.id + 1}/81`);
  }
  return { days: Array.from(dayT, T.ymd), day_ms: Array.from(dayT), label_summary: labelSummary, results, daily_equity: dailyEq, capital, risk_per_grid: risk,
    data_gaps: { gaps: k.gaps, missing_bars: k.gapBars, short_bars: k.shortBars, holes: (k.holes || []).map(([ts, n]) => [new Date(ts).toISOString(), n]) }, bars_15m: k.n, daily_bars: P.daily.n,
    incomplete_days: P.daily.complete.filter((x) => !x).length };
}

/** Pooled per-config daily return series (mean of the symbols' (eq_d - eq_{d-1}) / K on the common days). */
function pooledReturns(perSym, capital, fromT = 0) {
  const syms = Object.keys(perSym);
  // F9: days before the IS start (2020-01-29 without a verified supplement) are not in the series
  const common = perSym[syms[0]].day_ms.filter((t) => t >= fromT && syms.every((s) => perSym[s].day_ms.includes(t)));
  const idx = {}; for (const s of syms) { const m = new Map(perSym[s].day_ms.map((t, i) => [t, i])); idx[s] = common.map((t) => m.get(t)); }
  const nCfg = perSym[syms[0]].results.length; const out = [];
  for (let c = 0; c < nCfg; c += 1) {
    const r = new Array(common.length - 1);
    for (let j = 1; j < common.length; j += 1) {
      let s = 0;
      for (const sym of syms) { const eq = perSym[sym].daily_equity[c]; s += (eq[idx[sym][j]] - eq[idx[sym][j - 1]]) / capital; }
      r[j - 1] = s / syms.length;
    }
    out.push(r);
  }
  return { series: out, days: common };
}

/** AMENDMENT_3 s2: IS net return / max(IS max drawdown, 1% of K); no completed IS grid -> 0. */
const isScore = (p) => (!p || !p.grids ? 0 : p.grid_ret / Math.max(p.grid_max_dd, 0.01));
const argmaxLowest = (xs) => { let b = 0; for (let i = 1; i < xs.length; i += 1) if (xs[i] > xs[b]) b = i; return b; };

function decideFromSymbols(perSym, { capital, minOosGrids, fromT = 0 }) {
  const syms = Object.keys(perSym);
  const cfgs = perSym[syms[0]].results;
  // selection (section 5): IS, pre-registered primary metric = net return after cost / max drawdown, mean over the two symbols
  // AMENDMENT_3 s2: score = IS net return / max(IS max drawdown, 1% of K); a combination with no completed IS grid scores 0; ties go to the lowest index
  const score = (c) => syms.reduce((s, sym) => {
    return s + isScore(perSym[sym].results[c].readings.periods.IS);
  }, 0) / syms.length;
  const scores = cfgs.map((_, c) => score(c));
  const sel = argmaxLowest(scores);
  const pooled = pooledReturns(perSym, capital, fromT);
  const srs = pooled.series.map(T.sharpe);
  const mean = srs.reduce((s, x) => s + x, 0) / srs.length;
  const trialVar = srs.reduce((s, x) => s + (x - mean) * (x - mean), 0) / (srs.length - 1);
  const mom = T.moments(pooled.series[sel]);
  const dsrRes = T.dsr({ sr: srs[sel], T: mom.T, skew: mom.skew, kurt: mom.kurt, N: T.N_FAMILY, trialSharpeVar: trialVar });
  const pboRes = T.pbo(pooled.series, 16);
  const selectedOos = {}; for (const sym of syms) selectedOos[sym] = perSym[sym].results[sel].readings.periods.OOS;
  const riskReadings = {}; for (const sym of syms) riskReadings[sym] = perSym[sym].results[sel].readings.risk; // grids over 150.75 x m (gap overshoot included) are reported, never hidden
   // F1 (AMENDMENT_2 s2, AMENDMENT_3 s3): H1/H2 is BLOCKED until a signed composition rule exists (none does). No file can lift it: a decision run refuses --lines.
  const lines = { state: 'BLOCKED', reason: 'RISK_VETO_UNDECIDED: no signed C17_V2 composition rule for the spot grid sleeve (AMENDMENT_2 s2)' };
  const dec = T.decide({ selectedOos, dsrValue: dsrRes.dsr, pboValue: pboRes.pbo, lines, minOosGrids });
  return { risk_readings_selected: riskReadings, selected: { index: sel, params: { N: cfgs[sel].N, X: cfgs[sel].X, A: cfgs[sel].A, S: cfgs[sel].S }, is_score: scores[sel] },
    is_scores: scores.map(r10), dsr: { ...dsrRes, sr_daily: srs[sel], T: mom.T, skew: mom.skew, kurt: mom.kurt, N: T.N_FAMILY, trial_sharpe_var: trialVar, trials_in_variance: srs.length,
      series: 'pooled mean of the two symbols daily returns, IS+OOS' }, pbo: pboRes, lines, decision: dec, pooled_days: pooled.days.length };
}

/**
 * Entry point of pass A and pass B. opts: {dataDir, outDir, pass: 'A'|'B', fomcFile, fomcSha256, symbols, capital, m, slice {from,to}, linesFile,
 * expectFirstOpen, expectLastOpen, minOosGrids, log}. Returns {smoke, decision?, files}.
 */
function runPass(opts) {
  const log = opts.log || (() => {});
  const pass = opts.pass;
  if (pass !== 'A' && pass !== 'B') throw new Error('PASS_MUST_BE_A_OR_B');
  const symbols = opts.symbols || D.SYMBOLS;
  const capital = opts.capital || DEFAULTS.capital; const m = opts.m || DEFAULTS.m;
  const smoke = !!opts.slice;
  const testMode = opts.testMode === true; // programmatic only (the CLI cannot set it): relaxes the decision-run pins for synthetic fixtures; recorded in every header
  if (!smoke && opts.linesFile) throw new D.RefusalError('LINES_FILE_NOT_ALLOWED', 'a decision run does not read --lines: H1/H2 stays BLOCKED until a signed composition rule exists (AMENDMENT_3 s3)');
  if (!smoke && !testMode && (capital !== DEFAULTS.capital || m !== DEFAULTS.m)) throw new D.RefusalError('DECISION_RUN_OVERRIDE', `a decision run uses K = ${DEFAULTS.capital} and m = ${DEFAULTS.m}; got K ${capital}, m ${m}`); // F11
  if (!smoke && symbols.join() !== D.SYMBOLS.join()) throw new D.RefusalError('TRIAL_COUNT', `a decision run is BTCUSDT+ETHUSDT (81 x 2 = ${T.N_NEW} trials, N = ${T.N_FAMILY}); got ${symbols.join()}`);
  const t0 = Date.now();
  const seal = D.verifySealed(opts.dataDir, { symbols }); // REFUSES before any payload is parsed
  if (!smoke && !testMode && opts.fomcSha256 !== D.FOMC_TABLE_SHA256) throw new D.RefusalError('FOMC_NOT_PINNED_TABLE', `a decision run must explicitly pin ${D.FOMC_TABLE_SHA256}`);
  const fomc = D.loadFomc(opts.fomcFile, { pinSha256: opts.fomcSha256 || null, supplementFile: opts.fomcSupplement || null, supplementSha256: opts.fomcSupplementSha256 || null,
    supplementVerified: opts.fomcSupplementVerified === undefined ? null : opts.fomcSupplementVerified, supplementRecordFile: opts.fomcSupplementRecord || null });
  if (!smoke && !testMode && fomc.sha256 !== D.FOMC_TABLE_SHA256) throw new D.RefusalError('FOMC_NOT_PINNED_TABLE', `a decision run needs the table ${D.FOMC_TABLE_SHA256}; got ${fomc.sha256}`); // F2
  if (!testMode) D.checkDatasetPins(seal); // F7: the registered seal, not just a self-consistent directory
  // ADDENDUM_1 s3: the in-sample window starts at the table start unless the supplement is verified
  const splits = { isEnd: T.IS_END, oosStart: T.OOS_START, ...(opts.splits || {}), isStart: fomc.no_start_before };
  const fomcKey = JSON.stringify({ t: fomc.sha256, s: fomc.supplement && fomc.supplement.sha256, v: fomc.supplement && fomc.supplement.verified });
  fs.mkdirSync(opts.outDir, { recursive: true });
  const files = {};
  const emit = (name, obj) => { const text = `${JSON.stringify(obj, null, 1)}\n`; writeNew(path.join(opts.outDir, name), text); files[name] = sha256Text(text); return text; };

  const parity = opts.parity || 'NOT_CHECKED'; // DATA_RULES_AMENDMENT_1 s1: api.binance.com parity result, quoted in the header of every result
  emit('data_seal.json', { spec: SPEC, test_mode: testMode, capital, m, source_parity: parity, files: seal.files, manifest_sha256: seal.manifest_sha256, sha256sums_sha256: seal.sums_sha256,
    fomc: { sha256: fomc.sha256, pinned: fomc.pinned, first_meeting: T.ymd(fomc.first_meeting), routine_decision_days: fomc.routine.length, unscheduled_announced_at: fomc.unscheduled.map((x) => new Date(x).toISOString()),
      supplement: fomc.supplement, no_start_before: fomc.no_start_before ? T.ymd(fomc.no_start_before) : null, stop_rule: 'routine: decision day - 2, 00:00 UTC (all meetings); unscheduled: first 15m open at or after announcedAt' }, stop_rule: 'AMENDMENT_2 s1: intraday touch on 15m bars, sell all at the next 15m open; daily-close reading = sensitivity row only', assumptions: E.ASSUMPTIONS, family: { n_prior: T.N_PRIOR, n_new: T.N_NEW, n: T.N_FAMILY } });

  const perSym = {}; const timing = {};
  for (const sym of symbols) {
    const name = `results_${sym}.json`; const p = path.join(opts.outDir, name);
    const k = D.loadSymbol(opts.dataDir, sym, seal, { expectFirstOpen: opts.expectFirstOpen, expectLastOpen: opts.expectLastOpen, slice: opts.slice });
    let res = null;
    if (fs.existsSync(p)) { // resume: reuse a finished symbol only when its inputs are the same
      const prev = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (prev.spec && prev.spec.engine_version === ENGINE_VERSION && prev.input_sha256 === k.sha256 && prev.capital === capital && prev.m === m && prev.fomc_key === fomcKey && prev.sliced === smoke && JSON.stringify(prev.splits) === JSON.stringify(splits)) { res = prev; log(`${sym} resumed`); }
    }
    if (!res) {
      const ts = Date.now();
      const body = runSymbol({ ...k }, { capital, m, fomc, splits, log });
      res = { spec: SPEC, symbol: sym, input_sha256: k.sha256, fomc_key: fomcKey, sliced: smoke, m, splits, ...body };
      timing[sym] = Date.now() - ts;
      emit(name, res);
    } else { files[name] = sha256Text(`${JSON.stringify(res, null, 1)}\n`); timing[sym] = 0; }
    perSym[sym] = res;
  }
  let decision = null;
  if (!smoke) {
    decision = { spec: SPEC, test_mode: testMode, capital, m, oos_reuse: true, stop_rule: 'AMENDMENT_2 s1: intraday touch on 15m bars, sell all at the next 15m open; daily-close reading = sensitivity row only', fomc: { sha256: fomc.sha256, pinned: fomc.pinned, supplement: fomc.supplement, no_start_before: fomc.no_start_before ? T.ymd(fomc.no_start_before) : null }, source_parity: parity, data_gaps: Object.fromEntries(symbols.map((s) => [s, perSym[s].data_gaps])), family_n: T.N_FAMILY, assumptions: E.ASSUMPTIONS, powered_min_oos_grids: opts.minOosGrids || T.MIN_OOS_GRIDS,
      ...decideFromSymbols(perSym, { capital, minOosGrids: opts.minOosGrids, fromT: splits.isStart || 0 }) };
    emit('decision.json', decision);
  } else {
    emit('SMOKE.json', { spec: SPEC, note: 'smoke slice: no selection, no DSR/PBO, no verdict', slice: opts.slice,
      bars_15m: Object.fromEntries(symbols.map((s) => [s, perSym[s].bars_15m])) });
  }
  const sums = `${Object.keys(files).sort().map((n) => `${files[n]}  ${n}`).join('\n')}\n`;
  writeNew(path.join(opts.outDir, 'SHA256SUMS'), sums);
  // meta (timing, pass label): outside SHA256SUMS on purpose; pass A and pass B differ only here
  const metaName = `RUN_META.${pass}.json`;
  if (!fs.existsSync(path.join(opts.outDir, metaName))) {
    fs.writeFileSync(path.join(opts.outDir, metaName), `${JSON.stringify({ pass, node: process.version, wall_ms: Date.now() - t0, per_symbol_ms: timing, smoke }, null, 1)}\n`, { flag: 'wx' });
  }
  return { smoke, decision, files, perSym };
}

/** G-AB: pass A and pass B directories must carry identical SHA256SUMS (same files, same bytes). Writes AB_SEAL.json next to them. */
function sealAB(dirA, dirB, outFile) {
  const a = fs.readFileSync(path.join(dirA, 'SHA256SUMS'), 'utf8'); const b = fs.readFileSync(path.join(dirB, 'SHA256SUMS'), 'utf8');
  const doc = { gate: 'G-AB', state: a === b ? 'PASSED' : 'FAILED', sha256sums_A: sha256Text(a), sha256sums_B: sha256Text(b), files: a.trim().split('\n').length };
  if (outFile) writeNew(outFile, `${JSON.stringify(doc, null, 1)}\n`);
  return doc;
}

module.exports = { isScore, argmaxLowest, ENGINE_VERSION, SPEC, DEFAULTS, configs, runSymbol, pooledReturns, decideFromSymbols, runPass, sealAB, writeNew };
