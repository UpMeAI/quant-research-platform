'use strict';
/**
 * The fact pack (spec section 2, JD-1): the ONLY thing the model reads. Built by a deterministic program from read-only export files.
 * Same instant (askedAt, an input) + same files + same question = the same bytes. No clock, no randomness, no network, no database.
 *   class A  PLAYBOOK_STATE_V1 (NOTE_1), read through STATE_INDEX.jsonl
 *   class B..I  JD_EXPORT_FACTS_V1 files listed in config.sources (the producers' exports are mapped to this one reading format by ops)
 *   OWNER   the Owner's own words, listed last and flagged: it is a statement, not a system reading, and it is never citable.
 * A class with nothing usable is MISSING (or STALE) with a named reason; it carries no fact and is listed in pack.missing (JD-10).
 */
const fs = require('fs');
const path = require('path');
const { SCHEMAS, CLASSES, READING, ISO8, isObj, isText, need, canonicalJson, sha256 } = require('./common');
const { latestState, calendarDaysBetween } = require('./playbook-state');
const { isPosmgmtName, validateReading } = require('./posmgmt-readings');

const EXPORT_KEYS = ['schema', 'class', 'asOf', 'dataCutoff', 'facts'];
const QUESTION_MAX = 2000;

class ExportInvalid extends Error { constructor(code) { super(code); this.code = code; } }

function readExport(file, cls, allowEmpty = false) {
  const bytes = fs.readFileSync(file);
  let doc; try { doc = JSON.parse(bytes.toString('utf8')); } catch { throw new ExportInvalid('JSON'); }
  if (!isObj(doc) || Object.keys(doc).some((k) => !EXPORT_KEYS.includes(k)) || EXPORT_KEYS.some((k) => !(k in doc))) throw new ExportInvalid('KEYS');
  if (doc.schema !== SCHEMAS.EXPORT) throw new ExportInvalid('SCHEMA');
  if (doc.class !== cls) throw new ExportInvalid('CLASS');
  if (!isText(doc.asOf) || !isText(doc.dataCutoff)) throw new ExportInvalid('TIMES');
  // class E: the age is measured from dataCutoff, so it must start with a calendar date (an unreadable one is INVALID, never silently fresh)
  if (cls === 'E' && !/^\d{4}-\d{2}-\d{2}T/.test(doc.dataCutoff)) throw new ExportInvalid('TIMES');
  // facts [] is valid only for a path the config marks allowEmpty (JD_SOURCES_E: the posmgmt exports have nothing to say at 0 positions); every other file keeps the non-empty rule
  if (!Array.isArray(doc.facts) || (!doc.facts.length && !allowEmpty)) throw new ExportInvalid('FACTS');
  for (const f of doc.facts) {
    if (!isObj(f) || Object.keys(f).sort().join() !== 'name,value' || !READING.test(f.name)) throw new ExportInvalid('FACT_SHAPE');
    // posmgmt_* facts (POSITION_MGMT_LAYER_V1 P3) are class E only and must match their closed shape; otherwise the whole export is invalid (fail closed)
    if (isPosmgmtName(f.name)) {
      if (cls !== 'E') throw new ExportInvalid('POSMGMT_CLASS');
      try { validateReading(f.name, f.value); } catch { throw new ExportInvalid('POSMGMT_SHAPE'); }
    }
  }
  return { doc, sha: sha256(bytes) };
}

function playbookFacts(st, playbookId) {
  const d = st.doc; const file = `playbooks/${playbookId}/${st.file}`;
  const mk = (name, ptr, value, missing = false) => ({ class: 'A', name, status: missing ? 'MISSING' : 'OK', value, source: { file, path: ptr, sha256: st.sha256 }, asOf: d.sessionDate, dataCutoff: d.dataCutoff });
  const facts = [
    mk('playbook_state', '/state', { playbookId: d.playbookId, state: d.state, previousState: d.previousState, transition: d.transition, joinedMidway: d.joinedMidway, sessionDate: d.sessionDate, evaluatedAt: d.evaluatedAt, dataCutoff: d.dataCutoff, contractSha256: d.contractSha256 }),
    mk('playbook_episode', '/episode', d.episode),
  ];
  d.conditions.forEach((c, i) => facts.push(mk(`playbook_condition_${c.id.toLowerCase()}`, `/conditions/${i}`, { value: c.value, threshold: c.threshold, comparator: c.comparator, met: c.met }, c.met === null)));
  facts.push(mk('playbook_pause_check', '/pauseCheck', d.pauseCheck, d.pauseCheck.met === null));
  facts.push(mk('playbook_next_action', '/nextAction', d.nextAction));
  return facts;
}

/**
 * @param {{askedAt: string, question: string, config: object, paths: {exportDir: string, playbookStateDir: string}}} args
 * @returns {{pack: object, packSha: string, bytes: string}}
 */
