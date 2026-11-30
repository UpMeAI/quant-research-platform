'use strict';
/**
 * B-level answer -> a MECHANISM_REQUEST_V1 row (spec section 6, JD-7). Produced by this program, not by the model, and only from facts:
 *   {requestSchema, week, ledgerId, findingId, decisionPoint, registeredMechanismIds, evidenceRefs, readingsAvailable}
 * The model's action text never enters the row. The row passes the PREDICTIVE_TERMS scan or it is not filed (fail closed).
 * Routes (plan-coord condition on #210): a row with a KNOWN decisionPoint goes to the F3 intake file (mechanism_requests.jsonl), which the weekly review
 * compiles like its own findings and routes as RULING_LOOP_1130 F3 says (SELECT with expressible mechanisms -> the mining space, the rest -> F4).
 * A row with decisionPoint UNKNOWN goes only to mechanism_requests_unknown.jsonl in the desk archive; unknownCount() gives the weekly count.
 * Neither file is a QRP ledger and neither is a week file.
 * requestSchema is the F3 row's own key and is kept so the row has the F3 shape; the F3 routing keys (routedTo, routeReason) are the router's, not ours.
 * Dedup (spec 6.4): the same registeredMechanismIds + decisionPoint inside the window appends a reference only. RULING_LOOP_1130 F3 defines no
 * key-and-window rule (only same week bytes, and one row per finding id), so the 28 days of the spec stands as a judgment, recorded in the config.
 * An empty registeredMechanismIds is a key of its own, as the spec reads it (the model could select none).
 */
const fs = require('fs');
const path = require('path');
const { SCHEMAS, READING, need, isObj, isText, HEX64 } = require('./common');
const { scanText } = require('./terms');

const FILE = 'mechanism_requests.jsonl'; // the F3 intake file: MECHANISM_REQUEST_V1 rows with a known decisionPoint, compiled by the weekly review like its own findings
const UNKNOWN_FILE = 'mechanism_requests_unknown.jsonl'; // decisionPoint UNKNOWN only; never compiled into F3, counted in the weekly review (unknownCount)
const DECISION_POINTS = ['SELECT', 'EXIT', 'SIZE', 'ADMIT', 'UNKNOWN'];
const DAY_MS = 86400000;

/** Mapped by the program from the Owner's question; an unmappable question is UNKNOWN (spec 6.1). Order matters: size words first. */
function decisionPointOf(question) {
  const q = String(question);
  if (/多少|仓位|几成|多大|比例/.test(q)) return 'SIZE';
  if (/卖|减仓|清仓|平仓|止损|止盈|离场|退出/.test(q)) return 'EXIT';
  if (/哪只|哪个|哪些|哪一|选|挑|优先/.test(q)) return 'SELECT';
  if (/买|入场|建仓|加仓|进场|上车|要不要上/.test(q)) return 'ADMIT';
  return 'UNKNOWN';
}

/** ISO week id (YYYY-Www) of a YYYY-MM-DD date (Beijing date of askedAt). */
function isoWeekOf(date) {
  const d = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)));
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  const thursday = new Date(d.getTime() + (3 - dow) * DAY_MS);
  const jan1 = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const week = Math.floor((thursday.getTime() - jan1) / DAY_MS / 7) + 1;
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function buildRequestRow({ pack, packSha, parsed, askedAt, question }) {
  const byId = new Map(pack.facts.map((f) => [f.factId, f]));
  const seen = new Set(); const evidenceRefs = [];
  for (const c of [...parsed.basis, ...parsed.againstEvidence]) {
    const s = byId.get(c.factId).source;
    const ref = { file: s.file, path: s.path, sha256: s.sha256 };
    const k = JSON.stringify(ref);
    if (!seen.has(k)) { seen.add(k); evidenceRefs.push(ref); }
  }
  const readingsAvailable = [...new Set(pack.facts.filter((f) => f.class !== 'OWNER' && f.status === 'OK').map((f) => f.name))].sort();
  return {
    requestSchema: SCHEMAS.REQUEST,
    week: isoWeekOf(askedAt.slice(0, 10)),
    ledgerId: null,
    findingId: `JD-${askedAt}-${packSha.slice(0, 8)}`,
    decisionPoint: decisionPointOf(question),
    registeredMechanismIds: [...parsed.registeredMechanismIds],
    evidenceRefs,
    readingsAvailable,
  };
}

