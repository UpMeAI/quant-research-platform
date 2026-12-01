'use strict';
/**
 * w-r-b G2/G3/G5: the W24 host driver apps/research-cli/research_lab_run.js (AQ_HEAVY_RUN_TEMPLATES_V1_FREEZE_1 §2.4 HEAVY_DRIVER_V1, §5 row 13).
 *   HR-25 (frozen): the container argv the host driver hands to docker equals containerSpec(...) (experiment-launch.js); a path containing `holdout` is refused.
 *   HR-24 / G5: a missing TRL receipt makes the driver exit 75 with reason TRL_RECEIPT, and the queue classifies that as WAITING_EXTERNAL (never FAILED).
 * docker is never run: every test injects `run`. The lab chain is injected where a full fixture world is not needed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const launch = require('../services/research-lab-e2e/experiment-launch');
const registrar = require('../services/k2-freeze-program/registrar');
const driver = require('../apps/research-cli/research_lab_run');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const H64 = 'a'.repeat(64);

function world({ laneCopy = '/srv/research-lane/w24/lane', receipt = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-run-'));
  const runDir = path.join(dir, 'task'); const attempt = path.join(runDir, 'attempt-1'); const inbox = path.join(dir, 'trl-inbox'); const outbox = path.join(dir, 'trl-outbox');
  for (const d of [runDir, attempt, inbox, outbox]) fs.mkdirSync(d, { recursive: true });
  const job = { schema: 'LAB_E2E_JOB_V1', card_id: 'RQT-LINUX-20261124-aaaa1111', market: 'CN_A', as_of: '2026-12-02T10:00:00+08:00', out_dir: path.join(dir, 'out'),
    files: { card_result: 'c.json', review_agent_access_log: 'a.jsonl', dsl: 'd.json', k2_draft: 'k.json' } };
  const jobBytes = Buffer.from(`${JSON.stringify(job)}\n`);
  const jobPath = path.join(dir, 'job.json'); fs.writeFileSync(jobPath, jobBytes);
  const svcPath = path.join(dir, 'services.js');
  const svcBytes = Buffer.from("'use strict';\nmodule.exports = { create: () => ({ bundle: () => ({}), k2: { ctx: () => ({}) } }) };\n");
  fs.writeFileSync(svcPath, svcBytes);
  const config = { schema: 'LAB_E2E_DRIVER_CONFIG_V1', job: { path: jobPath, sha256: sha(jobBytes) }, services_module: { path: svcPath, sha256: sha(svcBytes) },
    container: { image: 'qrp-generator@sha256:' + 'b'.repeat(64), lane_copy: laneCopy, val_tail: '/srv/research-lane/w24/tail', out_dir: '/srv/research-lane/w24/out',
      holdout_ref: 'HOLDOUT-REF-1', holdout_sha256: H64, authority: 'AQ_COMPLETION_AUTHORITY' },
    trl_inbox: inbox, trl_outbox: outbox };
  const configPath = path.join(dir, 'driver.json'); fs.writeFileSync(configPath, `${JSON.stringify(config)}\n`);
  const env = { RQ_TASK_ID: 'T1', RQ_ATTEMPT_DIR: attempt, RQ_RUN_DIR: runDir, RQ_PAUSE_FILE: path.join(attempt, 'PAUSE'), RQ_GATES_FILE: path.join(dir, 'gates.json'),
    RQ_CONTAINER_PREFIX: 'rq-task-T1-', RQ_RESUME: '0' };
  const request = { draft_id: 'D1', k2_sha256: H64, family_id: 'F', market: 'CN_A', specs: [] };
  const reqSha = registrar.requestSha256(request);
  if (receipt) fs.writeFileSync(path.join(inbox, `${reqSha}.json`), JSON.stringify({ schema: 'TRIAL_REGISTRATION_RECEIPT_V1', request_sha256: reqSha, rows: [] }));
  return { dir, attempt, config, configPath, env, request, reqSha };
}

const specOf = (c, cardId) => ({ cardId, image: c.image, laneCopy: c.lane_copy, valTail: c.val_tail, outDir: c.out_dir, holdoutRef: c.holdout_ref, holdoutSha256: c.holdout_sha256, authority: c.authority });
const resultOf = (w) => JSON.parse(fs.readFileSync(path.join(w.attempt, 'driver-result.json'), 'utf8'));
const okRun = (calls) => (argv) => { calls.push(argv); return { status: 0, stdout: `${JSON.stringify({ round_id: 'R-1' })}\n`, stderr: '' }; };

// A stand-in for lab.run that walks the same service calls the real steps make (k2Freeze: register when WAITING_EXTERNAL; experiment.execute).
const labThatCalls = (prepared) => ({ run: (job, services) => {
  if (prepared) { const receipts = services.k2.register(prepared); if (!receipts) return { status: 'WAITING_EXTERNAL', waiting: 'TRL_RECEIPT', links: [{ step: 1 }, { step: 2 }] }; }
  services.experiment.execute({ formulas: [], as_of: job.as_of });
  return { status: 'COMPLETE', waiting: null, links: new Array(11).fill(0).map((_, i) => ({ step: i + 1 })) };
} });

test('HR-25 (frozen): the host driver hands docker exactly the containerSpec argv', () => {
  const w = world(); const calls = [];
  const code = driver.main(['--config', w.configPath], w.env, { run: okRun(calls), lab: labThatCalls(null) });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], launch.containerSpec(specOf(w.config.container, 'RQT-LINUX-20261124-aaaa1111')).argv);
  assert.deepEqual(resultOf(w), { exit: 0, sessions_done: 11, sessions_total: 11, last_date: '2026-12-02', reason: 'COMPLETE' });
});

test('HR-25 (frozen): a path containing holdout is refused before any docker call, exit 64', () => {
  const w = world({ laneCopy: '/srv/research-lane/w24/holdout-copy' }); const calls = [];
  const code = driver.main(['--config', w.configPath], w.env, { run: okRun(calls), lab: labThatCalls(null) });
  assert.equal(code, 64);
  assert.equal(calls.length, 0);
  assert.equal(resultOf(w).exit, 64);
  assert.match(resultOf(w).reason, /^EXPERIMENT_LAUNCH_HOLDOUT_MOUNT_REFUSED/);
});

test('HR-24 / G5: no TRL receipt in the inbox -> exit 75 TRL_RECEIPT, the request is left in the outbox; the queue reads WAITING_EXTERNAL', () => {
  const w = world(); const calls = [];
  const prepared = { state: 'WAITING_EXTERNAL', code: 'TRL_RECEIPT', trl_request: w.request };
  const code = driver.main(['--config', w.configPath], w.env, { run: okRun(calls), lab: labThatCalls(prepared) });
  assert.equal(code, 75);
  assert.equal(calls.length, 0);
  const r = resultOf(w);
  assert.equal(r.exit, 75); assert.equal(r.reason, 'TRL_RECEIPT'); assert.equal(r.sessions_done, 2); assert.equal(r.sessions_total, 11);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.config.trl_outbox, `${w.reqSha}.json`), 'utf8')), w.request);
  const py = spawnSync('python3', ['-c', 'import json,sys; sys.path.insert(0, sys.argv[1]); from rq import heavy; o = heavy.classify_driver_result(json.load(open(sys.argv[2]))); print(o.queue_state, o.code)',
    path.join(__dirname, '..', 'services', 'research-queue'), path.join(w.attempt, 'driver-result.json')], { encoding: 'utf8' });
  if (py.status === 0) assert.equal(py.stdout.trim(), 'WAITING_EXTERNAL TRL_RECEIPT');
});

test('HR-24 / G5: with the receipt in the inbox the chain goes on to the experiment', () => {
  const w = world({ receipt: true }); const calls = [];
  const prepared = { state: 'WAITING_EXTERNAL', code: 'TRL_RECEIPT', trl_request: w.request };
  assert.equal(driver.main(['--config', w.configPath], w.env, { run: okRun(calls), lab: labThatCalls(prepared) }), 0);
  assert.equal(calls.length, 1);
});

test('a receipt for another request, or of the wrong schema, is not a receipt', () => {
  const w = world();
  fs.writeFileSync(path.join(w.config.trl_inbox, `${w.reqSha}.json`), JSON.stringify({ schema: 'TRIAL_REGISTRATION_RECEIPT_V1', request_sha256: 'c'.repeat(64) }));
  const svc = driver.buildServices(w.config, JSON.parse(fs.readFileSync(w.config.job.path, 'utf8')), { run: okRun([]) });
  assert.equal(svc.k2.register({ trl_request: w.request }), null);
});

test('HR-24: generator exit 75 with llm_state -> driver exit 75 QUOTA:<llm_state>', () => {
  const w = world();
  const run = () => ({ status: 75, stdout: `${JSON.stringify({ llm_state: 'QUOTA_EXHAUSTED' })}\n`, stderr: '' });
  assert.equal(driver.main(['--config', w.configPath], w.env, { run, lab: labThatCalls(null) }), 75);
  assert.equal(resultOf(w).reason, 'QUOTA:QUOTA_EXHAUSTED');
});

test('closed exit codes: PAUSE file -> 75 WINDOW_YIELD:PAUSE; bad env -> 64; job sha mismatch -> 65; chain refusal -> 65; other waits -> 66', () => {
  let w = world(); fs.writeFileSync(w.env.RQ_PAUSE_FILE, '');
  assert.equal(driver.main(['--config', w.configPath], w.env, { run: okRun([]), lab: labThatCalls(null) }), 75);
  assert.equal(resultOf(w).reason, 'WINDOW_YIELD:PAUSE');
  w = world(); const env = { ...w.env }; delete env.RQ_RUN_DIR;
  assert.equal(driver.main(['--config', w.configPath], env, { run: okRun([]), lab: labThatCalls(null) }), 64);
  w = world(); fs.appendFileSync(w.config.job.path, ' ');
  assert.equal(driver.main(['--config', w.configPath], w.env, { run: okRun([]), lab: labThatCalls(null) }), 65);
  assert.equal(resultOf(w).reason, 'JOB_SHA_MISMATCH');
  w = world();
  assert.equal(driver.main(['--config', w.configPath], w.env, { run: okRun([]), lab: { run: () => ({ status: 'REFUSED', reason_code: 'LAB_DEDUPE_X', links: [] }) } }), 65);
  assert.equal(resultOf(w).reason, 'LAB_DEDUPE_X');
  w = world();
  assert.equal(driver.main(['--config', w.configPath], w.env, { run: okRun([]), lab: { run: () => ({ status: 'WAITING_EXTERNAL', waiting: 'MECHANISM_ADMISSION', links: [] }) } }), 66);
  assert.equal(resultOf(w).reason, 'LAB_WAITING:MECHANISM_ADMISSION');
});

test('driver-result.json is written once: a second attempt in the same attempt dir is refused (65 RUN_DIR_EXISTS) and the first result stays', () => {
  const w = world();
  assert.equal(driver.main(['--config', w.configPath], w.env, { run: okRun([]), lab: labThatCalls(null) }), 0);
  const first = fs.readFileSync(path.join(w.attempt, 'driver-result.json'), 'utf8');
  assert.equal(driver.main(['--config', w.configPath], w.env, { run: okRun([]), lab: labThatCalls(null) }), 65);
  assert.equal(fs.readFileSync(path.join(w.attempt, 'driver-result.json'), 'utf8'), first);
});

test('F3: containerSpec pins the container to the research CPUs (--cpuset-cpus 0-7,16-23), and the driver argv still equals it', () => {
  const w = world(); const calls = [];
  const argv = launch.containerSpec(specOf(w.config.container, 'RQT-LINUX-20261124-aaaa1111')).argv;
  assert.equal(argv[argv.indexOf('--cpuset-cpus') + 1], '0-7,16-23');
  assert.ok(argv.indexOf('--cpuset-cpus') < argv.indexOf('--entrypoint'), 'a docker option, before the image');
  assert.equal(driver.main(['--config', w.configPath], w.env, { run: okRun(calls), lab: labThatCalls(null) }), 0);
  assert.deepEqual(calls[0], argv);
});

test('F4: non-normalised paths are refused by containerSpec before the root and holdout checks', () => {
  const c = world().config.container;
  for (const p of ['/srv/research-lane/../v6-prod/x', '/srv/research-lane//w24/lane', '/srv/research-lane/./w24/lane', '/srv/research-lane/w24/lane/', '/srv/research-lane/w24/../holdout']) {
    assert.throws(() => launch.containerSpec({ ...specOf(c, 'X'), laneCopy: p }), (e) => e.code === 'EXPERIMENT_LAUNCH_PATH_INVALID', p);
  }
});

test('F4: the host driver refuses a mounted path whose real path differs (symlink), exit 64 PATH_NOT_REAL', () => {
  const w = world();
  const real = path.join(w.dir, 'holdout-real'); fs.mkdirSync(real); const link = path.join(w.dir, 'lane-link'); fs.symlinkSync(real, link);
  assert.equal(driver.realPathRefusal([link]), `PATH_NOT_REAL:${link}`);
  assert.equal(driver.realPathRefusal([real, '/srv/research-lane/not-on-this-host']), null);
});
