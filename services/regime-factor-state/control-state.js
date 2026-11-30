'use strict';

/**
 * The price-only control state (R-REGIME-FACTOR-1 Part II §2; REGIME_FACTOR_SWITCHING_V1.signed.b3e3192a).
 *
 * Index price and index turnover only: the CSI All index (000985.CSI) close and traded amount. No breadth, no
 * correlation, no FX, no valuation, no V6 function. It exists so that the verdict does not rest on a state that was
 * designed after the history it is tested on. The definition below is an uncalibrated prior, frozen before any return
 * is looked at; its sha256 goes into the manifest.
 *
 * PIT: the state on session t is a pure function of bars dated t or earlier (the last 250 open sessions ending at t).
 * Unknown stays unknown: fewer than 250 sessions, a session in the window without a usable bar, or a non-positive
 * turnover makes the state UNKNOWN with the reason, never a filled value.
 */
const crypto = require('node:crypto');

const DEFINITION = Object.freeze({
  schemaVersion: 'RF1_CONTROL_STATE_PRICE_ONLY_V1',
  index: '000985.CSI',
  windowSessions: 250,
  maLongSessions: 200,
  maShortSessions: 50,
  turnoverShortSessions: 20,
  stress: Object.freeze({ drawdownFromHigh250AtMost: -0.25, turnoverRatio20Over250AtLeast: 1.25 }),
  riskOff: 'close < ma200 and not stress',
  neutral: 'close >= ma200 and (close < ma50 or drawdownFromHigh250 <= -0.10)',
  neutralDrawdownAtMost: -0.10,
  riskOn: 'otherwise',
  states: Object.freeze(['RISK_ON', 'NEUTRAL', 'RISK_OFF', 'SYSTEMIC_STRESS']),
});
const DEFINITION_SHA256 = crypto.createHash('sha256').update(JSON.stringify(DEFINITION)).digest('hex');

const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;

/**
 * @param {string[]} sessions ascending open sessions
 * @param {Array<{date:string, close:number, amount:number}>} bars ascending, one per date
 * @returns {Array<object>} one row per session: { date, state, reason, ... }
 */
function controlStateSeries({ sessions, bars }) {
  const byDate = new Map(bars.map((bar) => [bar.date, bar]));
  const n = DEFINITION.windowSessions;
  return sessions.map((date, i) => {
    const row = { date, state: null, reason: null, close: null, ma50: null, ma200: null, drawdownFromHigh250: null, turnoverRatio20Over250: null };
    if (i + 1 < n) return { ...row, reason: 'WINDOW_SESSIONS_INSUFFICIENT' };
    const window = sessions.slice(i + 1 - n, i + 1).map((d) => byDate.get(d));
    if (window.some((bar) => !bar)) return { ...row, reason: 'INDEX_BAR_MISSING_IN_WINDOW' };
    if (window.some((bar) => !(bar.close > 0) || !Number.isFinite(bar.close))) return { ...row, reason: 'INDEX_CLOSE_UNUSABLE_IN_WINDOW' };
    if (window.some((bar) => !(bar.amount > 0) || !Number.isFinite(bar.amount))) return { ...row, reason: 'INDEX_AMOUNT_UNUSABLE_IN_WINDOW' };
    const closes = window.map((bar) => bar.close);
    const amounts = window.map((bar) => bar.amount);
    const close = closes.at(-1);
    const ma200 = mean(closes.slice(-DEFINITION.maLongSessions));
    const ma50 = mean(closes.slice(-DEFINITION.maShortSessions));
    const drawdown = close / Math.max(...closes) - 1;
    const turnoverRatio = mean(amounts.slice(-DEFINITION.turnoverShortSessions)) / mean(amounts);
    let state;
    if (drawdown <= DEFINITION.stress.drawdownFromHigh250AtMost && turnoverRatio >= DEFINITION.stress.turnoverRatio20Over250AtLeast) state = 'SYSTEMIC_STRESS';
    else if (close < ma200) state = 'RISK_OFF';
    else if (close < ma50 || drawdown <= DEFINITION.neutralDrawdownAtMost) state = 'NEUTRAL';
    else state = 'RISK_ON';
    return { date, state, reason: null, close, ma50, ma200, drawdownFromHigh250: drawdown, turnoverRatio20Over250: turnoverRatio };
  });
}

module.exports = { DEFINITION, DEFINITION_SHA256, controlStateSeries };
