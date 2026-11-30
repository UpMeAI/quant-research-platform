'use strict';
/** Shared constants and pure helpers of the judgment desk (JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1 FREEZE_1 0fbcbc0f). No I/O here. */
const crypto = require('crypto');

const SCHEMAS = Object.freeze({
  RESPONSE: 'JUDGMENT_DESK_RESPONSE_V1',
  FACT_PACK: 'JUDGMENT_FACT_PACK_V1',
  ARCHIVE: 'JUDGMENT_DESK_ARCHIVE_V1',
  EXPORT: 'JD_EXPORT_FACTS_V1',
  STATE: 'PLAYBOOK_STATE_V1',
  REQUEST: 'MECHANISM_REQUEST_V1',
  CONFIG: 'JUDGMENT_DESK_CONFIG_V1',
  ACTIONS: 'JUDGMENT_DESK_PLAYBOOK_ACTIONS_V1',
});

/** Fact classes of spec section 2: A playbook state, B market state, C event calendar, D rules, E books, F sealed verdicts, G mechanisms, H forward shadows, I tool catalogue. */
const CLASSES = Object.freeze(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']);
const HEX64 = /^[0-9a-f]{64}$/;
const ISO8 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/;
const READING = /^[a-z][a-z0-9_]*$/;
const MARKETS = Object.freeze(['CN', 'US', 'CRYPTO']);

class JudgmentDeskError extends Error {
  constructor(code, detail) { super(detail === undefined ? code : `${code}: ${detail}`); this.code = code; this.detail = detail; }
}
const need = (cond, code, detail) => { if (!cond) throw new JudgmentDeskError(code, detail); };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (isObj(v)) { const o = {}; for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]); return o; }
  return v;
}
/** Canonical JSON: keys sorted, compact. The fact pack bytes and its sha256 are defined by this. */
const canonicalJson = (v) => JSON.stringify(sortKeys(v));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const SECRET_SHAPED = /sk-[A-Za-z0-9]{16,}/g;
const scrub = (s) => String(s).replace(SECRET_SHAPED, '[REDACTED]');

/** Every number (as a canonical string) that appears in a JSON value, in numbers and inside strings. Used to bound what an answer may quote. */
function numbersIn(value, out = new Set()) {
  if (typeof value === 'number' && Number.isFinite(value)) out.add(String(value));
  else if (typeof value === 'string') for (const m of value.matchAll(/\d+(?:\.\d+)?/g)) out.add(String(Number(m[0])));
  else if (Array.isArray(value)) value.forEach((x) => numbersIn(x, out));
  else if (isObj(value)) Object.values(value).forEach((x) => numbersIn(x, out));
  return out;
}

module.exports = { SCHEMAS, CLASSES, HEX64, ISO8, READING, MARKETS, JudgmentDeskError, need, isObj, isText, canonicalJson, sha256, scrub, numbersIn };
