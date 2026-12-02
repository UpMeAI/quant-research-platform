'use strict';

/**
 * K2 A0 CRYPTO_RANGE_GRID_V1: engine (freeze page 6fa7e81c..., sections 2 and 3). Pure functions over the arrays of data.js.
 *   - CRYPTO_RANGE_LABEL_V1 (section 2.1): a day-D label uses D's UTC close at the latest and takes effect from D+1.
 *   - CRYPTO_SPOT_RANGE_GRID_V1 (section 2.2): spot range grid simulated on 15m bars.
 * No clock, no network, no DB. Deterministic: same input bytes, same output bytes.
 *
 * ASSUMPTIONS and readings of the frozen text are listed in ASSUMPTIONS below and repeated in every result file; the PR body lists the
 * open questions they answer (what the freeze page does not say exactly).
 */

const { BAR_MS, DAY_MS, H4_MS, aggregate } = require('./data');

const LABEL = { UNKNOWN: 0, RANGE: 1, TREND_UP: 2, TREND_DOWN: 3 };
const LABEL_CHAR = ['?', 'R', 'U', 'D'];

// section 3: 4 parameters x 3 values = 81 combinations
const GRID_PARAMS = {
  N: [10, 20, 30],
  X: [0.08, 0.12, 0.16],
  A: [15, 20, 25],
  S: [0.5, 0.75, 1.0],
};
// fixed parameters (section 3)
const FIXED = { touches: 2, inset: 0.10, stopAtr1d: 1, feeSide: 0.001, stressMultiplier: 2, riskPerGrid: 150.75, thirds: 3, minCostMultiple: 3 };

const ASSUMPTIONS = {
  fee_side: '0.1% per side is an ASSUMPTION (account tier unverified, freeze ruling 3); the 2x stress covers it',
  risk_multiplier_m: 'm = 1 unless supplied: the C17 Kelly multiplier m is not part of the research inputs; risk per grid = 150.75 x m',
  sleeve_capital: 'sleeve capital K (USDT, per symbol) is a runner parameter (default 10000): the freeze page names no capital; hold and grid use the same K',
  touch_count: 'touches = distinct episodes (consecutive daily bars in the zone count once) of a daily bar reaching the upper / lower third',
  grid_spacing: 'n = floor(width / (S x ATR4H at start)); the realised spacing is width / n so the grid covers the range exactly; the spacing is never below 3 x one-side cost x mid price (the 2x stress keeps the base-cost geometry)',
  stop_line: 'the stop line is range lower edge - 1 x ATR(1D) (or upper edge + 1 x ATR(1D)) with the ATR(1D) read at grid start, so the sizing worst case and the stop coincide',
  one_direction_per_bar: 'a 15m bar fills in one direction only: the side whose next order is nearer to the bar open (ties: buys); all crossed levels of that side fill, at their order prices',
  initial_inventory: 'AMENDMENT_3 s1: a range opens a grid only at the first 15m bar of its day whose open is within the range midpoint +- one realised spacing; cells whose midpoint is above the range midpoint hold inventory bought at that open; a range with no such open is not opened (counted)',
  fomc_day: 'ADDENDUM_1: routine meetings (all, as two-day meetings): stop at the first bar of decision day - 2 (00:00 UTC), no start on decision day - 2 .. decision day; unscheduled: first 15m open at or after announcedAt; a meeting cancelled before its stop point is dropped',
  data_gap: 'DATA_RULES_AMENDMENT_1 s3: a hole in the 15m klines (153 missing bars, 15 holes) is never filled, interpolated or stitched; no new grid in a day covered by a hole; an open grid stays open and its orders are judged on the first bar after the hole, downside (adverse) side first; windows count the bars actually available',
  short_bars: 'DATA_RULES_AMENDMENT_1 s2: usable time of a bar = max(stored close_time, open + 900000 ms - 1 ms), the later; aggregated bars are available at the UTC period end',
  restart: 'a new grid never starts at the open where the previous one stopped; the earliest restart is the next UTC day',
  daily_marks: 'equity and drawdown are marked at the last 15m close of every UTC day',
  end_of_data: 'an open grid at the end of the data is closed at the last close (reason END_OF_DATA), fee applied',
};

