'use strict';

/**
 * F3 (RULING_LOOP_1130, plan-coord, sha256 3b1d44af): review finding -> MECHANISM_REQUEST_V1 -> the next mining round's mechanism ids.
 *
 * Producer: the portfolio-desk weekly compile (schemaVersion 2 week, `mechanismRequests[]`, facts only: ids, evidence refs, reading names).
 * This module is the QRP consumer. It does three things and nothing else:
 *   1 importWeek    validate one week file against the QRP mechanism register and the CN_A mining-space expressibility file; pure, writes nothing.
 *                   Every id of every row is checked against the register: an unknown id refuses the WHOLE week by name (MECH_REQ_UNKNOWN_MECHANISM_ID),
 *                   because the producer's map is then out of step with the register. Rows routed to F4 are IGNORED (recorded with the reason).
 *                   A row routed to MINING_SPACE is accepted only if the finding is a CN finding, the decision point is SELECT, and every id is a register SELECT
 *                   mechanism the frozen space can express; US and crypto findings and ids the readings cannot express are refused by name.
 *   2 record        append the outcome rows (MINING_MECHANISM_REQUEST_V1) to the lane ledger; same week bytes twice = no new rows.
 *   3 resolveMechanismSet  what a NEW LLM round puts in its prompt: the union of the ids of the accepted, not-yet-used request rows, in register order;
 *                   with none pending, the config's own five ids and an explicit FALLBACK record. The result is frozen into the round manifest
 *                   (generator.llm.mechanism_source); a round without that field (every round opened before F3) keeps reading the config's ids.
 * RF1116 is unchanged: the AI still only writes DSL formulas inside the sandbox; the mining space is the frozen CN_A space; the rows carry no direction and no forecast.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { dataDir, now, append, read } = require('../../packages/ledger');
const { validateRecord } = require('../../schemas');
const trials = require('../trial-ledger');
const mech = require('../research-mechanism-register');

const REPO = path.join(__dirname, '..', '..');
const REQUEST_SCHEMA = 'MECHANISM_REQUEST_V1';
const ROW_SCHEMA = 'MINING_MECHANISM_REQUEST_V1';
const WEEK_CONTRACT = 'REVIEW_LOOP_WEEK_V1';
const WEEK_SCHEMA_VERSION = 2;
const WEEK_ROUTES = 'REVIEW_LOOP_DEFAULT_ROUTES@v3';
const MARKET = 'CN_A';
const DESK_MARKET = 'CN';
const EXPRESSIBILITY_FILE = path.join(REPO, 'config', 'mining_mechanism_expressibility.v1.json');
const SOURCE_KINDS = Object.freeze({ IMPORTED: 'IMPORTED_REQUESTS', FALLBACK: 'FALLBACK_CONFIG_PROMPT_IDS' });
const ROW_KEYS = Object.freeze(['requestSchema', 'week', 'ledgerId', 'findingId', 'decisionPoint', 'registeredMechanismIds', 'evidenceRefs', 'readingsAvailable', 'routedTo', 'routeReason']);
const DECISION_POINTS = Object.freeze(['SELECT', 'EXIT', 'SIZE', 'ADMIT']);
const ROUTES = Object.freeze(['MINING_SPACE', 'F4']);
const HEX64 = /^[0-9a-f]{64}$/;
const WEEK_ID = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/;
const MECH_ID = /^[A-Z][A-Z0-9_]*(\.[A-Z0-9_]+)+$/;
const READING = /^[a-z][a-z0-9_]*$/;

class MechanismRequestError extends Error {
  constructor(code, detail) { super(detail === undefined ? code : `${code}:${detail}`); this.code = code; this.detail = detail; }
}
const need = (c, code, detail) => { if (!c) throw new MechanismRequestError(code, detail); };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const LEDGER = () => path.join(dataDir('research'), 'mining_mechanism_requests.jsonl');

let expressibilityBytes = null; // test seam (withExpressibility)
function loadExpressibility({ bytes = expressibilityBytes } = {}) {
  const buf = bytes || fs.readFileSync(EXPRESSIBILITY_FILE);
  let c; try { c = JSON.parse(buf.toString('utf8')); } catch { throw new MechanismRequestError('MECH_REQ_EXPRESSIBILITY_INVALID', 'json'); }
  need(isObj(c) && c.schema === 'MINING_MECHANISM_EXPRESSIBILITY_V1' && c.market === MARKET && c.layer === 'SELECTION_TIMING' && c.decision_point === 'SELECT', 'MECH_REQ_EXPRESSIBILITY_INVALID', 'header');
  const frozen = require('../mining-sandbox/round-runner').loadFrozenSpace();
  need(c.space_ref === frozen.space.space_ref && c.space_sha256 === frozen.space.sha256, 'MECH_REQ_EXPRESSIBILITY_INVALID', `space ${c.space_ref}`);
  const readings = new Set(frozen.space.readings.map((r) => (typeof r === 'string' ? r : r.name)));
  need(isObj(c.expressible) && Object.keys(c.expressible).length >= 1, 'MECH_REQ_EXPRESSIBILITY_INVALID', 'expressible');
  for (const [id, rs] of Object.entries(c.expressible)) {
    const m = mech.REGISTER.mechanisms.find((x) => x.mechanism_id === id);
    need(m && m.layer === c.layer && m.decision_point === c.decision_point, 'MECH_REQ_EXPRESSIBILITY_INVALID', `register:${id}`);
    need(Array.isArray(rs) && rs.length >= 1 && rs.every((r) => readings.has(r)), 'MECH_REQ_EXPRESSIBILITY_INVALID', `readings:${id}`);
  }
  return { config: c, sha256: sha256(buf) };
}

const registerSha = () => sha256(fs.readFileSync(mech.FILE));
const registerOrder = () => new Map(mech.REGISTER.mechanisms.map((m, i) => [m.mechanism_id, i]));
const sortByRegister = (ids) => { const o = registerOrder(); return [...new Set(ids)].sort((a, b) => o.get(a) - o.get(b)); };

function checkRowShape(row, where) {
  need(isObj(row), 'MECH_REQ_ROW_INVALID', `${where}:not an object`);
  const extra = Object.keys(row).filter((k) => !ROW_KEYS.includes(k));
  const missing = ROW_KEYS.filter((k) => !Object.prototype.hasOwnProperty.call(row, k));
  need(!extra.length && !missing.length, 'MECH_REQ_ROW_INVALID', `${where}:keys extra=[${extra}] missing=[${missing}]`);
  need(row.requestSchema === REQUEST_SCHEMA, 'MECH_REQ_ROW_INVALID', `${where}:requestSchema ${row.requestSchema}`);
  need(WEEK_ID.test(row.week || ''), 'MECH_REQ_ROW_INVALID', `${where}:week`);
  need(row.ledgerId === null || /^[A-Z][A-Z0-9_]*$/.test(row.ledgerId || ''), 'MECH_REQ_ROW_INVALID', `${where}:ledgerId`);
  need(isText(row.findingId), 'MECH_REQ_ROW_INVALID', `${where}:findingId`);
  need(DECISION_POINTS.includes(row.decisionPoint), 'MECH_REQ_ROW_INVALID', `${where}:decisionPoint ${row.decisionPoint}`);
  need(Array.isArray(row.registeredMechanismIds) && row.registeredMechanismIds.every((i) => typeof i === 'string' && MECH_ID.test(i)), 'MECH_REQ_ROW_INVALID', `${where}:registeredMechanismIds`);
  need(Array.isArray(row.evidenceRefs) && row.evidenceRefs.length >= 1 && row.evidenceRefs.every((e) => isObj(e) && Object.keys(e).sort().join() === 'file,path,sha256'
    && isText(e.file) && isText(e.path) && HEX64.test(e.sha256 || '')), 'MECH_REQ_ROW_INVALID', `${where}:evidenceRefs`);
  need(Array.isArray(row.readingsAvailable) && row.readingsAvailable.every((r) => typeof r === 'string' && READING.test(r)), 'MECH_REQ_ROW_INVALID', `${where}:readingsAvailable`);
  need(ROUTES.includes(row.routedTo), 'MECH_REQ_ROW_INVALID', `${where}:routedTo ${row.routedTo}`);
  need(typeof row.routeReason === 'string' && /^(MINING_SPACE|F4):[A-Z0-9_]+$/.test(row.routeReason) && row.routeReason.startsWith(`${row.routedTo}:`), 'MECH_REQ_ROW_INVALID', `${where}:routeReason ${row.routeReason}`);
}

/**
 * Validate one week file's mechanism requests. Pure: reads the register and the expressibility file, writes nothing.
 * @param {object} week the parsed REVIEW_LOOP_WEEK_V1 file
 * @returns {{week_id, state, accepted: object[], ignored: {finding_id, code}[]}} state NOT_APPLICABLE for a schemaVersion 1 week (it has no rows)
 */
