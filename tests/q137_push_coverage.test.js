'use strict';
// push-coverage-producer (plan-coord ruling on design note 3795658d): runs the python suite of
// deploy/research-queue/linux/relay-alert-push-coverage.py inside the node suite, like tests/alert_ledger.test.js does.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const python = spawnSync('python3', ['-c', 'import sys; print(sys.version_info >= (3, 8))']).stdout?.toString().trim() === 'True';
const SUITE = path.join(__dirname, '..', 'deploy', 'research-queue', 'linux', 'relay-alert-push-coverage-test.py');

test('push-coverage python suite passes', { skip: !python && 'python3 (>= 3.8) not on PATH' }, () => {
  const r = spawnSync('python3', ['-I', '-B', SUITE], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /\nOK\b/);
});
