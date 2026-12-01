'use strict';
// CI-side guard for q137-relay-sums: deploy/research-queue/linux/relay-SHA256SUMS
// must match every file it lists (the 12-08 release precondition
// `sha256sum -c relay-SHA256SUMS` must print all OK). Mirrors
// deploy/research-queue/linux/relay-sums-test.py, which is not in the node suite.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'deploy', 'research-queue', 'linux');
const LINE = /^([0-9a-f]{64}) {2}([A-Za-z0-9._@-]+)$/;

test('relay-SHA256SUMS matches every listed file', () => {
  const lines = fs.readFileSync(path.join(DIR, 'relay-SHA256SUMS'), 'utf8').split('\n').filter((l) => l !== '');
  assert.ok(lines.length > 0);
  const seen = new Set();
  const problems = [];
  lines.forEach((line, i) => {
    const m = LINE.exec(line);
    if (!m) { problems.push(`line ${i + 1}: malformed ${JSON.stringify(line)}`); return; }
    const [, digest, name] = m;
    if (seen.has(name)) problems.push(`line ${i + 1}: duplicate ${name}`);
    seen.add(name);
    const file = path.join(DIR, name);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { problems.push(`${name}: missing`); return; }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (actual !== digest) problems.push(`${name}: listed ${digest.slice(0, 8)}, file ${actual.slice(0, 8)}`);
  });
  assert.deepEqual(problems, []);
});