function importWeek(week, { expressibility = loadExpressibility() } = {}) {
  need(isObj(week) && week.contract === WEEK_CONTRACT && WEEK_ID.test(week.weekId || ''), 'MECH_REQ_WEEK_INVALID', 'contract/weekId');
  if (week.schemaVersion === 1) {
    need(!Object.prototype.hasOwnProperty.call(week, 'mechanismRequests'), 'MECH_REQ_WEEK_INVALID', 'schemaVersion 1 carries mechanismRequests');
    return { week_id: week.weekId, state: 'NOT_APPLICABLE', reason: 'SCHEMA_VERSION_1_HAS_NO_MECHANISM_REQUESTS', accepted: [], ignored: [] };
  }
  need(week.schemaVersion === WEEK_SCHEMA_VERSION, 'MECH_REQ_WEEK_SCHEMA_VERSION', String(week.schemaVersion));
  need(week.routes === WEEK_ROUTES, 'MECH_REQ_WEEK_INVALID', `routes ${week.routes}`);
  need(Array.isArray(week.findings), 'MECH_REQ_WEEK_INVALID', 'findings');
  need(Array.isArray(week.mechanismRequests), 'MECH_REQ_WEEK_INVALID', 'mechanismRequests');
  const rows = week.mechanismRequests;
  rows.forEach((r, i) => checkRowShape(r, `mechanismRequests[${i}]`));
  const seen = new Set();
  for (const r of rows) {
    need(r.week === week.weekId, 'MECH_REQ_ROW_INVALID', `${r.findingId}:week ${r.week} != ${week.weekId}`);
    need(!seen.has(r.findingId), 'MECH_REQ_ROW_INVALID', `duplicate finding ${r.findingId}`);
    seen.add(r.findingId);
  }
  // 1 every id of every row against the register, whatever the row's route: one refusal naming all unknown ids
  const known = new Set(mech.REGISTER.mechanisms.map((m) => m.mechanism_id));
  const unknown = [...new Set(rows.flatMap((r) => r.registeredMechanismIds).filter((id) => !known.has(id)))];
  need(!unknown.length, 'MECH_REQ_UNKNOWN_MECHANISM_ID', unknown.join(','));
  const byId = new Map(mech.REGISTER.mechanisms.map((m) => [m.mechanism_id, m]));
  const expr = expressibility.config.expressible;
  const space = require('../mining-sandbox/round-runner').loadFrozenSpace().space;
  const spaceOrder = space.readings.map((r) => (typeof r === 'string' ? r : r.name));
  const accepted = []; const ignored = [];
  for (const r of rows) {
    if (r.routedTo === 'F4') { ignored.push({ finding_id: r.findingId, code: r.routeReason }); continue; }
    // routedTo MINING_SPACE: the producer's claim is re-checked here, not trusted
    const f = week.findings.find((x) => isObj(x) && x.findingId === r.findingId);
    need(f, 'MECH_REQ_FINDING_NOT_IN_WEEK', r.findingId);
    need(f.market === DESK_MARKET, 'MECH_REQ_MARKET_NOT_CN_A', `${r.findingId}:${f.market}`);
    need(f.ledgerId === r.ledgerId, 'MECH_REQ_ROW_INVALID', `${r.findingId}:ledgerId differs from the finding`);
    need(r.decisionPoint === 'SELECT', 'MECH_REQ_DECISION_POINT_NOT_SELECT', `${r.findingId}:${r.decisionPoint}`);
    need(r.registeredMechanismIds.length >= 1, 'MECH_REQ_NO_MECHANISM_ID', r.findingId);
    const bad = r.registeredMechanismIds.filter((id) => { const m = byId.get(id); return m.layer !== expressibility.config.layer || m.decision_point !== 'SELECT'; });
    need(!bad.length, 'MECH_REQ_ID_NOT_A_SELECT_MECHANISM', `${r.findingId}:${bad.join(',')}`);
    const inexpressible = r.registeredMechanismIds.filter((id) => !Object.prototype.hasOwnProperty.call(expr, id));
    need(!inexpressible.length, 'MECH_REQ_NOT_EXPRESSIBLE_IN_MINING_SPACE', `${r.findingId}:${inexpressible.join(',')}`);
    const want = spaceOrder.filter((x) => r.registeredMechanismIds.some((id) => expr[id].includes(x)));
    need(r.readingsAvailable.length === want.length && want.every((x) => r.readingsAvailable.includes(x)), 'MECH_REQ_READINGS_MISMATCH', `${r.findingId}:${r.readingsAvailable.join(',')} vs ${want.join(',')}`);
    accepted.push({ finding_id: r.findingId, ledger_id: r.ledgerId, mechanism_ids: sortByRegister(r.registeredMechanismIds), readings_available: want, evidence_refs: r.evidenceRefs.map((e) => ({ file: e.file, sha256: e.sha256, path: e.path })) });
  }
  return { week_id: week.weekId, state: 'READ', accepted, ignored };
}