function checkRow(row) {
  need(isObj(row) && Object.keys(row).sort().join() === 'decisionPoint,evidenceRefs,findingId,ledgerId,readingsAvailable,registeredMechanismIds,requestSchema,week', 'JD_REQUEST_ROW_INVALID', 'keys');
  need(row.requestSchema === SCHEMAS.REQUEST && /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(row.week) && row.ledgerId === null && isText(row.findingId), 'JD_REQUEST_ROW_INVALID', 'header');
  need(DECISION_POINTS.includes(row.decisionPoint), 'JD_REQUEST_ROW_INVALID', 'decisionPoint');
  need(Array.isArray(row.registeredMechanismIds) && row.registeredMechanismIds.every((i) => /^[A-Z][A-Z0-9_]*(\.[A-Z0-9_]+)+$/.test(i)), 'JD_REQUEST_ROW_INVALID', 'ids');
  need(Array.isArray(row.evidenceRefs) && row.evidenceRefs.length >= 1 && row.evidenceRefs.every((e) => isObj(e) && Object.keys(e).sort().join() === 'file,path,sha256' && isText(e.file) && isText(e.path) && HEX64.test(e.sha256)), 'JD_REQUEST_ROW_INVALID', 'evidenceRefs');
  need(Array.isArray(row.readingsAvailable) && row.readingsAvailable.every((r) => READING.test(r)), 'JD_REQUEST_ROW_INVALID', 'readings');
  return row;
}

const keyOf = (row) => `${row.registeredMechanismIds.join('|')}#${row.decisionPoint}`;

function readLines(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * File one request row, or fold it into an earlier one. Never throws on a refused row (fail closed): the answer then says filed false.
 * @returns {{filed: boolean, requestId: string|null, deduplicated: boolean, reason: string|null}}
 */
function fileMechanismRequest({ archiveDir, row, askedAt, windowDays }) {
  try { checkRow(row); } catch (e) { return { filed: false, requestId: null, deduplicated: false, reason: e.code || 'ROW_INVALID' }; }
  const hits = scanText(JSON.stringify(row));
  if (hits.length) return { filed: false, requestId: null, deduplicated: false, reason: `ROW_WORDING_SCAN:${hits[0]}` };
  const file = path.join(archiveDir, FILE);
  fs.mkdirSync(archiveDir, { recursive: true });
  if (row.decisionPoint === 'UNKNOWN') {
    fs.appendFileSync(path.join(archiveDir, UNKNOWN_FILE), `${JSON.stringify({ kind: 'UNKNOWN', askedAt, week: row.week, row })}\n`);
    return { filed: true, requestId: row.findingId, deduplicated: false, reason: null, route: 'DESK_ARCHIVE_UNKNOWN' };
  }
  const key = keyOf(row); const t = Date.parse(askedAt);
  const first = readLines(file).find((l) => l.kind === 'REQUEST' && l.key === key && Math.abs(t - Date.parse(l.askedAt)) <= windowDays * DAY_MS);
  if (first) {
    fs.appendFileSync(file, `${JSON.stringify({ kind: 'REF', key, askedAt, findingId: row.findingId, refersTo: first.row.findingId, evidenceRefs: row.evidenceRefs })}\n`);
    return { filed: true, requestId: first.row.findingId, deduplicated: true, reason: null, route: 'F3' };
  }
  fs.appendFileSync(file, `${JSON.stringify({ kind: 'REQUEST', key, askedAt, row })}\n`);
  return { filed: true, requestId: row.findingId, deduplicated: false, reason: null, route: 'F3' };
}

/** How many UNKNOWN rows the desk archived in one ISO week: the weekly review reports this number. Read-only. */
function unknownCount({ archiveDir, week }) {
  need(/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(String(week)), 'JD_WEEK_INVALID', String(week));
  return { week, count: readLines(path.join(archiveDir, UNKNOWN_FILE)).filter((l) => l.kind === 'UNKNOWN' && l.week === week).length };
}

module.exports = { FILE, UNKNOWN_FILE, unknownCount, DECISION_POINTS, decisionPointOf, isoWeekOf, buildRequestRow, checkRow, fileMechanismRequest };
