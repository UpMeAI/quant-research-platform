'use strict';
/**
 * The ask fact pack (AGENT_SPEC FREEZE_1 sections 2 (2), 5; JD-1 determinism reused). The only thing the model reads.
 * Built by this program from read-only export files under the export dir: same askedAt + same files + same question = the same bytes.
 * No clock, no randomness, no network, no database. A class with nothing usable is MISSING or STALE with a named reason and carries no fact.
 *   B, D         JD_EXPORT_FACTS_V1 files (market state / rule texts), listed in config.sources
 *   T            the M14 candle export (TA_CANDLE_FACTS_V1): only the asked security, only the last config.patternSessions sessions
 *   RC_VERDICT   research capital: sealed verdicts and master-table rows of the asked research ids
 *   RC_TRIAL     research capital: trial rows (and the mechanisms they name)
 *   RC_INVENTORY research capital: data segments and master-table rows
 *   OWNER        the question, last, flagged OWNER_STATEMENT: never citable
 */
const fs = require('fs');
const path = require('path');
const { ISO8, READING, isObj, isText, need, canonicalJson, sha256 } = require('../common');

const QUESTION_MAX = 2000;
const NEEDS = Object.freeze(['B', 'D', 'T', 'RC_VERDICT', 'RC_TRIAL', 'RC_INVENTORY']);
const FACT_TYPE = Object.freeze({ B: 'SYSTEM_FACT', D: 'SYSTEM_FACT', T: 'PATTERN_READING', sealed_verdict: 'RESEARCH_VERDICT', master_row: 'RESEARCH_VERDICT', trial: 'SYSTEM_FACT', overfit_disclosure: 'SYSTEM_FACT', data_segment: 'SYSTEM_FACT', mechanism: 'SYSTEM_FACT' });
const RC_NAMES = Object.freeze(['sealed_verdict', 'master_row', 'mechanism', 'trial', 'overfit_disclosure', 'data_segment']);
const RC_KEYS = ['schema', 'class', 'contract', 'producerCommit', 'generatedAt', 'trimRule', 'asOf', 'dataCutoff', 'facts'];
const T_KEYS = ['schema', 'asOf', 'dataCutoff', 'talibVersion', 'rows'];
const T_OPTIONAL = ['_comment', 'contract', 'producerCommit', 'generatedAt'];
const T_ROW = ['securityId', 'session', 'fn', 'nameZh', 'directionSign', 'confirmedAfterClose', 'talibVersion', 'inputBarSha'];
const DATE = /^\d{4}-\d{2}-\d{2}/;
const STATE_FACT = 'market_state_cn_session'; // the V6 MARKET_STATE_CN export (class B)

class Invalid extends Error { constructor(code) { super(code); this.code = code; } }

function readFile(exportDir, rel) {
  let bytes;
  try { bytes = fs.readFileSync(path.join(exportDir, rel)); } catch { return { err: `FILE_NOT_FOUND:${rel}` }; }
  try { return { doc: JSON.parse(bytes.toString('utf8')), sha: sha256(bytes) }; } catch { return { err: `EXPORT_INVALID:${rel}:JSON` }; }
}

const days = (a, b) => Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000);

/** The age rule of R4: a file whose dataCutoff is older than maxAge calendar days is STALE (its facts are not loaded). */
function ageOf(doc, askedAt) { return DATE.test(doc.dataCutoff || '') ? days(doc.dataCutoff.slice(0, 10), askedAt.slice(0, 10)) : null; }

function checkExport(doc, cls) {
  if (!isObj(doc)) throw new Invalid('KEYS');
  const keys = cls === 'RC' ? RC_KEYS : ['schema', 'class', 'asOf', 'dataCutoff', 'facts'];
  if (Object.keys(doc).some((k) => !keys.includes(k)) || keys.some((k) => !(k in doc))) throw new Invalid('KEYS');
  if (doc.schema !== 'JD_EXPORT_FACTS_V1' || doc.class !== cls) throw new Invalid('SCHEMA');
  if (!isText(doc.asOf) || !isText(doc.dataCutoff)) throw new Invalid('TIMES');
  if (!Array.isArray(doc.facts) || !doc.facts.length) throw new Invalid('FACTS');
  for (const f of doc.facts) {
    if (!isObj(f) || Object.keys(f).sort().join() !== 'name,value' || !READING.test(f.name)) throw new Invalid('FACT_SHAPE');
    if (cls === 'RC' && (!RC_NAMES.includes(f.name) || !isObj(f.value))) throw new Invalid('FACT_SHAPE');
  }
}