const rowsOf = () => read(LEDGER()).filter((x) => x.schema === ROW_SCHEMA);

/** Append the outcome rows of one week file (bytes = the file exactly as delivered). The same bytes imported again add nothing. */
function recordWeek(weekBytes, { importedBy, importedAt = null, expressibility = loadExpressibility() } = {}) {
  need(isText(importedBy), 'MECH_REQ_IMPORTED_BY_REQUIRED');
  let week; try { week = JSON.parse(Buffer.from(weekBytes).toString('utf8')); } catch { throw new MechanismRequestError('MECH_REQ_WEEK_INVALID', 'json'); }
  const out = importWeek(week, { expressibility });
  const weekSha = sha256(weekBytes);
  const prior = rowsOf();
  if (prior.some((x) => x.week_sha256 === weekSha)) return { ...out, written: 0, duplicate: true };
  const stamp = importedAt || now();
  const base = { schema: ROW_SCHEMA, week_id: out.week_id, week_revision: week.revision === undefined ? null : week.revision, week_sha256: weekSha, week_hash: week.hash || null,
    register_sha256: registerSha(), expressibility_sha256: expressibility.sha256, imported_by: importedBy, imported_at: stamp };
  const lines = [
    ...out.accepted.map((a) => ({ ...base, outcome: 'ACCEPTED', code: 'MINING_SPACE', finding_id: a.finding_id, ledger_id: a.ledger_id, mechanism_ids: a.mechanism_ids, readings_available: a.readings_available, evidence_refs: a.evidence_refs })),
    ...out.ignored.map((g) => ({ ...base, outcome: 'IGNORED', code: g.code, finding_id: g.finding_id, ledger_id: null, mechanism_ids: [], readings_available: [], evidence_refs: [] })),
  ];
  if (!lines.length) lines.push({ ...base, outcome: 'NO_ROWS', code: out.reason || 'WEEK_HAS_NO_MECHANISM_REQUESTS', finding_id: null, ledger_id: null, mechanism_ids: [], readings_available: [], evidence_refs: [] });
  for (const l of lines) {
    const rec = { ...l, record_hash: trials.recordHash(l) };
    const v = validateRecord(rec, ROW_SCHEMA);
    need(v.ok, 'MECH_REQ_SCHEMA_INVALID', v.problems.join(','));
    append(LEDGER(), rec);
  }
  return { ...out, written: lines.length, duplicate: false };
}

