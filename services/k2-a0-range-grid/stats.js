'use strict';

/**
 * K2 A0 CRYPTO_RANGE_GRID_V1: metrics, DSR, PBO and the decision rule (freeze page sections 4 and 5; rulings 1 and 4 win).
 * Pure functions, no clock, no I/O.
 */

const N_PRIOR = 99; // ruling 1 (not 114)
const N_NEW = 162; // 81 combinations x 2 symbols
const N_FAMILY = N_PRIOR + N_NEW; // 261 (not 276)
const DSR_MIN = 0.95;
const PBO_MAX = 0.5;
const VETO_LINE = 0.05;
const TOUCHING_LOW = 0.046;
// ASSUMPTION: the page says "power sufficient" without a number. A verdict 不做 needs at least this many completed grids per symbol in the OOS window.
const MIN_OOS_GRIDS = 30;
const IS_END = Date.parse('2023-12-31T00:00:00Z');
const OOS_START = Date.parse('2024-01-01T00:00:00Z');

// ---------- normal distribution ----------
function erfc(x) {
  // W. J. Cody style rational approximation is long; use the Numerical Recipes erfc Chebyshev fit (fractional error < 1.2e-7) refined by one
  // series/continued-fraction evaluation to ~1e-15 below.
  const ax = Math.abs(x);
  let v;
  if (ax < 2.5) { // Maclaurin series of erf
    let term = ax; let s = ax; let k = 0;
    while (Math.abs(term) > 1e-18 * Math.abs(s) && k < 200) { k += 1; term *= -(ax * ax) / k; s += term / (2 * k + 1); }
    v = 1 - (2 / Math.sqrt(Math.PI)) * s;
  } else { // continued fraction for erfc
    let f = 0;
    for (let k = 60; k >= 1; k -= 1) f = (k / 2) / (ax + f);
    v = Math.exp(-ax * ax) / Math.sqrt(Math.PI) / (ax + f);
  }
  return x >= 0 ? v : 2 - v;
}
const normCdf = (x) => 0.5 * erfc(-x / Math.SQRT2);

