'use strict';
/**
 * g7-a equivalence world (run as a child process, one per TZ, by tests/lab_host_services_equiv.test.js; prints one JSON line).
 * On the W24 fixture world (tests/_lab_fixture.js) the fixture's bundle and both K2 ctx phases are written to files; the REAL host driver research_lab_run.main
 * then runs twice per side with only `deps.run` (docker) stubbed:
 *   A (module)   no deps.lab: the driver loads the REAL services/research-lab-e2e/host-services.js from config.bundle / config.k2_ctx.
 *   B (fixture)  the same driver and the same real lab chain, with the fixture's bundle() and k2.ctx() injected directly.
 * Pass 1 (empty TRL inbox) stops at TRL_RECEIPT; the outbox requests of A and B are registered once (the Mac registrar step), the receipt goes to the inbox;
 * pass 2 goes through K2 FINALIZE to the experiment step. Each side has its own chain out_dir and K2 freeze out dir. Nothing else differs.
 */
require('./_env');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const L = require('./_lab_fixture');
const mech = require('../services/research-mechanism-register');
const registrar = require('../services/k2-freeze-program/registrar');
const lab = require('../services/research-lab-e2e');
const driver = require('../apps/research-cli/research_lab_run');

const K = L.K;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const MOD = path.join(__dirname, '..', 'services', 'research-lab-e2e', 'host-services.js');

/** A K2 ctx object of the fixture as a ctx_files spec (the inverse of fromSpec for the fields the fixture sets). */
function specOf(ctx, { outDir, evidenceDir, ledgerFile }) {
  const s = { now: ctx.now, host: ctx.host, outDir, bundle: ctx.bundle, receipt: ctx.receipt, admissions: ctx.admissions, registerCommit: ctx.registerCommit, registerFile: mech.FILE,
    powerOutputs: ctx.powerOutputs, riskRules: ctx.riskRules, promotionTermsStar: ctx.promotionTermsStar, marks: ctx.marks, inventory: [...ctx.inventory], evidenceDir,
    pinnedCodeShas: ctx.pinnedCodeShas, priorFreezes: ctx.priorFreezes, queueLogText: ctx.queueLogText };
  if (ledgerFile) s.ledgerFile = ledgerFile; else s.ledgerRows = ctx.ledgerRows;
  return s;
}