/** The accepted rows no round has used yet; for a week imported more than once (a revision), only the latest import counts. */
function pendingRows() {
  const all = rowsOf();
  const latestSha = new Map();
  for (const r of all) latestSha.set(r.week_id, r.week_sha256); // ledger order: the last import of a week wins
  const used = new Set();
  for (const r of require('./index').roundsOf(MARKET)) {
    const s = r.generator && r.generator.llm && r.generator.llm.mechanism_source;
    if (s && s.kind === SOURCE_KINDS.IMPORTED) s.request_hashes.forEach((h) => used.add(h));
  }
  return all.filter((r) => r.outcome === 'ACCEPTED' && latestSha.get(r.week_id) === r.week_sha256 && !used.has(r.record_hash));
}

/**
 * What a new LLM round's prompt names. Returns { ids, source } where source is the block frozen into the manifest.
 * @param {object} config the loaded mining_llm_generator config (its prompt.mechanisms ids are the fallback)
 */
function resolveMechanismSet({ config, expressibility = loadExpressibility() } = {}) {
  const sel = config.prompt.mechanisms;
  const pending = pendingRows();
  const base = { register_sha256: registerSha(), expressibility_sha256: expressibility.sha256 };
  if (!pending.length) {
    return { ids: [...sel.ids], source: { kind: SOURCE_KINDS.FALLBACK, reason: 'NO_IMPORTED_REQUESTS', ids: [...sel.ids], request_hashes: [], ...base } };
  }
  const ids = sortByRegister(pending.flatMap((r) => r.mechanism_ids));
  // re-check at the moment of use: the register or the expressibility file may have moved since the import (fail closed, never a silent drop)
  for (const id of ids) {
    const m = mech.REGISTER.mechanisms.find((x) => x.mechanism_id === id);
    need(m, 'MECH_REQ_UNKNOWN_MECHANISM_ID', id);
    need(Object.prototype.hasOwnProperty.call(expressibility.config.expressible, id) && m.layer === sel.layer && m.decision_point === sel.decision_point, 'MECH_REQ_NOT_EXPRESSIBLE_IN_MINING_SPACE', id);
  }
  return { ids, source: { kind: SOURCE_KINDS.IMPORTED, reason: null, ids, request_hashes: pending.map((r) => r.record_hash).sort(), ...base } };
}

