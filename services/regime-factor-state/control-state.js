'use strict';

/**
 * The price-only control state: CONTROL_STATE_CN_A_V1 FREEZE_1 (plan-coord, sha256 5458206a2d2e52c8...; replaces the agent
 * draft of #219) with its erratum NOTE_1 (sha256 bce1688c8fb6c3de...) and clarification NOTE_2 (sha256 9e0667cd435fa719...: a gap
 * anywhere in the 200-session window is UNKNOWN, never interpolated). Input: the CSI All Share daily close only.
 *
 *   UP       close_D > MA200_D and MA50_D > MA200_D
 *   DOWN     close_D < MA200_D and MA50_D < MA200_D
 *   MIXED    every other case
 *   UNKNOWN  fewer than 200 sessions of close available, or the close is missing on D
 *
 * MA = simple mean of the last N sessions' closes including D. No turnover, no tuning. The state for D uses closes up to and
 * including D and applies from D+1 (`appliesFrom`). Unknown stays unknown: a close missing anywhere in the 200-session window
 * makes the state UNKNOWN (reason CLOSE_MISSING); nothing is filled.
 *
 * Index code: the freeze text says 000985.SH; the replay DB stores the same index as 000985.CSI (census Q10: no .SH row). NOTE_1
 * fixes the stored code. The mapping is recorded in the definition and in the manifest.
 */
const crypto = require('node:crypto');

const DEFINITION = Object.freeze({
  schemaVersion: 'CONTROL_STATE_CN_A_V1',
  freeze: 'CONTROL_STATE_V1_FREEZE_1.md',
  freezeSha256: '5458206a2d2e52c8258854297518b31e28b39b0fe42bb0b74a80dda21e0e5bc0',
  note1: 'CONTROL_STATE_V1_FREEZE_1.NOTE_1.md',
  note1Sha256: 'bce1688c8fb6c3de8f3d9a788e85ede00ed7176bb5be22a07e4a537a14ed5386',
  note2: 'CONTROL_STATE_V1_FREEZE_1.NOTE_2.md',
  note2Sha256: '9e0667cd435fa71954b95e2d49521b76983af0aacf9a40372e7424ae39d35d42',
  storedIndexCode: '000985.CSI',
  freezeTextIndexCode: '000985.SH',
  input: 'daily close only',
  usesTurnover: false,
  maLongSessions: 200,
  maShortSessions: 50,
  states: Object.freeze(['UP', 'DOWN', 'MIXED', 'UNKNOWN']),
  application: 'state on D uses closes up to and including D; applies from D+1',
});
const DEFINITION_SHA256 = crypto.createHash('sha256').update(JSON.stringify(DEFINITION)).digest('hex');
const INDEX_CODE_MAPPING = Object.freeze({ freezeText: DEFINITION.freezeTextIndexCode, stored: DEFINITION.storedIndexCode,
  basis: 'CONTROL_STATE_V1_FREEZE_1.NOTE_1' });

const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
const usable = (bar) => bar && Number.isFinite(bar.close) && bar.close > 0;

/**
 * @param {string[]} sessions ascending open sessions
 * @param {Array<{date:string, close:number}>} bars one per date
 * @returns {Array<{date, state, reason, appliesFrom, close, ma50, ma200}>} one row per session
 */
function controlStateSeries({ sessions, bars }) {
  const byDate = new Map(bars.map((bar) => [bar.date, bar]));
  const n = DEFINITION.maLongSessions;
  return sessions.map((date, i) => {
    const row = { date, state: null, reason: null, appliesFrom: sessions[i + 1] || null, close: null, ma50: null, ma200: null };
    if (!usable(byDate.get(date))) return { ...row, reason: i + 1 < n ? 'SESSIONS_INSUFFICIENT' : 'CLOSE_MISSING' };
    if (i + 1 < n) return { ...row, reason: 'SESSIONS_INSUFFICIENT' };
    const window = sessions.slice(i + 1 - n, i + 1).map((d) => byDate.get(d));
    if (!window.every(usable)) return { ...row, reason: 'CLOSE_MISSING' };
    const closes = window.map((bar) => bar.close);
    const close = closes[n - 1];
    const ma200 = mean(closes);
    const ma50 = mean(closes.slice(-DEFINITION.maShortSessions));
    const state = close > ma200 && ma50 > ma200 ? 'UP' : close < ma200 && ma50 < ma200 ? 'DOWN' : 'MIXED';
    return { ...row, state, close, ma50, ma200 };
  });
}

module.exports = { DEFINITION, DEFINITION_SHA256, INDEX_CODE_MAPPING, controlStateSeries };
