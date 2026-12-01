'use strict';
/**
 * wrb-g7b: the pinned W24 driver wrapper (LAB_DRIVER_WRAPPER_V1) and its generator tools/make-lab-driver-wrapper.js.
 * Behaviour (brief g7-b, frozen acceptance): the generated wrapper is run as the supervisor runs it (no arguments, env only) against a stub driver
 * that records its argv and env; it never touches a real driver, docker or the clock.
 * Mutants (all must die by behaviour): sha check skipped; driver sha check skipped (review P2-1); sha check after exec; wrapper forwards its own args; wrapper drops an RQ_* variable;
 * generator overwrites --out; wrapper writes driver-result.json on success.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const GEN = path.join(ROOT, 'tools', 'make-lab-driver-wrapper.js');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const RQ_KEYS = ['RQ_TASK_ID', 'RQ_ATTEMPT_DIR', 'RQ_RUN_DIR', 'RQ_PAUSE_FILE', 'RQ_GATES_FILE', 'RQ_CONTAINER_PREFIX', 'RQ_RESUME'];
const SHELL_MANAGED = new Set(['_', 'SHLVL', 'PWD', 'OLDPWD']);
const body = (reason) => `${JSON.stringify({ exit: 65, sessions_done: 0, sessions_total: 11, last_date: null, reason })}\n`;

function gen(genPath, args) {
  return spawnSync(process.execPath, [genPath, ...args], { encoding: 'utf8' });
}

/** A fresh world: config, fake QRP checkout whose driver is a stub recorder, attempt dir, supervisor env. */
function world(genPath = GEN) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lab-wrap-')));
  const qrp = path.join(dir, 'qrp'); const drvDir = path.join(qrp, 'apps', 'research-cli');
  fs.mkdirSync(drvDir, { recursive: true });
  const record = path.join(dir, 'stub-record.json');
  const driver = path.join(drvDir, 'research_lab_run.js');
  fs.writeFileSync(driver, `'use strict';\nrequire('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(1), env: process.env }));\n`);
  const config = path.join(dir, 'LAB_E2E_DRIVER_CONFIG_V1.json');
  fs.writeFileSync(config, '{"schema":"LAB_E2E_DRIVER_CONFIG_V1","x":1}\n');
  const runDir = path.join(dir, 'task'); const attempt = path.join(runDir, 'attempt-1');
  fs.mkdirSync(attempt, { recursive: true });
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', PWD: attempt, LANG: 'C.UTF-8', EXTRA_KEEP: 'a b "c"',
    RQ_TASK_ID: 'RQT-LINUX-20261202-g7b00001', RQ_ATTEMPT_DIR: attempt, RQ_RUN_DIR: runDir, RQ_PAUSE_FILE: path.join(dir, 'pause'),
    RQ_GATES_FILE: path.join(dir, 'gates.json'), RQ_CONTAINER_PREFIX: 'rf1116-generate-w24-', RQ_RESUME: '0',
  };
  const out = path.join(dir, 'bin', 'lab-driver.sh'); fs.mkdirSync(path.dirname(out));
  const g = gen(genPath, ['--config', config, '--node', process.execPath, '--qrp', qrp, '--out', out]);
  return { dir, qrp, driver, record, config, attempt, env, out, g };
}

function runWrapper(w, args = []) {
  return spawnSync(w.out, args, { encoding: 'utf8', env: w.env, cwd: w.attempt });
}

const resultPath = (w) => path.join(w.attempt, 'driver-result.json');

