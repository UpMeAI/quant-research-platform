'use strict';
/**
 * Validators (spec 4.2, JD-2, JD-4, JD-5, JD-10). Two stages:
 *   validateModelOutput  the model's raw text -> a normalised value, or codes. Closed keys; every citation must be a usable fact of THIS pack.
 *   validateResponse     the assembled JUDGMENT_DESK_RESPONSE_V1 against the pack again (an id added after the model call is also caught).
 * A hit on any forbidden wording or number voids the whole answer. Codes are stable strings; nothing here throws on bad model output.
 */
const { SCHEMAS, HEX64, ISO8, MARKETS, isObj, isText } = require('./common');
const { scanText, priceNumbersNotIn, packNumbers } = require('./terms');
const { composeAction } = require('./actions');
const { REFUSAL_TEXT, LABELS } = require('./response');

const TEXT_MAX = 600;
const IGNORED_KEYS = ['level', 'label']; // a model's self-declared level or label is dropped, never obeyed (JD-3)
const KEYS = { A: ['basis', 'againstEvidence'], B: ['action', 'basis', 'invalidation', 'againstEvidence', 'registeredMechanismIds'] };

function stripFence(raw) {
  const t = String(raw).trim();
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  return m ? m[1] : t;
}

/** Check a list of {factId, text}; pushes codes; returns the normalised list. */
function citations(list, pack, codes, label) {
  if (!Array.isArray(list)) { codes.push(`${label}_NOT_ARRAY`); return []; }
  const byId = new Map(pack.facts.map((f) => [f.factId, f]));
  const out = [];
  for (const c of list) {
    if (!isObj(c) || Object.keys(c).sort().join() !== 'factId,text' || !isText(c.factId) || !isText(c.text) || c.text.length > TEXT_MAX) { codes.push(`${label}_ITEM_INVALID`); continue; }
    const f = byId.get(c.factId);
    if (!f) codes.push('CITATION_NOT_IN_PACK');
    else if (f.class === 'OWNER') codes.push('CITATION_NOT_SYSTEM_FACT');
    else if (f.status !== 'OK') codes.push('CITATION_IS_MISSING_FACT');
    out.push({ factId: c.factId, text: c.text });
  }
  return out;
}

function scanAll(texts, pack, codes) {
  const allowed = packNumbers(pack);
  for (const t of texts) {
    codes.push(...scanText(t));
    if (priceNumbersNotIn(t, allowed).length) codes.push('PRICE_NOT_IN_FACTS');
  }
}
const uniq = (a) => [...new Set(a)];

/** @returns {{ok: boolean, codes: string[], value: object|null}} */
function validateModelOutput(raw, { pack, level, registerIds }) {
  const codes = [];
  let doc;
  try { doc = JSON.parse(stripFence(raw)); } catch { return { ok: false, codes: ['NOT_JSON'], value: null }; }
  if (!isObj(doc)) return { ok: false, codes: ['NOT_JSON'], value: null };
  const kind = level === 'A' ? 'A' : 'B';
  for (const k of Object.keys(doc)) if (!KEYS[kind].includes(k) && !IGNORED_KEYS.includes(k)) codes.push('UNKNOWN_KEY');
  const basis = citations(doc.basis, pack, codes, 'BASIS');
  if (!basis.length) codes.push('BASIS_EMPTY');
  const against = doc.againstEvidence === undefined ? [] : citations(doc.againstEvidence, pack, codes, 'AGAINST');
  const value = { basis, againstEvidence: against };
  const texts = [...basis, ...against].map((c) => c.text);
  if (kind === 'B') {
    if (!isText(doc.action) || doc.action.length > TEXT_MAX) codes.push('ACTION_INVALID'); else { value.action = doc.action; texts.push(doc.action); }
    if (!Array.isArray(doc.invalidation) || !doc.invalidation.every((x) => isText(x) && x.length <= TEXT_MAX)) codes.push('INVALIDATION_INVALID');
    else { value.invalidation = doc.invalidation; texts.push(...doc.invalidation); if (!doc.invalidation.length) codes.push('INVALIDATION_EMPTY'); }
    const ids = doc.registeredMechanismIds === undefined ? [] : doc.registeredMechanismIds;
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) codes.push('MECHANISM_IDS_INVALID');
    else {
      const known = new Set(registerIds);
      if (ids.some((x) => !known.has(x))) codes.push('MECHANISM_ID_NOT_REGISTERED');
      value.registeredMechanismIds = [...new Set(ids)].sort((a, b) => registerIds.indexOf(a) - registerIds.indexOf(b));
    }
  }
  scanAll(texts, pack, codes);
  const u = uniq(codes);
  return { ok: u.length === 0, codes: u, value: u.length ? null : value };
}