async function runEquivalence() {
  const W = await L.buildWorld();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-host-equiv-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const put = (file, text) => { fs.writeFileSync(file, text); return { path: file, sha256: sha(fs.readFileSync(file)) }; };
  const inbox = mk('trl-inbox'); const outbox = mk('trl-outbox');
  const fxCtx = (phase) => W.services.k2.ctx(phase);

  // the files the lane would get: the bundle and the evidence the K2 V-1 check reads (fixture closure -> evidence dir)
  const bundleRef = put(path.join(mk('in'), 'rq_agent_bundle.json'), `${L.canonicalJson(W.services.bundle())}\n`);
  const evSha = W.draft.causality.evidence_sha256; const ev = fxCtx('PREPARE').evidenceBytes(evSha);
  fs.writeFileSync(path.join(mk('ctx', 'evidence'), `${evSha}.json`), ev);

  const side = {
    A: { out: mk('A', 'chain'), k2out: mk('A', 'k2') },
    B: { out: mk('B', 'chain'), k2out: mk('B', 'k2') },
  };
  const config = (s, extra) => {
    const job = { ...W.job, out_dir: side[s].out };
    const jobRef = put(path.join(root, s, `job.json`), `${JSON.stringify(job)}\n`);
    return { schema: 'LAB_E2E_DRIVER_CONFIG_V1', job: jobRef, services_module: { path: MOD, sha256: sha(fs.readFileSync(MOD)) },
      container: { image: `qrp-generator@sha256:${'b'.repeat(64)}`, lane_copy: '/srv/research-lane/w24/lane', val_tail: '/srv/research-lane/w24/tail', out_dir: '/srv/research-lane/w24/out',
        holdout_ref: 'HOLDOUT-REF-1', holdout_sha256: 'a'.repeat(64), authority: 'AQ_COMPLETION_AUTHORITY' },
      trl_inbox: inbox, trl_outbox: outbox, ...extra };
  };
  const ctxRefs = (pass) => {
    const dir = mk('ctx', `pass${pass}`);
    fs.writeFileSync(path.join(dir, 'ledger.json'), `${JSON.stringify(fxCtx('FINALIZE').ledgerRows)}\n`);
    const common = { outDir: side.A.k2out, evidenceDir: '../evidence' };
    return {
      prepare: put(path.join(dir, 'prepare.json'), `${JSON.stringify(specOf(fxCtx('PREPARE'), common))}\n`),
      finalize: put(path.join(dir, 'finalize.json'), `${JSON.stringify(specOf(fxCtx('FINALIZE'), { ...common, ledgerFile: 'ledger.json' }))}\n`),
    };
  };
  const docker = (calls) => (argv) => { calls.push(argv); return { status: 0, stdout: `${JSON.stringify({ round_id: 'R-EQUIV-1' })}\n`, stderr: '' }; };
  const fixtureLab = { run: (job, merged) => lab.run(job, { ...merged, bundle: W.services.bundle, k2: { ...merged.k2, ctx: (ph) => ({ ...fxCtx(ph), outDir: side.B.k2out }) } }) };

  const once = (s, pass) => {
    const attempt = mk(s, `attempt-${pass}`);
    const cfg = config(s, s === 'A' ? { bundle: bundleRef, k2_ctx: ctxRefs(pass) } : {});
    const cfgPath = path.join(root, s, `driver-${pass}.json`); fs.writeFileSync(cfgPath, `${JSON.stringify(cfg)}\n`);
    const env = { RQ_TASK_ID: 'T1', RQ_ATTEMPT_DIR: attempt, RQ_RUN_DIR: path.join(root, s), RQ_PAUSE_FILE: path.join(attempt, 'PAUSE'), RQ_GATES_FILE: path.join(root, 'gates.json'),
      RQ_CONTAINER_PREFIX: 'rq-task-T1-', RQ_RESUME: pass > 1 ? '1' : '0' };
    const calls = [];
    const exit = driver.main(['--config', cfgPath], env, s === 'A' ? { run: docker(calls) } : { run: docker(calls), lab: fixtureLab });
    const chainFile = path.join(side[s].out, 'chain.json');
    return { exit, result: JSON.parse(fs.readFileSync(path.join(attempt, 'driver-result.json'), 'utf8')), chain: fs.existsSync(chainFile) ? JSON.parse(fs.readFileSync(chainFile, 'utf8')) : null,
      docker_calls: calls.length, outbox: fs.readdirSync(outbox).sort() };
  };

  const out = { A: [], B: [] };
  out.B.push(once('B', 1)); out.A.push(once('A', 1));
  const requests = fs.readdirSync(outbox).sort();
  for (const f of requests) {
    const request = JSON.parse(fs.readFileSync(path.join(outbox, f), 'utf8'));
    const receipt = registrar.register(request, { registeredBy: K.AUTH, registeredAt: K.REGISTERED_AT });
    fs.writeFileSync(path.join(inbox, `${receipt.request_sha256}.json`), `${JSON.stringify(receipt)}\n`);
  }
  out.B.push(once('B', 2)); out.A.push(once('A', 2));
  return { tz: process.env.TZ || null, requests, ...out };
}

module.exports = { runEquivalence, specOf };
if (require.main === module) {
  runEquivalence().then((r) => process.stdout.write(`${JSON.stringify(r)}\n`), (e) => { process.stderr.write(`${(e && e.stack) || e}\n`); process.exitCode = 1; });
}