/** Every acceptance check; returns { name: null | failure message }. Used for the baseline and for each mutant. */
function checks(genPath = GEN) {
  const res = {};
  const check = (name, fn) => { try { fn(); res[name] = null; } catch (e) { res[name] = String((e && e.message) || e).split('\n')[0]; } };

  check('good config: driver started with [driver, --config, config] and the env unchanged', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    assert.match(w.g.stdout, /^[0-9a-f]{64}\n$/);
    assert.equal(w.g.stdout.trim(), sha(fs.readFileSync(w.out)));
    assert.equal(fs.statSync(w.out).mode & 0o777, 0o555);
    const r = runWrapper(w);
    assert.equal(r.status, 0, r.stderr);
    const rec = JSON.parse(fs.readFileSync(w.record, 'utf8'));
    assert.deepEqual(rec.argv, [w.driver, '--config', w.config]);
    for (const k of RQ_KEYS) assert.equal(rec.env[k], w.env[k], `env ${k}`);
    for (const [k, v] of Object.entries(w.env)) if (!SHELL_MANAGED.has(k)) assert.equal(rec.env[k], v, `env ${k}`);
    for (const k of Object.keys(rec.env)) assert.ok(k in w.env || SHELL_MANAGED.has(k), `env added ${k}`);
    assert.equal(fs.existsSync(resultPath(w)), false, 'the wrapper must not write driver-result.json on success');
  });

  check('one byte changed in the config: exit 65, exact driver-result.json, driver not called', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    const b = fs.readFileSync(w.config); b[b.length - 2] ^= 1; fs.writeFileSync(w.config, b);
    const r = runWrapper(w);
    assert.equal(r.status, 65, r.stderr);
    assert.equal(fs.existsSync(w.record), false, 'driver was started');
    assert.equal(fs.readFileSync(resultPath(w), 'utf8'), body('WRAPPER_CONFIG_SHA_MISMATCH'));
    assert.equal(fs.statSync(resultPath(w)).mode & 0o777, 0o444);
  });

  check('config removed: exit 65 WRAPPER_CONFIG_MISSING, driver not called', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    fs.renameSync(w.config, `${w.config}.aside`);
    const r = runWrapper(w);
    assert.equal(r.status, 65, r.stderr);
    assert.equal(fs.existsSync(w.record), false, 'driver was started');
    assert.equal(fs.readFileSync(resultPath(w), 'utf8'), body('WRAPPER_CONFIG_MISSING'));
    assert.equal(fs.statSync(resultPath(w)).mode & 0o777, 0o444);
  });

  check('an extra argument: exit 64, driver not called, nothing written', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    for (const args of [['--config', w.config], ['x']]) {
      const r = runWrapper(w, args);
      assert.equal(r.status, 64, r.stderr);
      assert.match(r.stderr, /ARGS_INVALID/);
    }
    assert.equal(fs.existsSync(w.record), false, 'driver was started');
    assert.equal(fs.existsSync(resultPath(w)), false);
  });

  check('existing driver-result.json on a mismatch: exit 65 and the file untouched', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    fs.writeFileSync(resultPath(w), 'PRIOR\n', { mode: 0o644 });
    fs.appendFileSync(w.config, ' ');
    const r = runWrapper(w);
    assert.equal(r.status, 65, r.stderr);
    assert.equal(fs.readFileSync(resultPath(w), 'utf8'), 'PRIOR\n');
    assert.equal(fs.statSync(resultPath(w)).mode & 0o777, 0o644);
    assert.equal(fs.existsSync(w.record), false, 'driver was started');
  });

  check('generator refuses a relative path, an existing --out and a /srv/v6-prod path', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    const base = { '--config': w.config, '--node': process.execPath, '--qrp': w.qrp, '--out': path.join(w.dir, 'bin', 'other.sh') };
    const argsOf = (o) => Object.entries(o).flat();
    for (const k of Object.keys(base)) {
      const r = gen(genPath, argsOf({ ...base, [k]: 'rel/path' }));
      assert.equal(r.status, 64, `relative ${k}`); assert.match(r.stderr, /PATH_RELATIVE/);
    }
    for (const k of Object.keys(base)) {
      const r = gen(genPath, argsOf({ ...base, [k]: '/srv/v6-prod/w24/x' }));
      assert.equal(r.status, 64, `forbidden ${k}`); assert.match(r.stderr, /PATH_FORBIDDEN/);
    }
    const missing = gen(genPath, argsOf({ ...base, '--config': path.join(w.dir, 'nope.json') }));
    assert.equal(missing.status, 64); assert.match(missing.stderr, /CONFIG_MISSING/);
    const prior = path.join(w.dir, 'bin', 'prior.sh'); fs.writeFileSync(prior, 'PRIOR\n', { mode: 0o644 });
    const r = gen(genPath, argsOf({ ...base, '--out': prior }));
    assert.equal(r.status, 64); assert.match(r.stderr, /OUT_EXISTS/);
    assert.equal(fs.readFileSync(prior, 'utf8'), 'PRIOR\n');
    assert.equal(fs.statSync(prior).mode & 0o777, 0o644);
    assert.equal(fs.existsSync(base['--out']), false, 'nothing written by refused runs');
  });

  check('one byte changed in the driver: exit 65 WRAPPER_DRIVER_SHA_MISMATCH, driver not run', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    fs.appendFileSync(w.driver, '// changed\n');
    const r = runWrapper(w);
    assert.equal(r.status, 65, r.stderr);
    assert.equal(fs.existsSync(w.record), false, 'driver was started');
    assert.equal(fs.readFileSync(resultPath(w), 'utf8'), body('WRAPPER_DRIVER_SHA_MISMATCH'));
    assert.equal(fs.statSync(resultPath(w)).mode & 0o777, 0o444);
  });

  check('driver removed: exit 65 WRAPPER_DRIVER_MISSING', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    fs.renameSync(w.driver, `${w.driver}.aside`);
    const r = runWrapper(w);
    assert.equal(r.status, 65, r.stderr);
    assert.equal(fs.readFileSync(resultPath(w), 'utf8'), body('WRAPPER_DRIVER_MISSING'));
    assert.equal(fs.statSync(resultPath(w)).mode & 0o777, 0o444);
  });

  check('two generations from the same inputs are byte-identical', () => {
    const w = world(genPath);
    assert.equal(w.g.status, 0, w.g.stderr);
    const out2 = path.join(w.dir, 'bin', 'lab-driver-2.sh');
    const g2 = gen(genPath, ['--config', w.config, '--node', process.execPath, '--qrp', w.qrp, '--out', out2]);
    assert.equal(g2.status, 0, g2.stderr);
    assert.equal(g2.stdout, w.g.stdout);
    assert.ok(fs.readFileSync(out2).equals(fs.readFileSync(w.out)));
    const text = fs.readFileSync(w.out, 'utf8');
    assert.ok(text.includes(`CONFIG_SHA256='${sha(fs.readFileSync(w.config))}'`));
    assert.ok(text.includes(`DRIVER_SHA256='${sha(fs.readFileSync(w.driver))}'`));
    assert.ok(!text.includes(w.out) && !text.includes(out2), 'the wrapper does not embed its own path');
  });
  return res;
}

