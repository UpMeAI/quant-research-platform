'use strict';

/**
 * K2 A0 CRYPTO_RANGE_GRID_V1, section 5 risk veto: H1 (C17 L-R1 <= 5%, 7-day blocks) and H2 (crypto pair line <= 5%, 7- and 30-day blocks),
 * "read with c17-n4-lines.js exactly as in K2_F4_C17_STOP_ADMISSION_V1_FREEZE_1 (37e13a2f); any doubt about how that script reads is a BLOCKED
 * gate, not a judgement call" (freeze ruling 4).
 *
 * This module does NOT recompute the lines. The only producer is c17-n4-lines.js (smartflow research branch, sha256 8d80aee5...). Its `lines`
 * command reads a candidate C17_V2 book composition (`--comp`) and accepts only compositions it knows (OFF, N4 levers, n6-, n7-, d8-T, r7-, k2f4-).
 * There is no composition for "a spot grid sub-sleeve added to the C17 ledger", and the freeze page does not say how the sleeve's P&L, notional and
 * worst case enter the C17_V2 books (days, equity, realized, aux.notional, aux.openRows, aux.wInit, wc). That is an AMBIGUITY, so the gate is BLOCKED
 * unless a lines result produced by that script for an A0 composition (comp k2a0-...) with its gates PASSED is supplied. The engine then only
 * reads the numbers (h1.p, h2.p7, h2.p30) and the tolerance; 4.6% to 5.0% is reported as "touching".
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

const SCRIPT_SHA256 = '8d80aee58968c78901b5592e1886011a3a2369fc1816edae69c59ddb5a87ef02';
const TOL = 0.05;
const TOUCH_LOW = 0.046;

function blocked(reason) { return { state: 'BLOCKED', reason }; }

/** file = path of a c17-n4-lines.js `lines` result (kind C17_N4_LINES_V1) or null. Returns {state: PASSED|FAILED|BLOCKED, ...}. */
function readLines(file) {
  if (!file) return blocked('LINES_NOT_PROVIDED: no c17-n4-lines.js result for an A0 composition exists (the script has no composition for a spot grid sleeve; how the sleeve enters the C17_V2 books is not frozen)');
  let buf; let r;
  try { buf = fs.readFileSync(file); r = JSON.parse(buf.toString('utf8')); } catch (e) { return blocked(`LINES_UNREADABLE: ${e.code || e.message}`); }
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (!r || r.kind !== 'C17_N4_LINES_V1' || r.state !== 'REPORT') return blocked(`LINES_NOT_A_REPORT: kind ${r && r.kind} state ${r && r.state}`);
  if (typeof r.comp !== 'string' || !/^k2a0-/.test(r.comp)) return blocked(`LINES_COMP_NOT_A0: ${r.comp}`);
  for (const g of ['G-INPUT', 'G-K', 'G-AB']) {
    if (!r.gates || !r.gates[g] || r.gates[g].state !== 'PASSED') return blocked(`LINES_GATE_NOT_PASSED: ${g}`);
  }
  const h1p = r.h1 && r.h1.p; const h2a = r.h2 && r.h2.p7; const h2b = r.h2 && r.h2.p30;
  if (![h1p, h2a, h2b].every(Number.isFinite)) return blocked('LINES_NUMBERS_MISSING: h1.p, h2.p7, h2.p30');
  const worst = Math.max(h1p, h2a, h2b);
  const pass = worst <= TOL;
  return { state: pass ? 'PASSED' : 'FAILED', detail: pass ? null : `max line ${(worst * 100).toFixed(2)}% > 5%`, h1_p: h1p, h2_p7: h2a, h2_p30: h2b,
    touching: worst > TOUCH_LOW && worst <= TOL, source_sha256: sha, script_sha256_pinned: SCRIPT_SHA256 };
}

module.exports = { SCRIPT_SHA256, TOL, TOUCH_LOW, readLines };