function checkT(doc) {
  if (!isObj(doc) || T_KEYS.some((k) => !(k in doc)) || Object.keys(doc).some((k) => !T_KEYS.includes(k) && !T_OPTIONAL.includes(k))) throw new Invalid('KEYS');
  if (doc.schema !== 'TA_CANDLE_FACTS_V1') throw new Invalid('SCHEMA');
  if (!isText(doc.asOf) || !isText(doc.dataCutoff)) throw new Invalid('TIMES');
  if (!Array.isArray(doc.rows)) throw new Invalid('ROWS');
  for (const r of doc.rows) if (!isObj(r) || T_ROW.some((k) => !(k in r)) || !isText(r.securityId) || !DATE.test(r.session || '') || !isText(r.fn) || !isText(r.nameZh)) throw new Invalid('ROW_SHAPE');
}

/** CJK keyword of a trial question, after the routing words are removed ("测过哪些动量因子" -> "动量"). */
function trialKeyword(question) {
  const rest = String(question).normalize('NFKC').replace(/测试过|测过|试过|跑过|试验|做过|哪些|什么|因子|策略|机制|想法|这个|有没有|没有|是否|了|吗|呢|的|过|有/g, '');
  const m = rest.match(/[一-龥]{2,}/);
  return m ? m[0] : null;
}

/** id as a whole token run of a field: R-STK-1 matches CN-R-STK-1 and CN-R-STK-1-D4, never CN-R-STK-10 */
const idMatch = (id, ...fields) => { const re = new RegExp(`(^|[-:])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[-:#])`); return fields.some((f) => typeof f === 'string' && re.test(f)); };

/** Registered mechanisms whose Chinese title holds the question's keyword ([] when there is no keyword or no match). */
function mechanismsFor(rcFacts, question) {
  const kw = trialKeyword(question);
  return kw ? rcFacts.filter((f) => f.name === 'mechanism' && String(f.value.title_zh || '').includes(kw)) : [];
}

function selectRc(need, rcFacts, { researchIds = [], question }) {
  const by = (n) => rcFacts.filter((f) => f.name === n);
  if (need === 'RC_INVENTORY') return [...by('data_segment'), ...by('master_row')];
  if (need === 'RC_VERDICT') {
    if (!researchIds.length) return by('sealed_verdict');
    return [
      ...by('sealed_verdict').filter((f) => researchIds.some((id) => idMatch(id, f.value.entry_id, f.value.result_id) || f.value.strategy_ref === id)),
      ...by('master_row').filter((f) => researchIds.includes(f.value.id)),
    ];
  }
  // RC_TRIAL
  const trials = by('trial');
  if (researchIds.length) return trials.filter((f) => researchIds.some((id) => idMatch(id, f.value.study_ref, f.value.family_id, f.value.trial_id) || f.value.shared_mechanism === id));
  const mechs = mechanismsFor(rcFacts, question);
  if (!mechs.length) return trials;
  const ids = new Set(mechs.map((f) => f.value.mechanism_id));
  return [...mechs, ...trials.filter((f) => ids.has(f.value.shared_mechanism))];
}

/**
 * @param {{askedAt: string, question: string, needs: string[], entity: object|null, researchIds?: string[], config: object, exportDir: string}} args
 * @returns {{pack: object, packSha: string, bytes: string}}
 */