const sum = (a) => { let s = 0; for (const x of a) s += x; return s; };

// ---------- indicators (Wilder) ----------
function trueRange(h, l, c, i) {
  if (i === 0) return h[0] - l[0];
  return Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
}

function atrWilder(h, l, c, p = 14) {
  const n = h.length; const out = new Array(n).fill(NaN);
  if (n <= p) return out;
  let a = 0;
  for (let i = 1; i <= p; i += 1) a += trueRange(h, l, c, i);
  a /= p; out[p] = a;
  for (let i = p + 1; i < n; i += 1) { a = (a * (p - 1) + trueRange(h, l, c, i)) / p; out[i] = a; }
  return out;
}

function adxWilder(h, l, c, p = 14) {
  const n = h.length; const out = new Array(n).fill(NaN);
  if (n < 2 * p) return out;
  const tr = new Array(n).fill(0); const pdm = new Array(n).fill(0); const mdm = new Array(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    const up = h[i] - h[i - 1]; const dn = l[i - 1] - l[i];
    pdm[i] = up > dn && up > 0 ? up : 0; mdm[i] = dn > up && dn > 0 ? dn : 0; tr[i] = trueRange(h, l, c, i);
  }
  let sTR = 0; let sP = 0; let sM = 0;
  for (let i = 1; i <= p; i += 1) { sTR += tr[i]; sP += pdm[i]; sM += mdm[i]; }
  const dx = new Array(n).fill(NaN);
  const dxAt = (i) => {
    const pdi = sTR > 0 ? (100 * sP) / sTR : 0; const mdi = sTR > 0 ? (100 * sM) / sTR : 0;
    dx[i] = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
  };
  dxAt(p);
  for (let i = p + 1; i < n; i += 1) {
    sTR = sTR - sTR / p + tr[i]; sP = sP - sP / p + pdm[i]; sM = sM - sM / p + mdm[i]; dxAt(i);
  }
  let adx = 0;
  for (let i = p; i <= 2 * p - 1; i += 1) adx += dx[i];
  adx /= p; out[2 * p - 1] = adx;
  for (let i = 2 * p; i < n; i += 1) { adx = (adx * (p - 1) + dx[i]) / p; out[i] = adx; }
  return out;
}

function emaSeeded(c, p) {
  const n = c.length; const out = new Array(n).fill(NaN);
  if (n < p) return out;
  let e = 0; for (let i = 0; i < p; i += 1) e += c[i];
  e /= p; out[p - 1] = e;
  const k = 2 / (p + 1);
  for (let i = p; i < n; i += 1) { e = c[i] * k + e * (1 - k); out[i] = e; }
  return out;
}

/** Everything derived from the 15m series that does not depend on the 81 parameters. All of it is PIT by construction (see availableAt). */
function prepare(k) {
  const daily = aggregate(k, DAY_MS);
  const h4 = aggregate(k, H4_MS);
  const ind = {
    adx: adxWilder(daily.h, daily.l, daily.c, 14),
    ema50: emaSeeded(daily.c, 50),
    atr1d: atrWilder(daily.h, daily.l, daily.c, 14),
    atr4h: atrWilder(h4.h, h4.l, h4.c, 14),
  };
  // index of the last 4H bar already closed at the start of each UTC day
  const h4AtDay = new Array(daily.n).fill(-1);
  let j = -1;
  for (let d = 0; d < daily.n; d += 1) {
    while (j + 1 < h4.n && h4.availableAt[j + 1] <= daily.t[d]) j += 1;
    h4AtDay[d] = j;
  }
  return { k, daily, h4, ind, h4AtDay };
}