/** The manifest block, checked: used when a round is opened and when it is read back. */
function checkSource(s) {
  need(isObj(s) && Object.keys(s).sort().join() === 'expressibility_sha256,ids,kind,reason,register_sha256,request_hashes', 'MINE_ROUND_GENERATOR_INVALID', 'llm.mechanism_source keys');
  need(Object.values(SOURCE_KINDS).includes(s.kind) && Array.isArray(s.ids) && s.ids.length >= 1 && s.ids.every((i) => typeof i === 'string' && MECH_ID.test(i)), 'MINE_ROUND_GENERATOR_INVALID', 'llm.mechanism_source ids');
  need(HEX64.test(s.register_sha256 || '') && HEX64.test(s.expressibility_sha256 || '') && Array.isArray(s.request_hashes) && s.request_hashes.every((h) => HEX64.test(h)), 'MINE_ROUND_GENERATOR_INVALID', 'llm.mechanism_source sha');
  if (s.kind === SOURCE_KINDS.FALLBACK) need(s.reason === 'NO_IMPORTED_REQUESTS' && s.request_hashes.length === 0, 'MINE_ROUND_GENERATOR_INVALID', 'llm.mechanism_source fallback');
  else need(s.reason === null && s.request_hashes.length >= 1, 'MINE_ROUND_GENERATOR_INVALID', 'llm.mechanism_source imported');
}

/** Test seam: run cb with other expressibility bytes. */
function withExpressibility(bytes, cb) { const prior = expressibilityBytes; expressibilityBytes = bytes; try { return cb(); } finally { expressibilityBytes = prior; } }

module.exports = {
  REQUEST_SCHEMA, ROW_SCHEMA, WEEK_SCHEMA_VERSION, SOURCE_KINDS, MechanismRequestError, loadExpressibility, importWeek, recordWeek, pendingRows, resolveMechanismSet, checkSource, withExpressibility,
};