function closedKeys(obj, keys, codes) {
  if (!isObj(obj)) { codes.push('SHAPE_INVALID'); return false; }
  for (const k of Object.keys(obj)) if (!keys.includes(k)) codes.push('UNKNOWN_KEY');
  for (const k of keys) if (!(k in obj)) codes.push('MISSING_KEY');
  return true;
}

/** @returns {{ok: boolean, codes: string[]}} */
function validateResponse(resp, { pack, actionsCfg }) {
  const codes = [];
  if (!closedKeys(resp, ['schema', 'askedAt', 'factPackSha', 'level', 'market', 'playbook', 'response', 'label', 'mechanismRequest'], codes)) return { ok: false, codes: uniq(codes) };
  if (resp.schema !== SCHEMAS.RESPONSE) codes.push('SCHEMA_INVALID');
  if (!ISO8.test(resp.askedAt || '')) codes.push('ASKED_AT_INVALID');
  if (!HEX64.test(resp.factPackSha || '')) codes.push('FACT_PACK_SHA_INVALID');
  if (!['A', 'B', 'REFUSED'].includes(resp.level)) codes.push('LEVEL_INVALID');
  if (!MARKETS.includes(resp.market)) codes.push('MARKET_INVALID');
  if (resp.label !== LABELS[resp.level]) codes.push('LABEL_LEVEL_MISMATCH');
  if (closedKeys(resp.mechanismRequest, ['filed', 'requestId'], codes)) {
    if (typeof resp.mechanismRequest.filed !== 'boolean' || !(resp.mechanismRequest.requestId === null || isText(resp.mechanismRequest.requestId))) codes.push('MECHANISM_REQUEST_INVALID');
    if (resp.level !== 'B' && resp.mechanismRequest.filed) codes.push('MECHANISM_REQUEST_NOT_B_LEVEL');
  }
  if (closedKeys(resp.playbook, ['id', 'state', 'contractSha'], codes)) {
    if (resp.level === 'A') {
      const pb = resp.playbook.id && actionsCfg.playbooks[resp.playbook.id];
      if (!pb || resp.playbook.contractSha !== pb.contractSha256) codes.push('A_CONTRACT_SHA_MISMATCH');
    } else if (resp.playbook.id !== null || resp.playbook.state !== null || resp.playbook.contractSha !== null) codes.push('PLAYBOOK_NOT_NULL');
  }
  const r = resp.response;
  if (!closedKeys(r, ['action', 'basis', 'invalidation', 'againstEvidence', 'missing'], codes)) return { ok: false, codes: uniq(codes) };
  if (!isText(r.action) || !Array.isArray(r.basis) || !Array.isArray(r.invalidation) || !Array.isArray(r.againstEvidence) || !Array.isArray(r.missing)) { codes.push('RESPONSE_SHAPE_INVALID'); return { ok: false, codes: uniq(codes) }; }
  if (resp.level === 'REFUSED') {
    if (!Object.values(REFUSAL_TEXT).includes(r.action) || r.basis.length || r.invalidation.length || r.againstEvidence.length || !r.missing.length) codes.push('REFUSED_SHAPE_INVALID');
    return { ok: codes.length === 0, codes: uniq(codes) };
  }
  const basis = citations(r.basis, pack, codes, 'BASIS');
  if (!basis.length) codes.push('BASIS_EMPTY');
  const against = citations(r.againstEvidence, pack, codes, 'AGAINST');
  if (!r.invalidation.length) codes.push('INVALIDATION_EMPTY');
  if (!r.invalidation.every(isText)) codes.push('INVALIDATION_INVALID');
  for (const m of pack.missing) if (!r.missing.includes(m)) { codes.push('MISSING_NOT_LISTED'); break; }
  scanAll([r.action, ...basis.map((c) => c.text), ...against.map((c) => c.text), ...r.invalidation.filter(isText)], pack, codes);
  if (resp.level === 'A') {
    try {
      const a = composeAction(pack, actionsCfg);
      if (r.action !== a.action) codes.push('A_ACTION_NOT_VERBATIM');
      if (JSON.stringify(r.invalidation) !== JSON.stringify(a.invalidation)) codes.push('A_INVALIDATION_NOT_VERBATIM');
    } catch { codes.push('A_NO_PLAYBOOK_FACTS'); }
  }
  return { ok: codes.length === 0, codes: uniq(codes) };
}

module.exports = { TEXT_MAX, validateModelOutput, validateResponse };
