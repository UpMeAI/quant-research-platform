'use strict';
/**
 * PLAYBOOK_STATE_V1 reader (NOTE_1 47af057a). The producer is the V6 playbook A recorder; this is a CLOSED-schema reader of a synced, read-only copy.
 * It never writes. The newest file named in STATE_INDEX.jsonl is read and its sha256 checked against the index line; any failure makes class A
 * MISSING with a named reason, never a silent fall back to an older file.
 * Only playbook A exists for now: playbook B (PB-CRYPTO-RANGE-GRID-FOMC) is on hold and its id is refused by the schema.
 */
const fs = require('fs');
const path = require('path');
const { SCHEMAS, HEX64, ISO8, JudgmentDeskError, sha256, isObj } = require('./common');

const PLAYBOOK_IDS = ['PB-CN-PANIC-LEFT'];
const STATES = ['S0', 'S1', 'S1_PAUSED', 'S2', 'ENDED'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INDEX_FILE = 'STATE_INDEX.jsonl';

const fail = (code, where) => { throw new JudgmentDeskError(`PLAYBOOK_STATE_${code}`, where); };
const is = {
  str: (v) => typeof v === 'string' && v.length > 0,
  strOrNull: (v) => v === null || (typeof v === 'string' && v.length > 0),
  dateOrNull: (v) => v === null || (typeof v === 'string' && DATE.test(v)),
  int: Number.isInteger,
  intOrNull: (v) => v === null || Number.isInteger(v),
  num: (v) => typeof v === 'number' && Number.isFinite(v),
  numOrNull: (v) => v === null || (typeof v === 'number' && Number.isFinite(v)),
  boolOrNull: (v) => v === null || typeof v === 'boolean',
  bool: (v) => typeof v === 'boolean',
  oneOf: (...xs) => (v) => xs.includes(v),
};
function closed(obj, shape, where) {
  if (!isObj(obj)) fail('BAD_VALUE', where);
  for (const k of Object.keys(obj)) if (!(k in shape)) fail('UNKNOWN_KEY', `${where}.${k}`);
  for (const [k, check] of Object.entries(shape)) {
    if (!(k in obj)) fail('MISSING_KEY', `${where}.${k}`);
    if (!check(obj[k], `${where}.${k}`)) fail('BAD_VALUE', `${where}.${k}`);
  }
  return true;
}
const sub = (shape) => (v, where) => closed(v, shape, where);
const arrayOf = (check) => (v, where) => Array.isArray(v) && v.every((x, n) => check(x, `${where}[${n}]`));
const nullOr = (check) => (v, where) => v === null || check(v, where);

const SHAPE = {
  schema: is.oneOf(SCHEMAS.STATE), playbookId: is.oneOf(...PLAYBOOK_IDS), contractSha256: (v) => HEX64.test(v), mode: is.oneOf('SHADOW'),
  evaluatedAt: (v) => ISO8.test(v), dataCutoff: (v) => ISO8.test(v), sessionDate: (v) => DATE.test(v),
  state: is.oneOf(...STATES), previousState: (v) => v === null || STATES.includes(v),
  transition: nullOr(sub({ from: is.oneOf(...STATES), to: is.oneOf(...STATES), reasonCode: is.str })),
  joinedMidway: is.bool,
  episode: sub({ id: is.strOrNull, startedOn: is.dateOrNull, batchesBought: is.int, firstBigUpDay: is.dateOrNull, tradingDaysSinceBigUp: is.intOrNull }),
  conditions: arrayOf(sub({
    id: is.oneOf('V1', 'V2', 'V3', 'D1', 'D2'), value: is.numOrNull, threshold: is.num, comparator: is.oneOf('<=', '>=', 'pct_rank_<='),
    met: is.boolOrNull, inputs: arrayOf(is.str),
  })),
  pauseCheck: sub({ met: is.boolOrNull, value: sub({ shClosePct: is.numOrNull, volMultiple: is.numOrNull }) }),
  nextAction: sub({
    kind: is.oneOf('NONE', 'BUY_BATCH', 'SELL_QUARTER', 'HAND_OVER_TO_RULE_C', 'TIMEOUT_TO_RULE_C'), earliestSession: is.dateOrNull,
    triggerLevels: arrayOf(sub({ securityId: is.str, level: is.num, side: is.oneOf('BUY', 'SELL') })),
  }),
  inputs: arrayOf(sub({ seriesId: is.str, source: is.str, asOf: (v) => DATE.test(v), sha256: is.strOrNull })),
  missing: arrayOf(is.str),
};

/** Closed-schema check. A null value must carry met null and the reverse; a null met must be listed in `missing`. */
function validatePlaybookState(doc) {
  closed(doc, SHAPE, '$');
  for (const c of doc.conditions) {
    if (c.value === null && c.met !== null) fail('NULL_VALUE_REQUIRES_NULL_MET', c.id);
    if (c.value !== null && c.met === null) fail('NULL_MET_REQUIRES_NULL_VALUE', c.id);
    if (c.met === null && !doc.missing.includes(c.id)) fail('MISSING_NOT_LISTED', c.id);
  }
  return doc;
}

const dayNumber = (d) => Math.floor(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000);
const calendarDaysBetween = (a, b) => dayNumber(b) - dayNumber(a);

/**
 * Read the newest PLAYBOOK_STATE_V1 of one playbook.
 * @returns {{status: 'OK'|'MISSING'|'STALE', reason: string|null, file: string|null, sha256: string|null, doc: object|null, ageDays: number|null}}
 */
function latestState({ playbookStateDir, playbookId, askedAt, maxAgeDays, contractSha256 }) {
  const out = (status, reason, extra = {}) => ({ status, reason, file: null, sha256: null, doc: null, ageDays: null, ...extra });
  const dir = path.join(playbookStateDir, playbookId);
  let idx;
  try { idx = fs.readFileSync(path.join(dir, INDEX_FILE), 'utf8'); } catch { return out('MISSING', 'NO_STATE_FILE'); }
  const entries = [];
  for (const line of idx.split('\n').filter(Boolean)) {
    let e; try { e = JSON.parse(line); } catch { return out('MISSING', 'STATE_INDEX_INVALID'); }
    if (!isObj(e) || typeof e.file !== 'string' || !HEX64.test(e.sha256 || '') || !ISO8.test(e.evaluatedAt || '') || e.file !== path.basename(e.file)) return out('MISSING', 'STATE_INDEX_INVALID');
    entries.push(e);
  }
  if (!entries.length) return out('MISSING', 'NO_STATE_FILE');
  entries.sort((a, b) => (a.evaluatedAt === b.evaluatedAt ? (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) : (a.evaluatedAt < b.evaluatedAt ? -1 : 1)));
  const e = entries[entries.length - 1];
  let bytes;
  try { bytes = fs.readFileSync(path.join(dir, e.file)); } catch { return out('MISSING', `STATE_FILE_NOT_FOUND:${e.file}`); }
  if (sha256(bytes) !== e.sha256) return out('MISSING', `STATE_SHA_MISMATCH:${e.file}`);
  let doc;
  try { doc = validatePlaybookState(JSON.parse(bytes.toString('utf8'))); } catch (err) { return out('MISSING', `STATE_INVALID:${e.file}:${err.code || 'JSON'}`); }
  if (doc.playbookId !== playbookId) return out('MISSING', `STATE_INVALID:${e.file}:PLAYBOOK_ID`);
  if (doc.contractSha256 !== contractSha256) return out('MISSING', `CONTRACT_SHA_MISMATCH:${e.file}`);
  const ageDays = calendarDaysBetween(doc.sessionDate, askedAt.slice(0, 10));
  const base = { file: e.file, sha256: e.sha256, doc, ageDays };
  if (ageDays > maxAgeDays) return out('STALE', 'STALE_STATE', base);
  return out('OK', null, base);
}

module.exports = { PLAYBOOK_IDS, STATES, INDEX_FILE, validatePlaybookState, latestState, calendarDaysBetween };
