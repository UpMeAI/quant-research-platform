'use strict';
/**
 * AG-21 (AGENT_SPEC FREEZE_1 section 8, ruling Q5): how many first model attempts the validator rejected, and why. Read-only.
 * Input: ask archive records (ASK_ARCHIVE_V1). A rate above 10% is flagged to plan-coord; the count is a record, not a gate.
 * The same function runs on the test fixtures and on the live smoke archive (cli.js retry-stats).
 */
const fs = require('fs');
const path = require('path');

const THRESHOLD = 0.10;

function retryStats(records) {
  const out = { questions: records.length, modelQuestions: 0, firstAttemptRejected: 0, rate: 0, threshold: THRESHOLD, flagged: false, codeCounts: {} };
  for (const r of records) {
    const first = (r.attempts || []).find((a) => a.rawOutput !== null || (a.validation && a.validation.codes.includes('TRUNCATED')));
    if (!first) continue;
    out.modelQuestions += 1;
    if (first.validation.ok) continue;
    out.firstAttemptRejected += 1;
    for (const c of first.validation.codes) out.codeCounts[c] = (out.codeCounts[c] || 0) + 1;
  }
  out.rate = out.modelQuestions ? out.firstAttemptRejected / out.modelQuestions : 0;
  out.flagged = out.rate > THRESHOLD;
  return out;
}

/** Every ASK_ARCHIVE_V1 record under <archiveDir>/ask (read-only walk). */
function readAskArchive(archiveDir) {
  const root = path.join(archiveDir, 'ask'); const out = [];
  let dirs; try { dirs = fs.readdirSync(root).sort(); } catch { return out; }
  for (const d of dirs) {
    let names; try { names = fs.readdirSync(path.join(root, d)).filter((x) => x.endsWith('.json') && !x.startsWith('.')).sort(); } catch { continue; }
    for (const n of names) { const rec = JSON.parse(fs.readFileSync(path.join(root, d, n), 'utf8')); if (rec.schema === 'ASK_ARCHIVE_V1') out.push(rec); }
  }
  return out;
}

module.exports = { THRESHOLD, retryStats, readAskArchive };