function buildFactPack({ askedAt, question, config, paths }) {
  need(ISO8.test(askedAt || ''), 'JD_ASKED_AT_INVALID', String(askedAt));
  need(isText(question) && question.length <= QUESTION_MAX, 'JD_QUESTION_INVALID');
  const classes = {}; const facts = []; const missing = [];

  // class A
  const st = latestState({ playbookStateDir: paths.playbookStateDir, playbookId: config.playbookId, askedAt, maxAgeDays: config.playbookStateMaxAgeDays, contractSha256: config.playbookContractSha256 });
  if (st.status === 'OK') {
    classes.A = { status: 'OK', reason: null, files: [{ file: `playbooks/${config.playbookId}/${st.file}`, sha256: st.sha256 }] };
    for (const f of playbookFacts(st, config.playbookId)) { facts.push(f); if (f.status === 'MISSING') missing.push(`A:${f.name}`); }
    for (const m of st.doc.missing) missing.push(`A:input:${m}`);
  } else {
    classes.A = { status: st.status, reason: st.reason, files: st.file ? [{ file: `playbooks/${config.playbookId}/${st.file}`, sha256: st.sha256 }] : [] };
    missing.push(`A:${st.reason}`);
  }

  // class B..I
  for (const c of CLASSES.filter((x) => x !== 'A')) {
    const list = config.sources[c].map((e) => (typeof e === 'string' ? { path: e, allowEmpty: false } : e)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const files = []; const problems = []; let ok = 0; let empty = 0;
    for (const { path: rel, allowEmpty } of list) {
      let ex;
      try { ex = readExport(path.join(paths.exportDir, rel), c, allowEmpty); } catch (e) {
        problems.push(e instanceof ExportInvalid ? `${c}:EXPORT_INVALID:${rel}:${e.code}` : `${c}:FILE_NOT_FOUND:${rel}`);
        if (c === 'E') files.push(e instanceof ExportInvalid ? { file: `export/${rel}`, sha256: null, status: 'INVALID', code: e.code } : { file: `export/${rel}`, sha256: null, status: 'MISSING' });
        continue;
      }
      // class E age rule (JD_SOURCES_E, plan-coord): the same limit as class A, config.playbookStateMaxAgeDays (4, a judgment: a Friday file read on Monday is 3 calendar days old),
      // measured from the file's own dataCutoff. A file past the limit is STALE: its facts are not loaded and it is never EMPTY, MISSING or INVALID.
      if (c === 'E') {
        const ageDays = calendarDaysBetween(ex.doc.dataCutoff.slice(0, 10), askedAt.slice(0, 10));
        if (ageDays > config.playbookStateMaxAgeDays) {
          files.push({ file: `export/${rel}`, sha256: ex.sha, status: 'STALE', factCount: ex.doc.facts.length, asOf: ex.doc.asOf, dataCutoff: ex.doc.dataCutoff, ageDays });
          problems.push(`${c}:STALE_EXPORT:${rel}`);
          continue;
        }
      }
      if (ex.doc.facts.length === 0) { // an allowed empty file: EMPTY, not MISSING / INVALID / STALE; no fact, no sentinel
        files.push({ file: `export/${rel}`, sha256: ex.sha, status: 'EMPTY', factCount: 0, asOf: ex.doc.asOf, dataCutoff: ex.doc.dataCutoff });
        empty++;
        continue;
      }
      files.push(c === 'E' ? { file: `export/${rel}`, sha256: ex.sha, status: 'OK', factCount: ex.doc.facts.length, asOf: ex.doc.asOf, dataCutoff: ex.doc.dataCutoff } : { file: `export/${rel}`, sha256: ex.sha });
      ex.doc.facts.forEach((f, i) => {
        const isMissing = f.value === null;
        facts.push({ class: c, name: f.name, status: isMissing ? 'MISSING' : 'OK', value: f.value, source: { file: `export/${rel}`, path: `/facts/${i}/value`, sha256: ex.sha }, asOf: ex.doc.asOf, dataCutoff: ex.doc.dataCutoff });
        if (isMissing) missing.push(`${c}:${f.name}`); else ok++;
      });
    }
    missing.push(...problems);
    if (c === 'E' && list.length) {
      // class E status is derived from the per-file states (OK, EMPTY, MISSING, INVALID, STALE), which are in files unchanged.
      // MISSING only when no file is OK or EMPTY; a measured "0 positions" is never hidden behind "no data".
      const states = files.map((f) => f.status);
      const has = (s) => states.includes(s);
      let status; let reason = null;
      // PARTIAL means something is missing or bad; it never means "some files have positions and some have none".
      if (states.every((s) => s === 'OK' || s === 'EMPTY')) status = has('OK') ? 'OK' : 'EMPTY';
      else if (has('OK') || has('EMPTY')) status = 'PARTIAL'; // at least one OK or EMPTY, plus a MISSING, INVALID or STALE file
      else if (states.every((s) => s === 'STALE')) { status = 'STALE'; reason = 'STALE_EXPORT'; } else { status = 'MISSING'; reason = (problems[0] || 'NO_USABLE_FACT').replace(/^[A-I]:/, ''); }
      classes[c] = { status, reason, files };
    } else if (ok > 0) classes[c] = { status: 'OK', reason: null, files };
    else if (empty > 0 && !problems.length && empty === list.length) classes[c] = { status: 'EMPTY', reason: null, files };
    else {
      const reason = !list.length ? 'NO_SOURCE_CONFIGURED' : (problems[0] || 'NO_USABLE_FACT').replace(/^[A-I]:/, '');
      classes[c] = { status: 'MISSING', reason, files };
      if (!list.length) missing.push(`${c}:NO_SOURCE_CONFIGURED`);
      else if (!problems.length) missing.push(`${c}:NO_USABLE_FACT`);
    }
  }

  // the Owner's statement, last: a statement, not a system reading
  facts.push({ class: 'OWNER', name: 'owner_statement', status: 'OK', value: question, source: { file: 'owner_statement', path: '', sha256: sha256(question) }, asOf: askedAt, dataCutoff: askedAt });
  const numbered = facts.map((f, i) => ({ factId: `F-${i + 1}`, ...f, fetchedAt: askedAt }));
  const pack = { schema: SCHEMAS.FACT_PACK, askedAt, playbookContractSha256: config.playbookContractSha256, classes, facts: numbered, missing: [...new Set(missing)] };
  const bytes = canonicalJson(pack);
  return { pack, packSha: sha256(bytes), bytes };
}

module.exports = { buildFactPack, QUESTION_MAX };