// ---------- RANGE label (section 2.1) ----------
function episodes(flags) {
  let e = 0; let prev = false;
  for (const f of flags) { if (f && !prev) e += 1; prev = f; }
  return e;
}

/**
 * Label of every daily bar d, computed from bars <= d (the day-d close is known at d's end; the label takes effect at day d+1 00:00).
 * Returns {code: Uint8Array, hi, lo (window extremes, NaN unless the window exists), breakouts: [[dayIndex, 'UP'|'DOWN']]}.
 */
function labelDays(P, { N, X, A, touches = FIXED.touches }) {
  const { daily, ind } = P; const n = daily.n;
  const code = new Uint8Array(n); const hi = new Array(n).fill(NaN); const lo = new Array(n).fill(NaN); const breakouts = [];
  for (let d = 0; d < n; d += 1) {
    // BREAKOUT event: the daily close outside the range of the N previous days
    if (d >= N) {
      let H0 = -Infinity; let L0 = Infinity;
      for (let w = d - N; w < d; w += 1) { if (daily.h[w] > H0) H0 = daily.h[w]; if (daily.l[w] < L0) L0 = daily.l[w]; }
      if (daily.c[d] > H0) breakouts.push([d, 'UP']); else if (daily.c[d] < L0) breakouts.push([d, 'DOWN']);
    }
    // F10: the RANGE rule (freeze 2.1 items 1-3) uses width, ADX and touches only: no EMA50 warm-up for RANGE; EMA50 is needed for the trend labels only
    if (d < N - 1 || !Number.isFinite(ind.adx[d])) { code[d] = LABEL.UNKNOWN; continue; }
    let H = -Infinity; let L = Infinity;
    for (let w = d - N + 1; w <= d; w += 1) { if (daily.h[w] > H) H = daily.h[w]; if (daily.l[w] < L) L = daily.l[w]; }
    const W = H - L; const mid = (H + L) / 2;
    const upZone = L + (2 * W) / 3; const loZone = L + W / 3;
    const upFlags = []; const loFlags = [];
    for (let w = d - N + 1; w <= d; w += 1) { upFlags.push(daily.h[w] >= upZone); loFlags.push(daily.l[w] <= loZone); }
    const isRange = W / mid <= X && ind.adx[d] < A && episodes(upFlags) >= touches && episodes(loFlags) >= touches;
    if (isRange) { code[d] = LABEL.RANGE; hi[d] = H; lo[d] = L; continue; }
    if (!Number.isFinite(ind.ema50[d])) code[d] = LABEL.UNKNOWN;
    else if (ind.adx[d] >= A && daily.c[d] > ind.ema50[d]) code[d] = LABEL.TREND_UP;
    else if (ind.adx[d] >= A && daily.c[d] < ind.ema50[d]) code[d] = LABEL.TREND_DOWN;
    else code[d] = LABEL.UNKNOWN;
  }
  return { code, hi, lo, breakouts };
}

// ---------- grid sizing (section 2.2 "risk") ----------
/**
 * Quantity per cell (base units) so that, with every cell filled, a fall to pStop = lower edge - 1 x ATR(1D) and a sale there
 * loses exactly `risk` (fees included, base fee). entries[j] = fill price of cell j.
 */
function riskQty(entries, pStop, risk, fee = FIXED.feeSide) {
  let per = 0;
  for (const e of entries) per += e * (1 + fee) - pStop * (1 - fee);
  return per > 0 ? risk / per : 0;
}

// ---------- the grid simulator ----------
// AMENDMENT_2 ADDENDUM_1 s1: fomcDays = decision days (UTC midnight); every routine meeting is treated as a two-day meeting: stop at decision day - 2, 00:00 UTC,
// no start on decision day - 2 .. decision day.
function fomcBlackout(dayStart, fomcDays) {
  for (const m of fomcDays) { if (dayStart >= m - 2 * DAY_MS && dayStart <= m) return true; if (m - 2 * DAY_MS > dayStart) break; }
  return false;
}

