'use strict';

/**
 * LIFECYCLE_REGISTRY_V1 schema and validator (STRATEGY_LIFECYCLE_V1 signed b2dfbde6, sec 1, LC-2; P0).
 *
 * Data only. The fact source is `config/lifecycle_registry.v1.json`; nothing in production reads it (wiring is P2).
 *   - module_id (unique), kind MODULE|FACTOR, state SHADOW|LIVE|WATCH|DEMOTED|RETIRED;
 *   - baseline with a source sha, baseline_kind K2|LEGACY_BASELINE (K2 needs a distribution; LEGACY needs the
 *     M1/M2 INSUFFICIENT flag until 40 trades or 120 trading days);
 *   - risk_basis SIGNED_SHARE|PER_TRADE_RISK, plus UNKNOWN_PENDING_OPS_READ which is accepted for state SHADOW only;
 *   - multiplier: never above 1.0 (LC-2) unless the caller states `l4bInEffect: true` (then at most 1.5);
 *     the default is false and the registry file has no way to switch it on;
 *   - fallback: 'NONE' or {file, sha} with a full 64-hex sha of a signed version; history: non-empty list of state changes.
 * Fails closed: validate() throws LifecycleRegistryError with a code and the offending path.
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '..', 'config', 'lifecycle_registry.v1.json');
const CONTRACT = 'LIFECYCLE_REGISTRY_V1';
const KINDS = Object.freeze(['MODULE', 'FACTOR']);
const STATES = Object.freeze(['SHADOW', 'LIVE', 'WATCH', 'DEMOTED', 'RETIRED']);
const BASELINE_KINDS = Object.freeze(['K2', 'LEGACY_BASELINE']);
const RISK_BASES = Object.freeze(['SIGNED_SHARE', 'PER_TRADE_RISK']);
const UNKNOWN_RISK_BASIS = 'UNKNOWN_PENDING_OPS_READ';
const MULTIPLIER_MAX_DEFAULT = 1.0;
const MULTIPLIER_MAX_L4B = 1.5;
const LEGACY_MIN_TRADES = 40;
const LEGACY_MIN_TRADING_DAYS = 120;
const SHA = /^[0-9a-f]{64}$/; // full sha256 only (plan-coord 2026-12-02): baseline, evidence and fallback
const SHA64 = SHA; // a fallback is a signed version cited by FULL sha (plan-coord 2026-12-02)
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LEGACY_WINDOW_BASIS = 'FIRST_60_TRADING_DAYS_AFTER_GO_LIVE';
const LEGACY_WINDOW_DAYS = 60;

class LifecycleRegistryError extends Error {
  constructor(code, detail) { super(detail ? `${code}:${detail}` : code); this.code = code; this.detail = detail || null; }
}
const fail = (code, detail) => { throw new LifecycleRegistryError(code, detail); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const text = (o, key, where) => { if (!isText(o[key])) fail('LIFECYCLE_FIELD', `${where}.${key}`); return o[key]; };

function validateBaseline(m, where) {
  if (!isObject(m.baseline)) fail('LIFECYCLE_BASELINE', `${where}.baseline`);
  text(m.baseline, 'source_file', `${where}.baseline`);
  if (!SHA.test(m.baseline.source_sha || '')) fail('LIFECYCLE_BASELINE_SOURCE_SHA', `${where}.baseline.source_sha`);
  if (!BASELINE_KINDS.includes(m.baseline_kind)) fail('LIFECYCLE_ENUM', `${where}.baseline_kind:${m.baseline_kind}`);
  if (m.baseline_kind === 'K2') {
    const d = m.baseline.distribution;
    if (!isObject(d) || !Number.isFinite(d.mean) || !Number.isFinite(d.std)) fail('LIFECYCLE_K2_DISTRIBUTION', `${where}.baseline.distribution`);
  } else {
    const f = m.insufficient_metrics;
    if (!isObject(f) || f.M1 !== 'INSUFFICIENT' || f.M2 !== 'INSUFFICIENT'
      || f.until_trades !== LEGACY_MIN_TRADES || f.until_trading_days !== LEGACY_MIN_TRADING_DAYS) fail('LIFECYCLE_LEGACY_NEEDS_INSUFFICIENT', `${where}.insufficient_metrics`);
    // sec 1 line 41: the LEGACY baseline is the module's first 60 trading days after go-live and is NOT out-of-sample.
    const w = m.baseline.window;
    const startOk = isObject(w) && ((typeof w.window_start === 'string' && ISO_DATE.test(w.window_start)) || (w.window_start === null && isText(w.window_start_reason)));
    if (!isObject(w) || w.basis !== LEGACY_WINDOW_BASIS || w.trading_days !== LEGACY_WINDOW_DAYS || w.not_out_of_sample !== true || !startOk) fail('LIFECYCLE_LEGACY_WINDOW', `${where}.baseline.window`);
  }
}

function validateModule(m, i, opts) {
  const where = `modules[${i}]`;
  if (!isObject(m)) fail('LIFECYCLE_FIELD', where);
  text(m, 'module_id', where);
  if (!KINDS.includes(m.kind)) fail('LIFECYCLE_ENUM', `${where}.kind:${m.kind}`);
  if (!STATES.includes(m.state)) fail('LIFECYCLE_ENUM', `${where}.state:${m.state}`);
  validateBaseline(m, where);
  // risk_basis: UNKNOWN is a pending state, only a SHADOW row may carry it
  if (m.risk_basis === UNKNOWN_RISK_BASIS) {
    if (m.state !== 'SHADOW') fail('LIFECYCLE_UNKNOWN_RISK_BASIS_NOT_SHADOW', `${where}.${m.module_id}:${m.state}`);
  } else if (!RISK_BASES.includes(m.risk_basis)) fail('LIFECYCLE_ENUM', `${where}.risk_basis:${m.risk_basis}`);
  text(m, 'risk_basis_source', where);
  // multiplier (LC-2): only tighten; > 1.0 needs the explicit L4(b) input
  const cap = opts.l4bInEffect === true ? MULTIPLIER_MAX_L4B : MULTIPLIER_MAX_DEFAULT;
  if (typeof m.multiplier !== 'number' || !Number.isFinite(m.multiplier) || m.multiplier < 0) fail('LIFECYCLE_MULTIPLIER_INVALID', `${where}.multiplier`);
  if (m.multiplier > cap) fail('LIFECYCLE_MULTIPLIER_ABOVE_CAP', `${where}.multiplier:${m.multiplier}>${cap}`);
  // fallback
  if (m.fallback !== 'NONE') {
    if (!isObject(m.fallback) || !isText(m.fallback.file) || !SHA64.test(m.fallback.sha || '')) fail('LIFECYCLE_FALLBACK', `${where}.fallback`);
  }
  // history
  if (!Array.isArray(m.history) || !m.history.length) fail('LIFECYCLE_HISTORY', `${where}.history`);
  m.history.forEach((h, j) => {
    if (!isObject(h) || !isText(h.at) || !STATES.includes(h.to) || !isText(h.trigger) || !SHA.test(h.evidence_sha || '')) fail('LIFECYCLE_HISTORY', `${where}.history[${j}]`);
  });
}

/**
 * @param {object} doc parsed registry
 * @param {{l4bInEffect?: boolean}} [opts] l4bInEffect defaults to false
 */
