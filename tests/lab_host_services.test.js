'use strict';
/**
 * g7-a (row wrb-g7a-lane-services-module): the W24 host services module services/research-lab-e2e/host-services.js and the driver's exit-65 mapping.
 * Every refusal code (LAB_SERVICES_MISSING | _SHA_MISMATCH | _SCHEMA | _CTX_PHASE | _CTX_CLOCK), the once-read deep-frozen bundle, the two ctx phases from their
 * own spec files, no clock, and the module returning nothing the driver owns. tools/lab-host-services-mutation-check.js runs this file against its mutants.
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MOD = path.join(__dirname, '..', 'services', 'research-lab-e2e', 'host-services.js');
const driver = require('../apps/research-cli/research_lab_run');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const NOW_P = '2026-11-24T10:00:00+08:00';
const NOW_F = '2026-11-24T10:05:00+08:00';
const JOB = { schema: 'LAB_E2E_JOB_V1', card_id: 'RQT-LINUX-20261124-aaaa1111', market: 'CN_A', as_of: '2026-11-24T18:00:00+08:00', out_dir: '/nonexistent/out',
  files: { card_result: 'c.json', review_agent_access_log: 'a.jsonl', dsl: 'd.json', k2_draft: 'k.json' } };
const BUNDLE = { schema: 'RQ_AGENT_BUNDLE_V1', market: 'CN_A', week_id: '2026-W47', pack: { schema: 'REVIEW_AI_FACT_PACK_V1', market: 'CN_A', facts: [{ id: 'f1', at: '2026-11-20T18:00:00+08:00' }] }, registry: { market: 'CN_A' } };

const load = () => { delete require.cache[require.resolve(MOD)]; return require(MOD); };
const put = (dir, name, obj) => { const p = path.join(dir, name); const b = Buffer.from(typeof obj === 'string' ? obj : `${JSON.stringify(obj)}\n`); fs.writeFileSync(p, b); return { path: p, sha256: sha(b) }; };

function files({ bundle = BUNDLE, prepare = {}, finalize = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-host-svc-'));
  fs.mkdirSync(path.join(dir, 'ctx'));
  fs.writeFileSync(path.join(dir, 'ctx', 'ledger.json'), `${JSON.stringify([{ trial_id: 'TRL-1' }])}\n`);
  const spec = (now, over) => ({ now, host: 'LINUX', outDir: 'k2-out', ledgerFile: 'ledger.json', inventory: ['ALL_A_CROSS_SECTION'], priorFreezes: [], queueLogText: '', ...over });
  return { dir, config: { bundle: put(dir, 'bundle.json', bundle), k2_ctx: { prepare: put(path.join(dir, 'ctx'), 'prepare.json', spec(NOW_P, prepare)), finalize: put(path.join(dir, 'ctx'), 'finalize.json', spec(NOW_F, finalize)) } } };
}
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return 'NO_THROW'; };

test('LS-1: create returns exactly { bundle, k2: { ctx } }: nothing the driver owns (experiment, k2.register), no optional providers', () => {
  const svc = load().create({ job: JOB, config: files().config });
  assert.deepEqual(Object.keys(svc).sort(), ['bundle', 'k2']);
  assert.deepEqual(Object.keys(svc.k2), ['ctx']);
  assert.equal(svc.experiment, undefined);
});

test('LS-2: bundle() is the file content, read once, deep-frozen, the same object on every call (a changed file is not re-read)', () => {
  const f = files();
  const svc = load().create({ job: JOB, config: f.config });
  const a = svc.bundle();
  assert.deepEqual(a, BUNDLE);
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.pack) && Object.isFrozen(a.pack.facts[0]));
  fs.writeFileSync(f.config.bundle.path, `${JSON.stringify({ ...BUNDLE, week_id: '2026-W48' })}\n`);
  const b = svc.bundle();
  assert.equal(b, a);
  assert.equal(b.week_id, '2026-W47');
});

test('LS-3: ctx(PREPARE) and ctx(FINALIZE) come from their own spec files through ctx_files.fromSpec (paths relative to the spec file); now is the spec now, not the clock', () => {
  const f = files();
  const { k2 } = load().create({ job: JOB, config: f.config });
  const p = k2.ctx('PREPARE'); const z = k2.ctx('FINALIZE');
  assert.equal(p.now, NOW_P);
  assert.equal(z.now, NOW_F);
  assert.notEqual(p, z);
  assert.equal(p.outDir, path.join(f.dir, 'ctx', 'k2-out'));
  assert.deepEqual(p.ledgerRows, [{ trial_id: 'TRL-1' }]);
  assert.ok(p.inventory instanceof Set && p.inventory.has('ALL_A_CROSS_SECTION'));
  assert.equal(k2.ctx('PREPARE'), p, 'built once');
  assert.equal(k2.ctx('FINALIZE'), z, 'built once');
});

test('LS-4: refusal codes from create: _MISSING, _SHA_MISMATCH, _SCHEMA, _CTX_CLOCK', () => {
  const M = load();
  let f = files(); assert.equal(codeOf(() => M.create({ job: JOB, config: { k2_ctx: f.config.k2_ctx } })), 'LAB_SERVICES_MISSING');
  f = files(); assert.equal(codeOf(() => M.create({ job: JOB, config: { bundle: f.config.bundle } })), 'LAB_SERVICES_MISSING');
  f = files(); assert.equal(codeOf(() => M.create({ job: JOB, config: { ...f.config, bundle: { path: path.join(f.dir, 'nope.json'), sha256: 'a'.repeat(64) } } })), 'LAB_SERVICES_MISSING');
  f = files(); fs.appendFileSync(f.config.bundle.path, ' '); assert.equal(codeOf(() => M.create({ job: JOB, config: f.config })), 'LAB_SERVICES_SHA_MISMATCH');
  f = files(); fs.appendFileSync(f.config.k2_ctx.prepare.path, ' '); assert.equal(codeOf(() => M.create({ job: JOB, config: f.config })), 'LAB_SERVICES_SHA_MISMATCH');
  f = files(); fs.appendFileSync(f.config.k2_ctx.finalize.path, ' '); assert.equal(codeOf(() => M.create({ job: JOB, config: f.config })), 'LAB_SERVICES_SHA_MISMATCH');
  f = files({ bundle: { ...BUNDLE, schema: 'X' } }); assert.equal(codeOf(() => M.create({ job: JOB, config: f.config })), 'LAB_SERVICES_SCHEMA');
  f = files({ bundle: { ...BUNDLE, market: 'US_EQUITY' } }); assert.equal(codeOf(() => M.create({ job: JOB, config: f.config })), 'LAB_SERVICES_SCHEMA');
  f = files({ prepare: { now: '2026-11-24T02:00:00Z' } }); assert.equal(codeOf(() => M.create({ job: JOB, config: f.config })), 'LAB_SERVICES_SCHEMA');
  f = files(); assert.equal(codeOf(() => M.create({ job: JOB, config: { ...f.config, bundle: { path: f.config.bundle.path, sha256: 'xyz' } } })), 'LAB_SERVICES_SCHEMA');
  f = files({ finalize: { now: '2026-11-24T09:59:59+08:00' } }); assert.equal(codeOf(() => M.create({ job: JOB, config: f.config })), 'LAB_SERVICES_CTX_CLOCK');
  f = files({ finalize: { now: NOW_P } }); assert.equal(codeOf(() => M.create({ job: JOB, config: f.config })), 'NO_THROW', 'finalize.now == prepare.now is allowed');
});

test('LS-5: ctx of any other phase is refused LAB_SERVICES_CTX_PHASE', () => {
  const { k2 } = load().create({ job: JOB, config: files().config });
  for (const ph of ['VERIFY', 'prepare', undefined, '']) assert.equal(codeOf(() => k2.ctx(ph)), 'LAB_SERVICES_CTX_PHASE', String(ph));
});

function driverWorld(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-host-drv-'));
  const runDir = path.join(dir, 'task'); const attempt = path.join(runDir, 'attempt-1'); fs.mkdirSync(attempt, { recursive: true });
  const jobBytes = Buffer.from(`${JSON.stringify(JOB)}\n`); const jobPath = path.join(dir, 'job.json'); fs.writeFileSync(jobPath, jobBytes);
  const modBytes = fs.readFileSync(MOD);
  const full = { schema: 'LAB_E2E_DRIVER_CONFIG_V1', job: { path: jobPath, sha256: sha(jobBytes) }, services_module: { path: MOD, sha256: sha(modBytes) },
    container: { image: `qrp-generator@sha256:${'b'.repeat(64)}`, lane_copy: '/srv/research-lane/w24/lane', val_tail: '/srv/research-lane/w24/tail', out_dir: '/srv/research-lane/w24/out',
      holdout_ref: 'HOLDOUT-REF-1', holdout_sha256: 'a'.repeat(64), authority: 'AQ_COMPLETION_AUTHORITY' },
    trl_inbox: path.join(dir, 'in'), trl_outbox: path.join(dir, 'out'), ...config };
  const configPath = path.join(dir, 'driver.json'); fs.writeFileSync(configPath, `${JSON.stringify(full)}\n`);
  const env = { RQ_TASK_ID: 'T1', RQ_ATTEMPT_DIR: attempt, RQ_RUN_DIR: runDir, RQ_PAUSE_FILE: path.join(attempt, 'PAUSE'), RQ_GATES_FILE: path.join(dir, 'gates.json'), RQ_CONTAINER_PREFIX: 'rq-task-T1-', RQ_RESUME: '0' };
  return { attempt, configPath, env };
}
const resultOf = (w) => JSON.parse(fs.readFileSync(path.join(w.attempt, 'driver-result.json'), 'utf8'));
const noDocker = () => { throw new Error('docker must not run'); };

test('LS-6: the driver maps a services-module refusal from create() to exit 65 with the code as reason (not exit 1 FAILED)', () => {
  const cases = [
    ['LAB_SERVICES_SHA_MISMATCH', (f) => { fs.appendFileSync(f.config.bundle.path, ' '); return f.config; }],
    ['LAB_SERVICES_MISSING', (f) => ({ k2_ctx: f.config.k2_ctx })],
    ['LAB_SERVICES_SCHEMA', (f) => ({ ...f.config, bundle: put(f.dir, 'b2.json', { ...BUNDLE, registry: null }) })],
    ['LAB_SERVICES_CTX_CLOCK', () => files({ finalize: { now: '2026-11-23T10:00:00+08:00' } }).config],
  ];
  for (const [code, mk] of cases) {
    const w = driverWorld(mk(files()));
    assert.equal(driver.main(['--config', w.configPath], w.env, { run: noDocker }), 65, code);
    assert.deepEqual(resultOf(w), { exit: 65, sessions_done: 0, sessions_total: 11, last_date: '2026-11-24', reason: code });
  }
});