/**
 * Simulate one parameter combination on one symbol.
 * opts: {capital, feeSide (the cost actually paid), risk (150.75 x m), fomcDays [decision days, ms], fomcUnscheduled [announcedAt, ms], noStartBefore [ms],
 *   stopMode ('TOUCH' default: intraday touch, AMENDMENT_2 s1; 'DAILY_CLOSE' = the literal freeze reading, sensitivity only), keepFills}
 * Opening (AMENDMENT_3 s1): a range, valid for the UTC day it takes effect, opens a grid at the first 15m bar whose open is within the range midpoint
 * +- one realised grid spacing; the half position is bought at that open. A range with no such open is not opened (skipped.unopened_range).
 * Returns {eq: Float64Array per daily bar (USDT), inMarket, grids: [...], skipped: {...}}.
 */
function simulate(P, labels, S, opts) {
  const { k, daily, ind, h4AtDay } = P;
  const K = opts.capital; const fee = opts.feeSide; const risk = opts.risk; const fomcDays = opts.fomcDays || []; const unsch = (opts.fomcUnscheduled || []).slice().sort((a, b) => a - b);
  const touch = (opts.stopMode || 'TOUCH') === 'TOUCH'; const noStartBefore = opts.noStartBefore || 0;
  const baseFee = FIXED.feeSide;
  const nd = daily.n;
  const eq = new Float64Array(nd); const inMarket = new Uint8Array(nd);
  const grids = []; const skipped = { too_narrow: 0, no_atr: 0, no_cash: 0, fomc: 0, gap_day: 0, before_start: 0, unopened_range: 0 };
  let cash = K; let act = null;
  const unschedHit = (i) => { const prevT = i > 0 ? k.t[i - 1] : -Infinity; const a = unsch.find((x) => x > prevT); return a !== undefined && a <= k.t[i]; };

  const closeGrid = (px, idx, reason, d) => {
    cash += act.units * px * (1 - fee);
    if (opts.keepFills) act.fills.push([k.t[idx], 'S', px, act.units, reason]);
    act.units = 0;
    const g = act.rec;
    g.end_ts = k.t[idx]; g.end_day = d; g.reason = reason; g.pnl = cash - g.cash0; g.loss_ratio = g.pnl < 0 ? -g.pnl / risk : 0;
    g.worst_loss_ratio = g.worst / risk; delete g.worst;
    if (opts.keepFills) g.fills = act.fills;
    grids.push(g); act = null;
  };

  for (let d = 0; d < nd; d += 1) {
    const i0 = daily.first[d];
    const iEnd = d + 1 < nd ? daily.first[d + 1] - 1 : k.n - 1;
    let stoppedNow = false; let range = null;
    // DATA_RULES_AMENDMENT_1 s3: a hole is never filled or stitched; an open grid stays open and its orders are judged on the first bar after the hole
    const afterGap = i0 > 0 && k.t[i0] - k.t[i0 - 1] !== BAR_MS;
    if (act && afterGap) act.rec.gap_crossings += 1;
    const gapDay = daily.count[d] < DAY_MS / BAR_MS || afterGap;
    if (d >= 1) {
      const lab = labels.code[d - 1]; // windows count the bars actually available: the previous available day is day d - 1
      if (act) {
        let reason = null;
        if (act.pending) reason = act.pending; // a touch on the last bar of the previous day: sell at this open
        else if (!touch && daily.c[d - 1] < act.stopLo) reason = 'BREAKOUT_DOWN';
        else if (!touch && daily.c[d - 1] > act.stopHi) reason = 'BREAKOUT_UP';
        else if (fomcBlackout(daily.t[d], fomcDays)) reason = 'FOMC';
        else if (lab !== LABEL.RANGE) reason = 'LABEL_END';
        if (reason) { closeGrid(k.o[i0], i0, reason, d); stoppedNow = true; }
      }
      if (!act && !stoppedNow && lab === LABEL.RANGE) {
        if (daily.t[d] < noStartBefore) skipped.before_start += 1;
        else if (fomcBlackout(daily.t[d], fomcDays)) skipped.fomc += 1;
        else if (gapDay) skipped.gap_day += 1; // amendment s3: no new cycle in a day covered by a hole
        else range = prepareRange(d);
      }
    }
    if (act) inMarket[d] = 1;
    if (act || range) {
      for (let i = i0; i <= iEnd; i += 1) {
        if (act) {
          if (act.pending) { closeGrid(k.o[i], i, act.pending, d); break; }
          if (unschedHit(i)) { closeGrid(k.o[i], i, 'FOMC_UNSCHEDULED', d); break; }
        } else {
          if (unschedHit(i)) break; // the range is void from the announcement on
          if (Math.abs(k.o[i] - range.mid) > range.gs) continue; // AMENDMENT_3 s1: open only within mid +- one realised spacing
          act = openGrid(range, d, i);
          range = null;
          if (!act) break;
          inMarket[d] = 1;
        }
        const g = act;
        const gapBefore = i > i0 && k.t[i] - k.t[i - 1] !== BAR_MS;
        if (gapBefore) g.rec.gap_crossings += 1;
        const O = k.o[i]; const Hh = k.h[i]; const Ll = k.l[i];
        const buyPx = g.m > 0 ? g.L[g.m - 1] : -Infinity; const sellPx = g.m < g.n ? g.L[g.m + 1] : Infinity;
        const canBuy = Ll <= buyPx; const canSell = Hh >= sellPx;
        const stopDown = touch && Ll <= g.stopLo; const stopUp = touch && Hh >= g.stopHi;
        if (stopDown && canBuy) doBuys(g, Ll, k.t[i]); // AMENDMENT_2 s1: a bar that touches the lower stop line trades its downside (adverse) side
        else if (stopUp && !stopDown && canSell) doSells(g, Hh, k.t[i]);
        else if (stopDown) { /* every cell already holds: nothing to buy, and no sale on a bar that touched the lower stop */ }
        else if (canBuy && canSell) {
          // first bar after a hole: the adverse (downside) side first, amendment s3; otherwise the side nearer the open
          if (gapBefore || (i === i0 && afterGap) || O - buyPx <= sellPx - O) doBuys(g, Ll, k.t[i]); else doSells(g, Hh, k.t[i]);
        } else if (canBuy) doBuys(g, Ll, k.t[i]);
        else if (canSell) doSells(g, Hh, k.t[i]);
        const worst = g.rec.cash0 - (cash + g.units * Ll);
        if (worst > g.rec.worst) g.rec.worst = worst;
        if (stopDown) g.pending = 'STOP_TOUCH_DOWN'; else if (stopUp) g.pending = 'STOP_TOUCH_UP'; // sell all at the next 15m open
      }
      if (range) skipped.unopened_range += 1; // the range never got an open within mid +- one spacing
    }
    eq[d] = cash + (act ? act.units * k.c[iEnd] : 0);
  }
  if (act) {
    const last = k.n - 1; const dl = nd - 1;
    closeGrid(k.c[last], last, 'END_OF_DATA', dl);
    eq[dl] = cash;
  }
  return { eq, inMarket, grids, skipped };

  function doBuys(g, low, ts) {
    while (g.m > 0 && low <= g.L[g.m - 1]) {
      const px = g.L[g.m - 1];
      cash -= g.q * px * (1 + fee); g.units += g.q; g.m -= 1; g.rec.buys += 1;
      if (opts.keepFills) g.fills.push([ts, 'B', px, g.q]);
    }
  }
  function doSells(g, high, ts) {
    while (g.m < g.n && high >= g.L[g.m + 1]) {
      const px = g.L[g.m + 1];
      cash += g.q * px * (1 - fee); g.units -= g.q; g.m += 1; g.rec.sells += 1;
      if (opts.keepFills) g.fills.push([ts, 'S', px, g.q]);
    }
  }

  // the geometry of the day's range (no price needed): window extremes of day d-1, 10% inset, spacing, cells
  function prepareRange(d) {
    const w = d - 1;
    const H = labels.hi[w]; const L = labels.lo[w];
    const a4 = ind.atr4h[h4AtDay[d]]; const a1 = ind.atr1d[w];
    if (!Number.isFinite(a4) || !Number.isFinite(a1) || !Number.isFinite(H)) { skipped.no_atr += 1; return null; }
    const W = H - L; const lo = L + FIXED.inset * W; const hi = H - FIXED.inset * W;
    const mid = (lo + hi) / 2; const width = hi - lo;
    const g0 = Math.max(S * a4, FIXED.minCostMultiple * baseFee * mid);
    const n = Math.floor(width / g0);
    if (n < 2) { skipped.too_narrow += 1; return null; }
    const gs = width / n;
    const Lv = new Array(n + 1); for (let j = 0; j <= n; j += 1) Lv[j] = lo + j * gs;
    let m = 0; for (let j = 0; j < n; j += 1) { if (lo + (j + 0.5) * gs <= mid) m += 1; }
    return { lo, hi, mid, gs, n, m, Lv, a4, a1 };
  }

  // open the grid at bar i: the half position is bought at that open
  function openGrid(R, d, i) {
    const p0 = k.o[i];
    const { lo, hi, n, m, gs, Lv, a4, a1 } = R;
    const entries = []; for (let j = 0; j < n; j += 1) entries.push(j < m ? Lv[j] : p0);
    const pStop = lo - FIXED.stopAtr1d * a1;
    const qRisk = riskQty(entries, pStop, risk, baseFee);
    const maxCash = sum(entries) * (1 + baseFee * FIXED.stressMultiplier);
    const qCap = cash > 0 ? cash / maxCash : 0;
    const q = Math.min(qRisk, qCap);
    if (!(q > 0)) { skipped.no_cash += 1; return null; }
    const cash0 = cash;
    const units = q * (n - m);
    cash -= units * p0 * (1 + fee);
    const rec = { start_ts: k.t[i], start_day: d, lo, hi, n, spacing: gs, q, q_risk: qRisk, q_cap: qCap, p0, atr4h: a4, atr1d: a1, p_stop: pStop,
      risk, cash0, max_cost: q * sum(entries), buys: 0, sells: 0, gap_crossings: 0, initial_units: units, worst: 0 };
    const fills = opts.keepFills ? [[k.t[i], 'B', p0, units, 'INIT']] : null;
    return { rec, L: Lv, n, m, q, units, fills, stopLo: lo - FIXED.stopAtr1d * a1, stopHi: hi + FIXED.stopAtr1d * a1 };
  }
}

/**
 * Independent re-computation of a grid's result from its fill list alone (section 2.2: "use the per-fill recomputation to prove the risk").
 * fills: [ts, 'B'|'S', price, qty, ...]. Returns net cash change (fee per side) and the peak inventory.
 */
function recomputeGrid(fills, fee) {
  let cash = 0; let units = 0; let peak = 0;
  for (const f of fills) {
    if (f[1] === 'B') { cash -= f[2] * f[3] * (1 + fee); units += f[3]; } else { cash += f[2] * f[3] * (1 - fee); units -= f[3]; }
    if (units > peak) peak = units;
  }
  return { pnl: cash, units_end: units, peak_units: peak };
}

module.exports = { LABEL, LABEL_CHAR, GRID_PARAMS, FIXED, ASSUMPTIONS, atrWilder, adxWilder, emaSeeded, prepare, labelDays, riskQty, simulate, recomputeGrid,
  fomcBlackout, BAR_MS };
