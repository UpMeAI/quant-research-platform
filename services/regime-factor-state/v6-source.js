'use strict';

/**
 * R-REGIME-FACTOR-1 P1 slice 1: read V6 at a pinned sha, and only through git.
 *
 * `git archive <sha> src config` from a V6 git directory (a bare repo on the Linux runner; a main checkout is never
 * written, never switched, never stashed) is extracted once into a stage directory under lane2 scratch. The state
 * function, its parameters and the era gate are then `require`d from that stage, so the replay runs the production
 * code at the pinned sha and not a port of it. Nothing is deleted: an unmarked stage directory is moved aside.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SHA = /^[0-9a-f]{40}$/;
const ARCHIVE_PATHS = Object.freeze(['src', 'config']);
const FLOOR_RECORD = Object.freeze({ key: 'MARKET_RISK_REGIME', version: 'v5-systemic-stress-floor' });
/** The V6 files the replay runs or reads (recorded with their sha256 in the manifest). */
const V6_FILES_READ = Object.freeze([
  'config/v6/research/market_risk_regime_v5_systemic_stress_floor.json',
  'config/v6/research/market_correlation_component_v1.json',
  'src/book-allocation/control-plane.js',
  'src/book-allocation/market-observation.js',
  'src/book-allocation/era-eligibility.js',
  'src/market-regime/v5-fact.js',
  'src/market-regime/v5-inputs.js',
  'src/market-regime/systemic-stress-floor.js',
  'src/market-regime/v5-port/evaluate.js',
  'src/market-pivot/inputs.js',
  'src/market-pivot/v5-port.js',
  'src/macro-data/catalog.js',
]);

function git(gitDir, args, opts = {}) {
  const r = spawnSync('git', ['-c', 'gc.auto=0', '--git-dir', gitDir, ...args], {
    maxBuffer: 1024 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, ...opts,
  });
  if (r.status !== 0) throw new Error(`V6_GIT_FAILED:${args[0]}:${String(r.stderr || '').slice(0, 200)}`);
  return r.stdout;
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** Extract V6 at `sha` into `<destRoot>/v6-<sha12>` (reused when already staged for the same sha). */
function stageV6({ gitDir, sha, destRoot }) {
  if (!SHA.test(String(sha))) throw new Error('V6_SHA_INVALID');
  if (String(git(gitDir, ['cat-file', '-t', sha])).trim() !== 'commit') throw new Error('V6_SHA_NOT_A_COMMIT');
  const root = path.join(destRoot, `v6-${sha.slice(0, 12)}`);
  const marker = path.join(root, '.STAGED.json');
  const treeShas = Object.fromEntries(ARCHIVE_PATHS.map((p) => [p, String(git(gitDir, ['rev-parse', `${sha}:${p}`])).trim()]));
  if (fs.existsSync(marker)) {
    const staged = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (staged.sha === sha && JSON.stringify(staged.treeShas) === JSON.stringify(treeShas)) return { root, sha, treeShas };
  }
  fs.mkdirSync(destRoot, { recursive: true });
  if (fs.existsSync(root)) fs.renameSync(root, `${root}.aside-${Date.now()}`);
  const tmp = `${root}.tmp-${process.pid}`;
  fs.mkdirSync(tmp, { recursive: true });
  const tar = spawnSync('tar', ['-x', '-C', tmp], { input: git(gitDir, ['archive', sha, ...ARCHIVE_PATHS]), maxBuffer: 1024 * 1024 * 64 });
  if (tar.status !== 0) throw new Error(`V6_STAGE_EXTRACT_FAILED:${String(tar.stderr || '').slice(0, 200)}`);
  fs.writeFileSync(path.join(tmp, '.STAGED.json'), `${JSON.stringify({ sha, treeShas })}\n`);
  fs.renameSync(tmp, root);
  return { root, sha, treeShas };
}

/** sha256 of each V6 file the replay reads, from the stage. */
function filesRead(root) {
  return V6_FILES_READ.map((p) => ({ path: p, sha256: sha256(fs.readFileSync(path.join(root, p))) }));
}

/** The V6 functions the replay calls, required from the stage. */
function loadV6(root) {
  // V6's config loader requires `pg` at the top of the module. The replay passes V6 a pool it was handed and never lets V6 open
  // its own connection, so the stage gets a `pg` stub whose Pool refuses to construct: resolution works, a connection cannot.
  const stub = path.join(root, 'node_modules', 'pg');
  if (!fs.existsSync(stub)) {
    fs.mkdirSync(stub, { recursive: true });
    fs.writeFileSync(path.join(stub, 'index.js'), "'use strict';\nclass Pool { constructor() { throw new Error('RF1_STAGE_PG_STUB: V6 code must not open its own connection'); } }\nmodule.exports = { Pool };\n");
  }
  const r = (p) => require(path.join(root, p));
  const config = r('src/kernel/config/research-configuration.js');
  const floorRecord = config.loadResearchConfigurations()
    .find((item) => item.key === FLOOR_RECORD.key && item.version === FLOOR_RECORD.version);
  if (!floorRecord) throw new Error('V6_FLOOR_RECORD_MISSING');
  const resolve = (key) => config.resolveEffectiveRawConfiguration({ key, businessDate: floorRecord.effectiveFrom, requestedUse: 'SHADOW' }).record;
  const observation = r('src/book-allocation/market-observation.js');
  const pivot = r('src/market-pivot/v5-port.js');
  return {
    root,
    floorRecord,
    correlationRecord: resolve('MARKET_CORRELATION_COMPONENT'),
    buildMarketRiskRegimeFact: r('src/book-allocation/control-plane.js').buildMarketRiskRegimeFact,
    breadthObservation: observation.breadthObservation,
    correlationObservation: observation.correlationObservation,
    admitCrossSection: r('src/book-allocation/era-eligibility.js').admitCrossSection,
    eraDefaults: r('src/book-allocation/era-eligibility.js').ERA_DEFAULTS,
    evaluateMarketStateV5: r('src/market-regime/v5-port/evaluate.js').evaluateMarketStateV5,
    v5Inputs: r('src/market-regime/v5-inputs.js'),
    minL1Industries: r('src/market-pivot/inputs.js').MIN_L1_INDUSTRIES,
    sessionClose: r('src/macro-data/catalog.js').sessionClose,
    scores: {
      divergence: pivot.computeDivergenceScore, dispersion: pivot.computeDispersionScore,
      concentration: pivot.computeConcentrationScore, valuation: pivot.computeValuationDivergenceScore,
    },
  };
}

module.exports = { ARCHIVE_PATHS, FLOOR_RECORD, V6_FILES_READ, filesRead, loadV6, sha256, stageV6 };
