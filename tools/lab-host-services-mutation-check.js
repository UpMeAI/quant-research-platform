#!/usr/bin/env node
'use strict';

/**
 * g7-a behaviour mutants of the W24 host services module and the driver's exit-65 mapping; each must be KILLED (tests/lab_host_services.test.js fails).
 *   node tools/lab-host-services-mutation-check.js [--json] [--only BUNDLE_SHA,CTX_SHA]
 * Each run (the unmutated baseline first, which must pass, then every mutant) uses its own fresh temp tree: real copies of the two mutated files and of the
 * test file, every other repo path a symlink to the checkout, so the repository is never edited. Temp trees are left in the OS temp dir (nothing is deleted).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SVC = 'services/research-lab-e2e/host-services.js';
const DRV = 'apps/research-cli/research_lab_run.js';
const TESTS = ['tests/lab_host_services.test.js'];
const REAL = [SVC, DRV, ...TESTS];

const m = (id, guard, file, find, replace) => ({ id, guard, file, find, replace });
const MUTANTS = [
  m('BUNDLE_SHA', 'the bundle file sha is checked', SVC, "const bundleBytes = readPinned(config.bundle, 'bundle');", 'const bundleBytes = fs.readFileSync(config.bundle.path);'),
  m('CTX_SHA', 'each ctx spec file sha is checked', SVC, 'const spec = parseJson(readPinned(ref, what), what);', 'const spec = parseJson(fs.readFileSync(ref.path), what);'),
  m('FINALIZE_IS_PREPARE', 'ctx(FINALIZE) is the finalize spec, not the prepare one', SVC, 'FINALIZE: finalize }', 'FINALIZE: prepare }'),
  m('BUNDLE_REREAD', 'bundle() is read once at create, not re-read per call', SVC, 'return { bundle: () => bundle, k2: { ctx } };',
    "return { bundle: () => deepFreeze(checkBundle(parseJson(fs.readFileSync(config.bundle.path), 'bundle'), job)), k2: { ctx } };"),
  m('CLOCK_NOW', 'ctx now is the spec now, never the clock', SVC, '  return ctx;\n}\n\n/** @param', '  ctx.now = new Date(Date.now()).toISOString();\n  return ctx;\n}\n\n/** @param'),
  m('OWN_EXPERIMENT', 'the module returns nothing the driver owns (experiment)', SVC, 'return { bundle: () => bundle, k2: { ctx } };',
    "return { bundle: () => bundle, k2: { ctx }, experiment: { execute: () => ({ roundId: 'MODULE' }) } };"),
  m('DRIVER_EXIT_1', 'the driver maps LAB_SERVICES_* to exit 65, not 1', DRV, "    if (e && /^LAB_SERVICES_/.test(e.code || '')) return writeResult(attemptDir, 65, 0, job, e.code);", '    // mapping removed'),
];

/** A temp tree: REAL files copied, every directory on their path real, every other entry a symlink into the checkout. */
function stage(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lab-host-mut-${tag}-`));
  const realDirs = new Set();
  for (const rel of REAL) { let d = path.dirname(rel); while (d && d !== '.') { realDirs.add(d); d = path.dirname(d); } }
  const fill = (rel) => {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
    for (const name of fs.readdirSync(path.join(ROOT, rel))) {
      const r = rel ? `${rel}/${name}` : name;
      if (name === '.git') continue;
      if (realDirs.has(r)) fill(r);
      else if (REAL.includes(r)) fs.copyFileSync(path.join(ROOT, r), path.join(dir, r));
      else fs.symlinkSync(path.join(ROOT, r), path.join(dir, r));
    }
  };
  fill('');
  return dir;
}

/**
 * The child env without the test runner's NODE_TEST_* variables. When this tool itself runs under `node --test` (tests/lab_host_services_mutation.test.js),
 * the parent runner sets NODE_TEST_CONTEXT=child-v8; a nested `node --test` that inherits it does not run the file as a real test run and exits 0, so every
 * mutant would "survive" and the baseline would "pass" without running a test.
 */
const CHILD_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^NODE_TEST_/.test(k)));

/** A run counts only when the TAP summary shows tests ran: `# pass N` with N > 0 is required of a passing run. */
function runTests(dir) {
  let ran = 0;
  for (const t of TESTS) {
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--preserve-symlinks', t], { cwd: dir, encoding: 'utf8', timeout: 300000, env: CHILD_ENV });
    if (r.status !== 0) return { pass: false, ran, by: t, tail: `${r.stdout}\n${r.stderr}`.split('\n').filter((l) => /^not ok|Error|expected|actual/.test(l.trim())).slice(0, 3).join(' | ') };
    const pm = /^# pass (\d+)$/m.exec(r.stdout || '');
    const n = pm ? Number(pm[1]) : 0;
    if (n === 0) return { pass: false, ran, by: t, tail: `NO_TESTS_RAN ${t}` };
    ran += n;
  }
  return { pass: true, ran };
}

function mutate(dir, mu) {
  const f = path.join(dir, mu.file);
  const src = fs.readFileSync(f, 'utf8');
  const n = src.split(mu.find).length - 1;
  if (n !== 1) return `FIND_COUNT_${n}`;
  fs.writeFileSync(f, src.replace(mu.find, () => mu.replace));
  return null;
}

function main(argv) {
  const json = argv.includes('--json');
  const oi = argv.indexOf('--only');
  const only = oi >= 0 ? new Set(String(argv[oi + 1] || '').split(',')) : null;
  const base = runTests(stage('base'));
  const out = { schema: 'LAB_HOST_SERVICES_MUTATION_RESULT_V1', baseline: base.pass ? 'PASS' : 'FAIL', baseline_tests: base.ran, mutants: [], killed: 0 };
  if (!base.pass) {
    out.baseline_detail = base.tail;
  } else {
    for (const mu of MUTANTS.filter((x) => !only || only.has(x.id))) {
      const dir = stage(mu.id);
      const bad = mutate(dir, mu);
      const res = bad ? { pass: true, tail: bad } : runTests(dir);
      const row = { id: mu.id, guard: mu.guard, file: mu.file, killed: !bad && !res.pass, by: res.by || null, detail: bad || (res.pass ? 'SURVIVED' : res.tail) };
      out.mutants.push(row);
      if (row.killed) out.killed += 1;
      if (!json) process.stdout.write(`${row.killed ? 'KILLED  ' : 'SURVIVED'} ${mu.id}  ${mu.guard}${bad ? `  (${bad})` : ''}\n`);
    }
  }
  if (json) process.stdout.write(`${JSON.stringify(out)}\n`);
  else process.stdout.write(`baseline ${out.baseline}; killed ${out.killed}/${out.mutants.length}\n`);
  return out.baseline === 'PASS' && out.mutants.length > 0 && out.killed === out.mutants.length ? 0 : 1;
}

module.exports = { MUTANTS };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