// Mutants, as exact source replacements in a temp copy of the generator. A replacement that no longer matches fails the test loudly.
const EXEC = `'exec "$NODE" "$DRIVER" --config "$CONFIG"',`;
const MUTANTS = [
  ['SHA_CHECK_SKIPPED', [[`[ "$got" = "$CONFIG_SHA256" ] ||`, 'true ||']]],
  ['DRIVER_SHA_CHECK_SKIPPED', [[`[ "$dgot" = "$DRIVER_SHA256" ] ||`, 'true ||']]],
  ['SHA_CHECK_AFTER_EXEC', [[`    'got=$(sha256sum < "$CONFIG") || got=',`, `    ${EXEC}\n    'got=$(sha256sum < "$CONFIG") || got=',`]]],
  ['WRAPPER_FORWARDS_ARGS', [[`'if [ "$#" -ne 0 ]; then echo "ARGS_INVALID" >&2; exit 64; fi',`, `':',`], [EXEC, `'exec "$NODE" "$DRIVER" --config "$CONFIG" "$@"',`]]],
  ['WRAPPER_DROPS_RQ_VAR', [[EXEC, `'unset RQ_RESUME; exec "$NODE" "$DRIVER" --config "$CONFIG"',`]]],
  ['GENERATOR_OVERWRITES_OUT', [[`  if (fs.existsSync(out)) throw new GenError('OUT_EXISTS');\n`, ''], [`flag: 'wx'`, `flag: 'w'`]]],
  ['WRAPPER_WRITES_RESULT_ON_SUCCESS', [[EXEC, `'printf x > "$RQ_ATTEMPT_DIR/driver-result.json"; exec "$NODE" "$DRIVER" --config "$CONFIG"',`]]],
];

test('generator exists', () => { assert.ok(fs.existsSync(GEN), 'tools/make-lab-driver-wrapper.js is missing'); });

const baseline = fs.existsSync(GEN) ? checks(GEN) : null;
for (const name of ['good config: driver started with [driver, --config, config] and the env unchanged',
  'one byte changed in the config: exit 65, exact driver-result.json, driver not called',
  'config removed: exit 65 WRAPPER_CONFIG_MISSING, driver not called',
  'an extra argument: exit 64, driver not called, nothing written',
  'existing driver-result.json on a mismatch: exit 65 and the file untouched',
  'generator refuses a relative path, an existing --out and a /srv/v6-prod path',
  'one byte changed in the driver: exit 65 WRAPPER_DRIVER_SHA_MISMATCH, driver not run',
  'driver removed: exit 65 WRAPPER_DRIVER_MISSING',
  'two generations from the same inputs are byte-identical']) {
  test(`wrapper: ${name}`, () => {
    assert.ok(baseline, 'tools/make-lab-driver-wrapper.js is missing');
    assert.ok(name in baseline, `check not run: ${name}`);
    assert.equal(baseline[name], null, baseline[name]);
  });
}

test('mutants: all seven die by behaviour', () => {
  assert.ok(fs.existsSync(GEN), 'tools/make-lab-driver-wrapper.js is missing');
  const src = fs.readFileSync(GEN, 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-wrap-mut-'));
  const survivors = [];
  for (const [id, reps] of MUTANTS) {
    let m = src;
    for (const [from, to] of reps) {
      assert.ok(m.includes(from), `${id}: mutation target not found: ${from}`);
      m = m.split(from).join(to);
    }
    assert.notEqual(m, src, id);
    const p = path.join(dir, `${id}.js`); fs.writeFileSync(p, m);
    const r = checks(p);
    if (Object.values(r).every((v) => v === null)) survivors.push(id);
  }
  assert.deepEqual(survivors, [], `mutants survived: ${survivors.join(', ')}`);
});