function buildAskPack({ askedAt, question, needs, entity = null, researchIds = [], config, exportDir }) {
  need(ISO8.test(askedAt || ''), 'ASK_ASKED_AT_INVALID', String(askedAt));
  need(isText(question) && question.length <= QUESTION_MAX, 'ASK_QUESTION_INVALID');
  need(Array.isArray(needs) && needs.every((n) => NEEDS.includes(n)), 'ASK_NEEDS_INVALID', String(needs));
  const classes = {}; const facts = []; const missing = [];
  const mkFact = (cls, name, value, file, ptr, sha, doc, extraSource = {}) => ({ class: cls, name, status: value === null ? 'MISSING' : 'OK', value, factType: FACT_TYPE[cls] || FACT_TYPE[name], source: { file: `export/${file}`, path: ptr, sha256: sha, ...extraSource }, asOf: doc.asOf, dataCutoff: doc.dataCutoff });
  const fail = (c, status, reason, files = []) => { classes[c] = { status, reason, files }; missing.push(`${c}:${reason}`); };

  for (const c of needs.filter((x) => x === 'B' || x === 'D')) {
    const list = [...config.sources[c]].sort();
    if (!list.length) { fail(c, 'MISSING', 'NO_SOURCE_CONFIGURED'); continue; }
    const files = []; const problems = []; let ok = 0; let stale = 0;
    for (const rel of list) {
      const r = readFile(exportDir, rel);
      if (r.err) { problems.push(r.err); continue; }
      try { checkExport(r.doc, c); } catch (e) { problems.push(`EXPORT_INVALID:${rel}:${e.code}`); continue; }
      const age = ageOf(r.doc, askedAt);
      if (c === 'B' && (age === null || age > config.maxAgeDays.B)) { files.push({ file: `export/${rel}`, sha256: r.sha, status: 'STALE', ageDays: age }); problems.push(`STALE_EXPORT:${rel}:${age}d`); stale++; continue; }
      files.push({ file: `export/${rel}`, sha256: r.sha, status: 'OK' });
      // MARKET_STATE_CN: one fact per business_date; only the latest config.stateSessions sessions enter a pack (oldest first, file order kept)
      const sessionDates = r.doc.facts.filter((f) => f.name === STATE_FACT && isObj(f.value) && DATE.test(f.value.businessDate || '')).map((f) => f.value.businessDate);
      const keepDates = new Set([...new Set(sessionDates)].sort().slice(-config.stateSessions));
      r.doc.facts.forEach((f, i) => { if (f.name === STATE_FACT && !(isObj(f.value) && keepDates.has(f.value.businessDate))) return; const x = mkFact(c, f.name, f.value, rel, `/facts/${i}/value`, r.sha, r.doc); facts.push(x); if (x.status === 'MISSING') missing.push(`${c}:${f.name}`); else ok++; });
    }
    missing.push(...problems.map((p) => `${c}:${p}`));
    if (ok) classes[c] = { status: problems.length ? 'PARTIAL' : 'OK', reason: null, files };
    else classes[c] = { status: stale && stale === problems.length ? 'STALE' : 'MISSING', reason: problems[0] || 'NO_USABLE_FACT', files };
  }

  if (needs.includes('T')) {
    const rel = config.sources.T;
    const r = readFile(exportDir, rel);
    let reason = null;
    if (r.err) reason = r.err;
    else { try { checkT(r.doc); } catch (e) { reason = `EXPORT_INVALID:${rel}:${e.code}`; } }
    if (reason) fail('T', 'MISSING', reason);
    else if (!entity) fail('T', 'MISSING', 'NO_ENTITY', [{ file: `export/${rel}`, sha256: r.sha }]);
    else {
      const age = ageOf(r.doc, askedAt);
      if (age === null || age > config.maxAgeDays.T) fail('T', 'STALE', `STALE_EXPORT:${rel}:${age}d`, [{ file: `export/${rel}`, sha256: r.sha }]);
      else {
        const rows = r.doc.rows.map((row, i) => ({ row, i })).filter(({ row }) => row.securityId === entity.tsCode && (row.status === undefined || row.status === 'HIT'));
        const sessions = [...new Set(rows.map(({ row }) => row.session.slice(0, 10)))].sort().slice(-config.patternSessions);
        const keep = rows.filter(({ row }) => sessions.includes(row.session.slice(0, 10))).sort((a, b) => (a.row.session < b.row.session ? -1 : a.row.session > b.row.session ? 1 : a.row.fn < b.row.fn ? -1 : a.row.fn > b.row.fn ? 1 : 0));
        if (!keep.length) fail('T', 'MISSING', `NO_CONFIRMED_PATTERN_ROWS:${entity.tsCode}`, [{ file: `export/${rel}`, sha256: r.sha }]);
        else {
          classes.T = { status: 'OK', reason: null, files: [{ file: `export/${rel}`, sha256: r.sha }] };
          for (const { row, i } of keep) {
            const value = { securityId: row.securityId, session: row.session, fn: row.fn, nameZh: row.nameZh, directionSign: row.directionSign, confirmedAfterClose: row.confirmedAfterClose, talibVersion: row.talibVersion };
            facts.push(mkFact('T', 'candle_pattern', value, rel, `/rows/${i}`, r.sha, r.doc, { inputBarSha: row.inputBarSha }));
          }
        }
      }
    }
  }

  const rcNeeds = needs.filter((x) => x.startsWith('RC_'));
  if (rcNeeds.length) {
    const rel = config.sources.RC;
    const r = readFile(exportDir, rel);
    let reason = null;
    if (r.err) reason = r.err;
    else { try { checkExport(r.doc, 'RC'); } catch (e) { reason = `EXPORT_INVALID:${rel}:${e.code}`; } }
    const all = reason ? [] : r.doc.facts.map((f, i) => ({ ...f, i }));
    for (const nd of rcNeeds) {
      if (reason) { fail(nd, 'MISSING', reason); continue; }
      const sel = selectRc(nd, all, { researchIds, question });
      if (!sel.length) { fail(nd, 'MISSING', researchIds.length ? `NO_ROWS_FOR:${researchIds.join(',')}` : 'NO_ROWS', [{ file: `export/${rel}`, sha256: r.sha }]); continue; }
      const kept = sel.slice(0, config.listMax);
      const rowsOf = (list) => list.filter((f) => f.name !== 'mechanism').length; // mechanisms are context, not rows
      classes[nd] = { status: 'OK', reason: null, files: [{ file: `export/${rel}`, sha256: r.sha }], rows: rowsOf(sel), listed: rowsOf(kept) };
      if (nd === 'RC_TRIAL' && !researchIds.length) { const kw = trialKeyword(question); classes[nd].keyword = kw ? { word: kw, matched: mechanismsFor(all, question).length > 0 } : null; }
      for (const f of kept) facts.push(mkFact(nd, f.name, f.value, rel, `/facts/${f.i}/value`, r.sha, r.doc));
    }
  }

  facts.push({ class: 'OWNER', name: 'owner_statement', status: 'OK', value: question, factType: 'OWNER_STATEMENT', source: { file: 'owner_statement', path: '', sha256: sha256(question) }, asOf: askedAt, dataCutoff: askedAt });
  const numbered = facts.map((f, i) => ({ factId: `F-${i + 1}`, ...f, fetchedAt: askedAt }));
  const pack = { schema: 'ASK_FACT_PACK_V1', askedAt, needs: [...needs], entity: entity ? { tsCode: entity.tsCode, name: entity.name } : null, researchIds: [...researchIds], classes, facts: numbered, missing: [...new Set(missing)] };
  const bytes = canonicalJson(pack);
  return { pack, packSha: sha256(bytes), bytes };
}

/** Read the security names export for the router; any problem gives [] (codes still resolve; names do not). */
function readNames(exportDir, rel) {
  const r = readFile(exportDir, rel);
  if (r.err || !isObj(r.doc) || r.doc.schema !== 'SECURITY_NAMES_V1' || !Array.isArray(r.doc.names)) return [];
  return r.doc.names.filter((n) => isObj(n) && isText(n.tsCode) && isText(n.name)).map((n) => ({ tsCode: n.tsCode, name: n.name }));
}

module.exports = { buildAskPack, readNames, trialKeyword, NEEDS, QUESTION_MAX, STATE_FACT };
