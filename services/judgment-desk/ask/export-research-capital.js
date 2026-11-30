#!/usr/bin/env node
'use strict';
/**
 * Research-capital exporter (AGENT_SPEC FREEZE_1 section 5, "How F, L, S and M reach the agent"). A producer, run by a QRP timer, NOT part of
 * the agent: the agent's entry points never load this file (AG-17). It copies the fields the agent needs from
 *   F  $QRP_DATA_DIR/research/ashare_sealed_verdicts.jsonl, overseas_sealed_verdicts.jsonl
 *   L  $QRP_DATA_DIR/research/trials.jsonl, overfit_disclosures.jsonl
 *   S  $QRP_DATA_DIR/research/data_segments.jsonl
 *   M  the research master table (the master-table generator is its one producer; this only reads it)
 *   G  config/research_mechanism_register.v1.json
 * into one JD_EXPORT_FACTS_V1 file (class RC) under the agent's read-only export dir. It never drops a row; it trims fields only, by TRIM_RULE.
 * Every write is to the one --out file, through a temp name and a rename, mode 0444. Nothing else is written, nothing is deleted.
 *   node export-research-capital.js --qrp-data-dir DIR --master-table FILE --out FILE --producer-commit SHA [--register FILE] [--generated-at ISO]
 */
const fs = require('fs');
const path = require('path');

const TRIM_RULE = 'RESEARCH_CAPITAL_TRIM_V1: every row of every source is kept; each row keeps only the identity, date, status and verdict fields listed in FIELDS; local file paths (file_ref, refs), metrics and statistics (metrics, skew, kurt, sr_*, psr0, dsr, pbo, t_months, n_hat, v) and free-form evidence lists (auth, detail) are dropped, because the minimal agent gives no frequency answer (AGENT_SPEC R6) and the repo is public; overfit_disclosure keeps evidence_gate.decision as evidence_decision.';
const FIELDS = Object.freeze({
  sealed_verdict: ['market', 'result_id', 'entry_id', 'kind', 'strategy_ref', 'case_ref', 'sealed_on', 'decision', 'file_sha256', 'lock_hash', 'supersedes_ref', 'supersede_reason', 'defect_ref'],
  trial: ['trial_id', 'row_kind', 'family_id', 'market', 'shared_mechanism', 'study_ref', 'stage', 'role', 'registration_mode', 'study_verdict', 'registered_at', 'supersedes'],
  overfit_disclosure: ['disclosure_id', 'family_id', 'study_ref', 'verdict_trial_ref', 'n_raw', 'n_is_lower_bound', 'segment_labels', 'evidence_decision', 'registered_at', 'supersedes'],
  data_segment: ['mark_id', 'family_id', 'market', 'from', 'to', 'label', 'seen_kind', 'reason', 'registered_at', 'supersedes'],
  master_row: ['id', 'market', 'group', 'q', 'status', 'verdict', 'strength', 'use', 'missing', 'next'],
  mechanism: ['mechanism_id', 'title_zh'],
});
const pick = (row, keys) => { const o = {}; for (const k of keys) o[k] = row[k] === undefined ? null : row[k]; return o; };

/** Pure: the RC export document from parsed inputs. Same inputs -> same bytes. */
function buildResearchCapital({ ashareVerdicts, overseasVerdicts, trials, disclosures, segments, masterTable, register, producerCommit, generatedAt }) {
  const facts = [];
  for (const r of ashareVerdicts) facts.push({ name: 'sealed_verdict', value: pick({ ...r, market: 'CN' }, FIELDS.sealed_verdict) });
  for (const r of overseasVerdicts) facts.push({ name: 'sealed_verdict', value: pick({ ...r, market: 'OVERSEAS' }, FIELDS.sealed_verdict) });
  for (const r of (masterTable && Array.isArray(masterTable.items) ? masterTable.items : [])) facts.push({ name: 'master_row', value: pick(r, FIELDS.master_row) });
  for (const r of (register && Array.isArray(register.mechanisms) ? register.mechanisms : [])) facts.push({ name: 'mechanism', value: pick(r, FIELDS.mechanism) });
  for (const r of trials) facts.push({ name: 'trial', value: pick(r, FIELDS.trial) });
  for (const r of disclosures) facts.push({ name: 'overfit_disclosure', value: pick({ ...r, evidence_decision: r.evidence_gate && r.evidence_gate.decision !== undefined ? r.evidence_gate.decision : null }, FIELDS.overfit_disclosure) });
  for (const r of segments) facts.push({ name: 'data_segment', value: pick(r, FIELDS.data_segment) });
  return {
    schema: 'JD_EXPORT_FACTS_V1', class: 'RC', contract: 'RESEARCH_CAPITAL_V1', producerCommit, generatedAt, trimRule: TRIM_RULE,
    asOf: generatedAt.slice(0, 10), dataCutoff: generatedAt, facts,
  };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l, i) => { try { return JSON.parse(l); } catch { throw new Error(`RC_JSONL_INVALID ${path.basename(file)}:${i + 1}`); } });
}

function main(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { a[argv[i].slice(2)] = argv[i + 1]; i++; }
  for (const k of ['qrp-data-dir', 'master-table', 'out', 'producer-commit']) if (!a[k]) { process.stderr.write(`missing --${k}\n`); return 2; }
  if (!/^[0-9a-f]{40}$/.test(a['producer-commit'])) { process.stderr.write('--producer-commit must be a 40-hex git sha\n'); return 2; }
  const generatedAt = a['generated-at'] || `${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 19)}+08:00`;
  const rd = path.join(a['qrp-data-dir'], 'research');
  const doc = buildResearchCapital({
    ashareVerdicts: readJsonl(path.join(rd, 'ashare_sealed_verdicts.jsonl')),
    overseasVerdicts: readJsonl(path.join(rd, 'overseas_sealed_verdicts.jsonl')),
    trials: readJsonl(path.join(rd, 'trials.jsonl')),
    disclosures: readJsonl(path.join(rd, 'overfit_disclosures.jsonl')),
    segments: readJsonl(path.join(rd, 'data_segments.jsonl')),
    masterTable: JSON.parse(fs.readFileSync(a['master-table'], 'utf8')),
    register: JSON.parse(fs.readFileSync(a.register || path.join(__dirname, '..', '..', '..', 'config', 'research_mechanism_register.v1.json'), 'utf8')),
    producerCommit: a['producer-commit'], generatedAt,
  });
  const out = path.resolve(a.out);
  const tmp = path.join(path.dirname(out), `.${path.basename(out)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(doc)}\n`, { mode: 0o444, flag: 'wx' });
  fs.renameSync(tmp, out); // replaces the previous export atomically (the previous bytes are superseded, as every export run is)
  process.stdout.write(`${JSON.stringify({ out, facts: doc.facts.length, generatedAt })}\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { TRIM_RULE, FIELDS, buildResearchCapital };