function normInv(p) {
  if (!(p > 0 && p < 1)) return p === 0 ? -Infinity : p === 1 ? Infinity : NaN;
  // Acklam's rational approximation, then Newton/Halley refinement against normCdf
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  let x;
  if (p < 0.02425) { const q = Math.sqrt(-2 * Math.log(p)); x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  else if (p > 1 - 0.02425) { const q = Math.sqrt(-2 * Math.log(1 - p)); x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  else { const q = p - 0.5; const r = q * q; x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1); }
  for (let i = 0; i < 3; i += 1) {
    const e = normCdf(x) - p; const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
    x -= u / (1 + (x * u) / 2);
  }
  return x;
}

// ---------- series statistics ----------
function moments(r) {
  const T = r.length; let m = 0; for (const x of r) m += x; m /= T;
  let m2 = 0; let m3 = 0; let m4 = 0;
  for (const x of r) { const e = x - m; m2 += e * e; m3 += e * e * e; m4 += e * e * e * e; }
  m2 /= T; m3 /= T; m4 /= T;
  const sd = Math.sqrt(m2 * (T / (T - 1)));
  return { T, mean: m, sd, skew: m2 > 0 ? m3 / Math.pow(m2, 1.5) : 0, kurt: m2 > 0 ? m4 / (m2 * m2) : 3 };
}

const sharpe = (r) => { const s = moments(r); return s.sd > 0 ? s.mean / s.sd : 0; };

/**
 * Deflated Sharpe Ratio (Bailey and Lopez de Prado 2014). sr = the selected series' non-annualised Sharpe, T observations, skew, kurt (raw),
 * N trials, trialSharpeVar = variance of the trials' Sharpe ratios.
 */
function dsr({ sr, T, skew, kurt, N, trialSharpeVar }) {
  const EG = 0.5772156649015329;
  const sr0 = Math.sqrt(trialSharpeVar) * ((1 - EG) * normInv(1 - 1 / N) + EG * normInv(1 - 1 / (N * Math.E)));
  const den = Math.sqrt(1 - skew * sr + ((kurt - 1) / 4) * sr * sr);
  const z = ((sr - sr0) * Math.sqrt(T - 1)) / den;
  return { sr0, z, dsr: normCdf(z) };
}

/**
 * PBO by CSCV (Bailey, Borwein, Lopez de Prado, Zhu). M = array of series (one per configuration, equal length). S even number of blocks.
 * Metric = Sharpe on each half. Returns {pbo, combos, logits summary}.
 */
function pbo(M, S = 16) {
  const nCfg = M.length; const Tall = M[0].length; const per = Math.floor(Tall / S); const T0 = Tall - per * S;
  const sums = []; const sqs = [];
  for (let c = 0; c < nCfg; c += 1) {
    const sa = new Float64Array(S); const sq = new Float64Array(S);
    for (let b = 0; b < S; b += 1) { let s = 0; let q = 0; for (let t = T0 + b * per; t < T0 + (b + 1) * per; t += 1) { const x = M[c][t]; s += x; q += x * x; } sa[b] = s; sq[b] = q; }
    sums.push(sa); sqs.push(sq);
  }
  const half = S / 2; const nobs = per * half;
  const sr = (s, q) => { const m = s / nobs; const v = (q - nobs * m * m) / (nobs - 1); return v > 0 ? m / Math.sqrt(v) : 0; };
  let combos = 0; let le0 = 0; let lam = 0;
  const sel = new Array(half);
  const rec = (start, depth) => {
    if (depth === half) {
      combos += 1;
      const inb = new Uint8Array(S); for (const b of sel) inb[b] = 1;
      let best = -1; let bestSr = -Infinity; const oosSr = new Array(nCfg);
      for (let c = 0; c < nCfg; c += 1) {
        let sI = 0; let qI = 0; let sO = 0; let qO = 0;
        for (let b = 0; b < S; b += 1) { if (inb[b]) { sI += sums[c][b]; qI += sqs[c][b]; } else { sO += sums[c][b]; qO += sqs[c][b]; } }
        const si = sr(sI, qI); oosSr[c] = sr(sO, qO);
        if (si > bestSr) { bestSr = si; best = c; }
      }
      // relative rank of the IS-best configuration in the OOS ranking (average rank for ties), w in (0, 1)
      let below = 0; let equal = 0;
      for (let c = 0; c < nCfg; c += 1) { if (oosSr[c] < oosSr[best]) below += 1; else if (oosSr[c] === oosSr[best]) equal += 1; }
      const rank = below + (equal + 1) / 2; const w = rank / (nCfg + 1);
      const logit = Math.log(w / (1 - w)); lam += logit; if (logit <= 0) le0 += 1;
      return;
    }
    for (let b = start; b < S; b += 1) { sel[depth] = b; rec(b + 1, depth + 1); }
  };
  rec(0, 0);
  return { pbo: le0 / combos, combos, blocks: S, mean_logit: lam / combos };
}

// ---------- period metrics ----------
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Net return, max drawdown (of the daily-marked equity, fraction of the running peak) over the daily indices [a, b]. eq0 = equity before day a. */
function periodMetrics(eq, a, b, eq0, K) {
  let peak = eq0; let mdd = 0;
  for (let d = a; d <= b; d += 1) { if (eq[d] > peak) peak = eq[d]; const dd = peak > 0 ? (peak - eq[d]) / peak : 0; if (dd > mdd) mdd = dd; }
  const end = b >= a ? eq[b] : eq0;
  return { ret: (end - eq0) / K, max_dd: mdd };
}

/** Daily index ranges of the frozen splits. */
function splitRanges(dayT, splits = { isEnd: IS_END, oosStart: OOS_START }) {
  const n = dayT.length; let isEnd = -1; let oosStart = n; let isFrom = 0;
  if (splits.isStart) { isFrom = n; for (let d = 0; d < n; d += 1) { if (dayT[d] >= splits.isStart) { isFrom = d; break; } } } // ADDENDUM_1 s3: unverified supplement -> IS starts at the table start
  for (let d = 0; d < n; d += 1) { if (dayT[d] <= splits.isEnd) isEnd = d; if (dayT[d] >= splits.oosStart && oosStart === n) oosStart = d; }
  return { IS: [isFrom, isEnd], OOS: [oosStart, n - 1], FULL: [0, n - 1] };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const x = (sorted.length - 1) * p; const lo = Math.floor(x); const hi = Math.ceil(x);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (x - lo);
}

/** Section 4 readings for one configuration on one symbol: returns per period, grid result distribution, stop reasons, by year. */
function configReadings({ sim, simStress, dayT, closes, firstOpen, K, fee, splits }) {
  const R = splitRanges(dayT, splits);
  const eq = sim.eq; const holdEq = new Float64Array(dayT.length);
  const refAt = (a) => (a > 0 ? closes[a - 1] : firstOpen);
  const out = { periods: {} };
  for (const [name, [a, b]] of Object.entries(R)) {
    if (b < a) { out.periods[name] = null; continue; }
    const e0 = a > 0 ? eq[a - 1] : K; const s0 = a > 0 ? simStress.eq[a - 1] : K;
    const ref = refAt(a);
    for (let d = a; d <= b; d += 1) holdEq[d] = K * (closes[d] / ref);
    const g = periodMetrics(eq, a, b, e0, K); const st = periodMetrics(simStress.eq, a, b, s0, K);
    const holdEnd = (K * (closes[b] / ref) * (1 - fee)) / (1 + fee); // one entry and one exit fee
    const hm = periodMetrics(holdEq, a, b, K, K);
    const gridsIn = sim.grids.filter((x) => x.end_day >= a && x.end_day <= b);
    const dep = gridsIn.length ? gridsIn.reduce((s, x) => s + x.max_cost, 0) / gridsIn.length : 0; // report-only comparator: mean capital a grid actually commits (all cells filled)
    let inM = 0; for (let d = a; d <= b; d += 1) inM += sim.inMarket[d];
    out.periods[name] = { grid_ret: g.ret, grid_max_dd: g.max_dd, stress_ret: st.ret, stress_max_dd: st.max_dd, hold_ret: (holdEnd - K) / K, hold_max_dd: hm.max_dd,
      no_trade_ret: 0, deployed_capital_mean: dep, grid_ret_on_deployed: dep > 0 ? (g.ret * K) / dep : null, // REPORT ONLY, not decisional (AMENDMENT_2 s3 Q4)
      grids: gridsIn.length, days_in_market: inM, days: b - a + 1 };
  }
  const pn = sim.grids.map((g) => g.pnl).sort((x, y) => x - y);
  out.grid_pnl = { count: pn.length, min: pn[0] ?? null, p25: percentile(pn, 0.25), median: percentile(pn, 0.5), p75: percentile(pn, 0.75), max: pn[pn.length - 1] ?? null,
    mean: pn.length ? pn.reduce((s, x) => s + x, 0) / pn.length : null };
  out.stop_reasons = {}; for (const g of sim.grids) out.stop_reasons[g.reason] = (out.stop_reasons[g.reason] || 0) + 1;
  const years = {};
  for (let d = 0; d < dayT.length; d += 1) {
    const y = new Date(dayT[d]).getUTCFullYear(); const e = years[y] || (years[y] = { first: d, last: d }); e.last = d;
  }
  out.by_year = {};
  for (const [y, { first, last }] of Object.entries(years)) {
    const e0 = first > 0 ? eq[first - 1] : K;
    out.by_year[y] = { grid_ret: (eq[last] - e0) / K, hold_ret: closes[last] / refAt(first) - 1, grids: sim.grids.filter((g) => new Date(g.end_ts).getUTCFullYear() === Number(y)).length };
  }
  out.risk = { grids: sim.grids.length, max_loss_ratio: sim.grids.reduce((m, g) => Math.max(m, g.loss_ratio), 0),
    max_worst_loss_ratio: sim.grids.reduce((m, g) => Math.max(m, g.worst_loss_ratio), 0), loss_over_risk: sim.grids.filter((g) => g.loss_ratio > 1.0000001).length };
  out.skipped = sim.skipped;
  out.gap = { grids_across_gap: sim.grids.filter((g) => g.gap_crossings > 0).length, gap_crossings: sim.grids.reduce((s, g) => s + g.gap_crossings, 0) };
  return out;
}

// ---------- decision (section 5) ----------
/**
 * Inputs: per-symbol selected-group OOS readings {BTCUSDT: periods.OOS...}, dsrResult, pboResult, lines {state: 'PASSED'|'FAILED'|'BLOCKED', ...}.
 * Order: gates -> risk veto -> 做 -> 不做 -> 暂停. "Insufficient evidence" never lands on 不做 (Owner 11-23 b).
 */
function decide({ selectedOos, dsrValue, pboValue, lines, minOosGrids = MIN_OOS_GRIDS }) {
  const syms = Object.keys(selectedOos);
  const reasons = [];
  const beatHold = syms.every((s) => selectedOos[s].grid_ret > selectedOos[s].hold_ret);
  const beatNoTrade = syms.every((s) => selectedOos[s].grid_ret > 0);
  const stressPositive = syms.every((s) => selectedOos[s].stress_ret > 0);
  const worseNoTrade = syms.every((s) => selectedOos[s].grid_ret < 0);
  const powered = syms.every((s) => selectedOos[s].grids >= minOosGrids);
  const checks = { beat_hold_both: beatHold, beat_no_trade_both: beatNoTrade, dsr_ok: dsrValue >= DSR_MIN, pbo_ok: pboValue <= PBO_MAX,
    stress_positive_both: stressPositive, worse_than_no_trade_both: worseNoTrade, powered };
  const wouldBe = () => {
    if (checks.beat_hold_both && checks.beat_no_trade_both && checks.dsr_ok && checks.pbo_ok && checks.stress_positive_both) return '做';
    if (checks.worse_than_no_trade_both && checks.powered) return '不做';
    return '暂停';
  };
  if (!lines || lines.state === 'BLOCKED') {
    return { verdict: 'BLOCKED', verdict_zh: '风险否决未判定', reasons: ['G-LINES BLOCKED (risk veto undecided): ' + ((lines && lines.reason) || 'no lines reading')], checks,
      // while BLOCKED no output carries a decision verdict (AMENDMENT_3 s3): the "would be" reading uses English tokens and is non-decisional
      would_be_non_decisional: { DO: 'WOULD_BE_DO', DONT: 'WOULD_BE_DONT', PAUSE: 'WOULD_BE_PAUSE' }[{ '做': 'DO', '不做': 'DONT', '暂停': 'PAUSE' }[wouldBe()]] };
  }
  if (lines.state === 'FAILED') {
    return { verdict: '不做', reasons: ['RISK_VETO ' + (lines.detail || 'H1 or H2 failed')], checks, veto: true, verdict_if_lines_pass: wouldBe() };
  }
  const v = wouldBe();
  reasons.push(v === '做' ? 'all 做 conditions met' : v === '不做' ? 'worse than no-trade on both symbols with sufficient power' : 'neither 做 nor 不做 conditions met (INSUFFICIENT is never 不做)');
  return { verdict: v, reasons, checks, veto: false };
}

module.exports = { N_PRIOR, N_NEW, N_FAMILY, DSR_MIN, PBO_MAX, VETO_LINE, TOUCHING_LOW, MIN_OOS_GRIDS, IS_END, OOS_START, erfc, normCdf, normInv, moments, sharpe, dsr, pbo,
  periodMetrics, splitRanges, configReadings, decide, ymd, percentile };
