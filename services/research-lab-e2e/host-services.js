'use strict';
/**
 * W24 host services module (brief g7-a, workplan row wrb-g7a-lane-services-module): the `services_module` that apps/research-cli/research_lab_run.js loads
 * (path + sha256 pinned in LAB_E2E_DRIVER_CONFIG_V1) and calls as create({ job, config }).
 *
 * Returns { bundle, k2: { ctx } } and NOTHING the driver owns: the driver supplies `experiment` (docker executor) and `k2.register` (TRL receipt inbox) itself.
 *   bundle()         the RQ_AGENT_BUNDLE_V1 file named by config.bundle = { path, sha256 } (the bundle the W47 card task used). Read once at create, sha checked,
 *                    schema checked; every call returns the same deep-frozen object.
 *   k2.ctx(phase)    'PREPARE' | 'FINALIZE': the two ctx spec files named by config.k2_ctx = { prepare: { path, sha256 }, finalize: { path, sha256 } }, each built once
 *                    at create with the existing services/k2-freeze-program/ctx_files.js fromSpec(spec, { baseDir: dirname(path) }). finalize.now >= prepare.now.
 *   mechanism        not returned: the production triage is the chain's own default (services/research-lab-e2e/steps.js mechanism(): routing.triageViaRegister,
 *                    clocked at the job as_of). The fixture's injected triage (tests/_lab_fixture.js) is used only by the card agent run, not by the chain.
 *   ledger, holdoutScored, evidence, engine (optional providers) are not returned: the chain's own defaults apply.
 * No clock read, no network, no env reads, no writes. Every refusal is an Error with code LAB_SERVICES_<WHAT>
 * (_MISSING, _SHA_MISMATCH, _SCHEMA, _CTX_PHASE, _CTX_CLOCK); the driver maps them to exit 65 with the code as reason.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ctxFiles = require('../k2-freeze-program/ctx_files');

const CST_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/;
const SHA64 = /^[0-9a-f]{64}$/;
const PHASES = Object.freeze(['PREPARE', 'FINALIZE']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const err = (what, detail) => Object.assign(new Error(detail === undefined ? `LAB_SERVICES_${what}` : `LAB_SERVICES_${what}:${detail}`), { code: `LAB_SERVICES_${what}` });

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
  return o;
}

/** The bytes of a { path, sha256 } config reference, sha checked. */
function readPinned(ref, what) {
  if (ref === undefined || ref === null) throw err('MISSING', what);
  if (!isObj(ref) || typeof ref.path !== 'string' || !ref.path || !SHA64.test(ref.sha256 || '')) throw err('SCHEMA', what);
  let bytes;
  try { bytes = fs.readFileSync(ref.path); } catch { throw err('MISSING', `${what}:${ref.path}`); }
  if (sha256(bytes) !== ref.sha256) throw err('SHA_MISMATCH', what);
  return bytes;
}

function parseJson(bytes, what) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw err('SCHEMA', `${what}:json`); }
}

function checkBundle(b, job) {
  const market = job && job.market;
  if (!isObj(b) || b.schema !== 'RQ_AGENT_BUNDLE_V1' || b.market !== market || typeof b.week_id !== 'string' || !b.week_id
    || !isObj(b.pack) || b.pack.market !== market || !Array.isArray(b.pack.facts) || !isObj(b.registry)) throw err('SCHEMA', 'bundle');
  return b;
}

function buildCtx(ref, phase) {
  const what = `k2_ctx.${phase.toLowerCase()}`;
  const spec = parseJson(readPinned(ref, what), what);
  if (!isObj(spec) || !CST_STAMP.test(spec.now || '')) throw err('SCHEMA', `${what}:now`);
  let ctx;
  try { ctx = ctxFiles.fromSpec(spec, { baseDir: path.dirname(path.resolve(ref.path)) }); } catch (e) { throw err('SCHEMA', `${what}:${(e && e.message) || e}`); }
  return ctx;
}

/** @param {{job: object, config: object}} args @returns {{bundle: Function, k2: {ctx: Function}}} */
function create({ job, config } = {}) {
  if (!isObj(config)) throw err('MISSING', 'config');
  const bundleBytes = readPinned(config.bundle, 'bundle');
  const bundle = deepFreeze(checkBundle(parseJson(bundleBytes, 'bundle'), job));
  if (config.k2_ctx === undefined || config.k2_ctx === null) throw err('MISSING', 'k2_ctx');
  if (!isObj(config.k2_ctx)) throw err('SCHEMA', 'k2_ctx');
  const prepare = buildCtx(config.k2_ctx.prepare, 'PREPARE');
  const finalize = buildCtx(config.k2_ctx.finalize, 'FINALIZE');
  if (Date.parse(finalize.now) < Date.parse(prepare.now)) throw err('CTX_CLOCK', `${finalize.now}<${prepare.now}`);
  const byPhase = { PREPARE: prepare, FINALIZE: finalize };
  const ctx = (phase) => {
    if (!PHASES.includes(phase)) throw err('CTX_PHASE', String(phase));
    return byPhase[phase];
  };
  return { bundle: () => bundle, k2: { ctx } };
}

module.exports = { PHASES, create };
