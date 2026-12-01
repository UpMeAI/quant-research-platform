#!/usr/bin/env node
'use strict';

/**
 * R-REGIME-FACTOR-1 P1 slice 1 CLI. Linux only (refuses on any other platform). Output is always OUTPUT_ROOT on lane2.
 *
 *   NODE_PATH=<V6 node_modules> RF1_REPLAY_DATABASE_URL=... nice -n 19 node services/regime-factor-state/cli.js \
 *     --v6-sha <40 hex> [--v6-git-dir <bare repo>] [--to YYYY-MM-DD] [--deadline <ISO>] [--q0-facts <ndjson>] [--code-sha <sha>]
 *
 * Exit: 0 complete or already complete; 75 stopped (resume by running the same command); 64 refusal (arguments, platform,
 * lane2 floor, output cap); 65 database not read-only. SIGTERM/SIGINT stop between months and leave only whole files.
 */
const fs = require('node:fs');
const path = require('node:path');
const { OUTPUT_ROOT, runState } = require('./run');
const { filesRead, loadV6, stageV6 } = require('./v6-source');
const { makePool, openDbSource } = require('./db-source');

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1];
  return out;
}

async function main() {
  const a = args(process.argv.slice(2));
  if (process.platform !== 'linux') { process.stderr.write('REFUSED:NOT_LINUX\n'); return 64; }
  if (!/^[0-9a-f]{40}$/.test(a['v6-sha'] || '')) { process.stderr.write('REFUSED:V6_SHA_REQUIRED\n'); return 64; }
  let stop = false;
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stop = true; });
  const deadline = a.deadline ? Date.parse(a.deadline) : null;
  if (a.deadline && !Number.isFinite(deadline)) { process.stderr.write('REFUSED:DEADLINE_INVALID\n'); return 64; }
  const shouldStop = () => stop || (deadline !== null && Date.now() >= deadline);

  const gitDir = a['v6-git-dir'] || '/srv/v6-prod/ci/git/Ashare-V6.git';
  const staged = stageV6({ gitDir, sha: a['v6-sha'], destRoot: a.scratch || '/srv/research-lane2/scratch/rf1-p1s1' });
  const v6 = loadV6(staged.root);
  const v6Info = { sha: staged.sha, treeShas: staged.treeShas, filesRead: filesRead(staged.root) };
  const pool = makePool({ pgModule: a['pg-module'] || 'pg', urlEnv: a['db-url-env'] || 'RF1_REPLAY_DATABASE_URL' });
  try {
    const source = await openDbSource({ pool, v6, to: a.to || null, dbLabel: a['db-label'] || 'ashare_v6_replay_c3fwd' });
    const q0Bytes = a['q0-facts'] ? fs.readFileSync(a['q0-facts']) : null;
    const q0Facts = q0Bytes ? q0Bytes.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : null;
    // rf1-tool-fingerprint-q0: the q0 facts file's sha goes into the run fingerprint (run.js) and the manifest.
    const q0FactsSha256 = q0Bytes ? require('node:crypto').createHash('sha256').update(q0Bytes).digest('hex') : null;
    fs.mkdirSync(OUTPUT_ROOT, { recursive: true });
    const result = await runState({ v6, v6Info, source, outDir: OUTPUT_ROOT, shouldStop, q0Facts, q0FactsSha256, codeSha: a['code-sha'] || null });
    process.stdout.write(`${JSON.stringify({ status: result.status, fingerprint: result.fingerprint, completedMonths: result.completedMonths ?? null, totalMonths: result.totalMonths ?? null, out: path.join(OUTPUT_ROOT, 'MANIFEST.json') })}\n`);
    return result.status === 'STOPPED' ? 75 : 0;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    const message = String(error.message || 'UNKNOWN').split('\n')[0];
    process.stderr.write(`FAILED:${message}\n`);
    process.exitCode = message.startsWith('DB_NOT_READ_ONLY') ? 65 : message.startsWith('LANE2_FLOOR') || message.startsWith('OUTPUT_ESTIMATE') ? 64 : 1;
  });
}

module.exports = { args, main };