function validate(doc, opts = {}) {
  if (!isObject(doc) || doc.contract !== CONTRACT) fail('LIFECYCLE_CONTRACT_INVALID', doc && doc.contract);
  if (!Array.isArray(doc.modules) || !doc.modules.length) fail('LIFECYCLE_FIELD', 'modules');
  const seen = new Set();
  doc.modules.forEach((m, i) => {
    validateModule(m, i, opts);
    if (seen.has(m.module_id)) fail('LIFECYCLE_DUPLICATE', m.module_id);
    seen.add(m.module_id);
  });
  return doc;
}

/** Rows whose risk_basis is not yet resolved, for the report (the validator accepts them for SHADOW only). */
const unknownRows = (doc) => doc.modules.filter((m) => m.risk_basis === UNKNOWN_RISK_BASIS).map((m) => m.module_id);
/** Rows carrying a note that the table's SIGNED_SHARE reading was changed (book-level value, not a module share). */
const bookLevelRows = (doc) => doc.modules.filter((m) => /book-level, not a module share/.test(m.risk_basis_note || '')).map((m) => m.module_id);

const load = () => validate(JSON.parse(fs.readFileSync(FILE, 'utf8')));

module.exports = {
  FILE, CONTRACT, KINDS, STATES, BASELINE_KINDS, RISK_BASES, UNKNOWN_RISK_BASIS,
  MULTIPLIER_MAX_DEFAULT, MULTIPLIER_MAX_L4B, LEGACY_MIN_TRADES, LEGACY_MIN_TRADING_DAYS,
  LifecycleRegistryError, validate, unknownRows, bookLevelRows, load,
};
