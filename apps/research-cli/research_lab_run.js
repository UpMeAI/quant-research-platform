#!/usr/bin/env node
'use strict';
/**
 * W24 host driver (HEAVY_DRIVER_V1, AQ_HEAVY_RUN_TEMPLATES_V1_FREEZE_1 §2.4 and §5 row 13) for T-HEAVY-LAB-E2E-V1-LINUX.
 *   research_lab_run.js --config <LAB_E2E_DRIVER_CONFIG_V1.json>
 * The supervisor (rq heavy-run) starts the pinned driver with no arguments, so the pinned driver file on the lane is a wrapper that names the config.
 *
 * It drives one card through services/research-lab-e2e run(job, services) with the host services:
 *   experiment     experiment-launch.js dockerExecutor; `run` = synchronous `docker <argv>` (argv = containerSpec output, nothing added)
 *   k2.register    reads the TRL receipt <trl_inbox>/<request_sha256>.json (TRIAL_REGISTRATION_RECEIPT_V1, same request_sha256); none -> null -> the
 *                  chain waits TRL_RECEIPT. The request is first left at <trl_outbox>/<request_sha256>.json for the Mac registrar (k2_trl_registrar.js).
 *   everything else (bundle, mechanism, k2.ctx, ...) comes from services_module.create({ job, config }), file pinned by sha256 in the config.
 * Closed exits, each written first to $RQ_ATTEMPT_DIR/driver-result.json ({exit, sessions_done, sessions_total, last_date, reason}, written once, 0444):
 *   0 COMPLETE; 75 WINDOW_YIELD:PAUSE | QUOTA:<llm_state> | TRL_RECEIPT; 64 bad env/config or refused container spec (holdout path);
 *   65 pin mismatch or a chain refusal (reason = LAB_*), RUN_DIR_EXISTS when a result is already there; 66 any other legal chain wait (LAB_WAITING:<code>);
 *   1 an unexpected failure. 3/4 (disk) are not produced: this driver does not size disk, the supervisor's floor guard does.
 *   65 also for a services-module refusal (g7-a): an Error whose code matches /^LAB_SERVICES_/ from create() or from a provider -> reason = that code.
 * No queue DB, no daemon, no deletes. Container name is rf1116-generate-w24-<sha8> (the §2.4 W24 exception), so the rf1116 window pause applies.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const launch = require('../../services/research-lab-e2e/experiment-launch');
const registrar = require('../../services/k2-freeze-program/registrar');

const SESSIONS_TOTAL = 11;
const ENV_KEYS = ['RQ_TASK_ID', 'RQ_ATTEMPT_DIR', 'RQ_RUN_DIR', 'RQ_PAUSE_FILE', 'RQ_GATES_FILE', 'RQ_CONTAINER_PREFIX', 'RQ_RESUME'];
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

class DriverStop extends Error {
  constructor(exit, reason, done = 0) { super(reason); this.exit = exit; this.reason = reason; this.done = done; }
}

function readPinned(ref, what) {
  if (!isObj(ref) || typeof ref.path !== 'string' || !/^[0-9a-f]{64}$/.test(ref.sha256 || '')) throw new DriverStop(64, `CONFIG_INVALID:${what}`);
  let bytes;
  try { bytes = fs.readFileSync(ref.path); } catch { throw new DriverStop(65, `${what.toUpperCase()}_MISSING`); }
  if (sha256(bytes) !== ref.sha256) throw new DriverStop(65, `${what.toUpperCase()}_SHA_MISMATCH`);
  return bytes;
}

function specOf(config, job) {
  const c = config.container || {};
  return { cardId: job.card_id, image: c.image, laneCopy: c.lane_copy, valTail: c.val_tail, outDir: c.out_dir, holdoutRef: c.holdout_ref, holdoutSha256: c.holdout_sha256, authority: c.authority };
}

const dockerRun = (argv) => {
  const r = spawnSync('docker', argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

/** The two host services this driver owns; `run` is injected in tests. */
function buildServices(config, job, { run = dockerRun } = {}) {
  const experiment = launch.dockerExecutor({ run, ...specOf(config, job) });
  const register = (prepared) => {
    const request = prepared && prepared.trl_request;
    if (!isObj(request)) return null;
    const reqSha = registrar.requestSha256(request);
    if (config.trl_outbox) {
      const out = path.join(config.trl_outbox, `${reqSha}.json`);
      try { fs.writeFileSync(out, `${JSON.stringify(request)}\n`, { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    let receipt;
    try { receipt = JSON.parse(fs.readFileSync(path.join(config.trl_inbox, `${reqSha}.json`), 'utf8')); } catch { return null; }
    return isObj(receipt) && receipt.schema === 'TRIAL_REGISTRATION_RECEIPT_V1' && receipt.request_sha256 === reqSha ? receipt : null;
  };
  return { experiment, k2: { register } };
}

/** F4: a mounted path that exists on this host must be its own real path (no symlink into a holdout or out of the lane). */
function realPathRefusal(paths) {
  for (const p of paths) {
    if (typeof p === 'string' && fs.existsSync(p) && fs.realpathSync(p) !== p) return `PATH_NOT_REAL:${p}`;
  }
  return null;
}

function writeResult(attemptDir, exit, done, job, reason) {
  const body = { exit, sessions_done: done, sessions_total: SESSIONS_TOTAL, last_date: job && typeof job.as_of === 'string' ? job.as_of.slice(0, 10) : null, reason };
  const p = path.join(attemptDir, 'driver-result.json');
  fs.writeFileSync(p, `${JSON.stringify(body)}\n`, { flag: 'wx', mode: 0o444 });
  return exit;
}

function main(argv, env = process.env, deps = {}) {
  const attemptDir = env.RQ_ATTEMPT_DIR;
  if (typeof attemptDir !== 'string' || !path.isAbsolute(attemptDir) || !fs.existsSync(attemptDir)) {
    process.stderr.write('ENV_INVALID:RQ_ATTEMPT_DIR\n');
    return 64;
  }
  if (fs.existsSync(path.join(attemptDir, 'driver-result.json'))) {
    process.stderr.write('RUN_DIR_EXISTS:driver-result.json\n');
    return 65;
  }
  let job = null;
  try {
    for (const k of ENV_KEYS) if (typeof env[k] !== 'string' || !env[k]) throw new DriverStop(64, `ENV_INVALID:${k}`);
    if (argv.length !== 2 || argv[0] !== '--config') throw new DriverStop(64, 'ARGS_INVALID');
    if (fs.existsSync(env.RQ_PAUSE_FILE)) throw new DriverStop(75, 'WINDOW_YIELD:PAUSE');
    let config;
    try { config = JSON.parse(fs.readFileSync(argv[1], 'utf8')); } catch { throw new DriverStop(64, 'CONFIG_INVALID:read'); }
    if (!isObj(config) || config.schema !== 'LAB_E2E_DRIVER_CONFIG_V1' || !isObj(config.container) || typeof config.trl_inbox !== 'string') throw new DriverStop(64, 'CONFIG_INVALID:schema');
    job = JSON.parse(readPinned(config.job, 'job').toString('utf8'));
    try { launch.containerSpec(specOf(config, job)); } catch (e) { throw new DriverStop(64, e.message || e.code); } // HR-25: refused before any step
    const notReal = realPathRefusal([config.container.lane_copy, config.container.val_tail, config.container.out_dir]);
    if (notReal) throw new DriverStop(64, notReal);
    let services = {};
    if (!deps.lab) {
      readPinned(config.services_module, 'services_module');
      services = require(path.resolve(config.services_module.path)).create({ job, config }) || {};
    }
    const own = buildServices(config, job, { run: deps.run || dockerRun });
    const merged = { ...services, experiment: own.experiment, k2: { ...(services.k2 || {}), register: own.k2.register } };
    const lab = deps.lab || require('../../services/research-lab-e2e');
    let res;
    try { res = lab.run(job, merged); } catch (e) {
      if (e && e.code === 'EXPERIMENT_LAUNCH_WAITING') throw new DriverStop(75, `QUOTA:${String(e.message).split(':').slice(1).join(':') || 'WAITING'}`);
      if (e && /^EXPERIMENT_LAUNCH_(HOLDOUT|PATH|IMAGE)/.test(e.code || '')) throw new DriverStop(64, e.message);
      throw e;
    }
    const done = Array.isArray(res && res.links) ? res.links.length : 0;
    if (res && res.status === 'COMPLETE') return writeResult(attemptDir, 0, SESSIONS_TOTAL, job, 'COMPLETE');
    if (res && res.status === 'WAITING_EXTERNAL') {
      if (res.waiting === 'TRL_RECEIPT') return writeResult(attemptDir, 75, done, job, 'TRL_RECEIPT');
      return writeResult(attemptDir, 66, done, job, `LAB_WAITING:${res.waiting}`);
    }
    if (res && res.status === 'REFUSED') return writeResult(attemptDir, 65, done, job, res.reason_code || 'LAB_REFUSED');
    return writeResult(attemptDir, 1, done, job, 'LAB_RESULT_INVALID');
  } catch (e) {
    if (e instanceof DriverStop) return writeResult(attemptDir, e.exit, e.done, job, e.reason);
    if (e && /^LAB_SERVICES_/.test(e.code || '')) return writeResult(attemptDir, 65, 0, job, e.code); // g7-a: services module refusal (create or a provider)
    process.stderr.write(`${(e && e.stack) || e}\n`);
    return writeResult(attemptDir, 1, 0, job, `FAILED:${(e && e.code) || 'ERROR'}`);
  }
}

module.exports = { SESSIONS_TOTAL, buildServices, realPathRefusal, main };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
