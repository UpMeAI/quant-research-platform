'use strict';
/**
 * g7-a acceptance core: the REAL host driver with the REAL services module (bundle + K2 ctx from files) gives the same result as the run that injects the
 * fixture services directly: exit, reason, driver-result.json, chain links, TRL request, docker calls. In both TZ=Asia/Shanghai and TZ=UTC (one child process each),
 * and the two TZ runs agree with each other. See tests/_lab_host_services_equiv.js.
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HELPER = path.join(__dirname, '_lab_host_services_equiv.js');

function runIn(tz) {
  const r = spawnSync(process.execPath, [HELPER], { encoding: 'utf8', env: { ...process.env, TZ: tz }, timeout: 600000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `${tz}: ${String(r.stderr).split('\n').slice(-25).join('\n')}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

// the parts that must be equal: the driver's result and the chain (no absolute paths in either)
const view = (x) => ({ exit: x.exit, result: x.result, chain: x.chain, docker_calls: x.docker_calls, outbox: x.outbox });

test('LS-EQ: real driver + real host-services module == fixture services injected directly (pass 1 TRL wait, pass 2 through FINALIZE), TZ Asia/Shanghai and UTC', () => {
  const byTz = {};
  for (const tz of ['Asia/Shanghai', 'UTC']) {
    const r = runIn(tz);
    assert.equal(r.tz, tz);
    assert.equal(r.requests.length, 1, 'A and B left the same single TRL request');
    assert.equal(r.A.length, 2); assert.equal(r.B.length, 2);
    for (let i = 0; i < 2; i += 1) assert.deepEqual(view(r.A[i]), view(r.B[i]), `${tz} pass ${i + 1}`);
    // pass 1 waits for the TRL receipt; pass 2 has the receipt and gets past the K2 freeze (FINALIZE ctx used) to the experiment
    assert.equal(r.A[0].exit, 75); assert.equal(r.A[0].result.reason, 'TRL_RECEIPT');
    assert.ok(r.A[1].chain.links.some((l) => l.name === 'K2_FREEZE'), `pass 2 froze the K2: ${JSON.stringify(r.A[1].result)}`);
    assert.equal(r.A[1].docker_calls, 1, 'pass 2 reached the experiment step');
    byTz[tz] = r.A.map(view);
  }
  assert.deepEqual(byTz.UTC, byTz['Asia/Shanghai']);
});

test('LS-EQ-2: a LAB_SERVICES_* error thrown by a provider (not create) inside the real chain -> driver exit 65 with that code', async () => {
  const L = require('./_lab_fixture');
  const crypto = require('crypto');
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const driver = require('../apps/research-cli/research_lab_run');
  const W = await L.buildWorld();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-host-prov-'));
  const attempt = path.join(dir, 'attempt-1'); fs.mkdirSync(attempt);
  const mod = path.join(dir, 'svc.js');
  fs.writeFileSync(mod, "'use strict';\nmodule.exports = { create: () => ({ bundle: () => { throw Object.assign(new Error('LAB_SERVICES_SCHEMA:bundle'), { code: 'LAB_SERVICES_SCHEMA' }); }, k2: { ctx: () => ({}) } }) };\n");
  const jobPath = path.join(dir, 'job.json'); fs.writeFileSync(jobPath, `${JSON.stringify({ ...W.job, out_dir: path.join(dir, 'out') })}\n`);
  const cfg = { schema: 'LAB_E2E_DRIVER_CONFIG_V1', job: { path: jobPath, sha256: sha(fs.readFileSync(jobPath)) }, services_module: { path: mod, sha256: sha(fs.readFileSync(mod)) },
    container: { image: `qrp-generator@sha256:${'b'.repeat(64)}`, lane_copy: '/srv/research-lane/w24/lane', val_tail: '/srv/research-lane/w24/tail', out_dir: '/srv/research-lane/w24/out',
      holdout_ref: 'H', holdout_sha256: 'a'.repeat(64), authority: 'AQ_COMPLETION_AUTHORITY' }, trl_inbox: path.join(dir, 'in'), trl_outbox: path.join(dir, 'ob') };
  const cfgPath = path.join(dir, 'driver.json'); fs.writeFileSync(cfgPath, `${JSON.stringify(cfg)}\n`);
  const env = { RQ_TASK_ID: 'T1', RQ_ATTEMPT_DIR: attempt, RQ_RUN_DIR: dir, RQ_PAUSE_FILE: path.join(attempt, 'PAUSE'), RQ_GATES_FILE: path.join(dir, 'g.json'), RQ_CONTAINER_PREFIX: 'rq-task-T1-', RQ_RESUME: '0' };
  assert.equal(driver.main(['--config', cfgPath], env, { run: () => { throw new Error('no docker'); } }), 65);
  assert.equal(JSON.parse(fs.readFileSync(path.join(attempt, 'driver-result.json'), 'utf8')).reason, 'LAB_SERVICES_SCHEMA');
});
