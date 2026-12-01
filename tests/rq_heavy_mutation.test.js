'use strict';
/**
 * w-r-b G4, frozen HR-27 (AQ_HEAVY_RUN_TEMPLATES_V1_FREEZE_1 §6): at least 10 mutations, one per named invariant, are all KILLED.
 * tools/rq-heavy-mutation-check.js applies each mutation to a temp copy of the queue code and runs the Python acceptance tests there; a kill = the tests fail.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'rq-heavy-mutation-check.js');
const have = spawnSync('python3', ['-c', 'import sys; assert sys.version_info >= (3, 10)']).status === 0;

test('HR-27 (frozen): every named heavy mutation is killed by the suite', { skip: have ? false : 'python3 >= 3.10 not available on this runner' }, () => {
  assert.ok(fs.existsSync(TOOL), 'tools/rq-heavy-mutation-check.js is missing');
  const r = spawnSync(process.execPath, [TOOL, '--json'], { encoding: 'utf8', cwd: ROOT, timeout: 540000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`.split('\n').slice(-30).join('\n'));
  const out = JSON.parse(r.stdout);
  assert.equal(out.schema, 'RQ_HEAVY_MUTATION_RESULT_V1');
  assert.equal(out.baseline, 'PASS');
  const src = fs.readFileSync(path.join(ROOT, 'services/research-queue/rq/heavy.py'), 'utf8');
  const names = new Set([...src.match(/MUTATION_INVARIANTS = \{([^}]*)\}/)[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]));
  assert.ok(names.size >= 10);
  assert.deepEqual(new Set(out.mutants.map((m) => m.id)), names, 'one mutation per invariant name in heavy.MUTATION_INVARIANTS');
  for (const m of out.mutants) assert.equal(m.killed, true, `${m.id} survived (${m.detail || ''})`);
  assert.equal(out.killed, out.mutants.length);
});
