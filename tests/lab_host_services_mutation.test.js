'use strict';
/**
 * g7-a: the 7 behaviour mutants of the W24 host services module and the driver mapping (tools/lab-host-services-mutation-check.js) are all KILLED by a test
 * failure of tests/lab_host_services.test.js: bundle sha not checked, ctx sha not checked, FINALIZE = PREPARE ctx, bundle re-read per call, clock now,
 * module returns its own experiment, driver maps LAB_SERVICES_* to exit 1.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'lab-host-services-mutation-check.js');
const EXPECTED = ['BUNDLE_SHA', 'CTX_SHA', 'FINALIZE_IS_PREPARE', 'BUNDLE_REREAD', 'CLOCK_NOW', 'OWN_EXPERIMENT', 'DRIVER_EXIT_1'];

test('LS-MUT: every g7-a behaviour mutant is killed by the host-services tests', () => {
  assert.ok(fs.existsSync(TOOL), 'tools/lab-host-services-mutation-check.js is missing');
  const r = spawnSync(process.execPath, [TOOL, '--json'], { encoding: 'utf8', cwd: ROOT, timeout: 540000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`.split('\n').slice(-30).join('\n'));
  const out = JSON.parse(r.stdout);
  assert.equal(out.schema, 'LAB_HOST_SERVICES_MUTATION_RESULT_V1');
  assert.equal(out.baseline, 'PASS');
  assert.ok(Number.isInteger(out.baseline_tests) && out.baseline_tests > 0, `the baseline ran no tests (${out.baseline_tests}); a nested run must not inherit NODE_TEST_CONTEXT`);
  assert.deepEqual(out.mutants.map((m) => m.id), EXPECTED);
  for (const m of out.mutants) assert.equal(m.killed, true, `${m.id} survived (${m.detail || ''})`);
  assert.equal(out.killed, EXPECTED.length);
});
