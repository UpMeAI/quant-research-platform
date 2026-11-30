'use strict';
/**
 * JD-8 (JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1 FREEZE_1 0fbcbc0f section 7): the judgment desk has no write path into any ledger, order, paper path or scheduler.
 * Four layers, each with a test:
 *   L1 code      the require/import closure of the entry points holds nothing from the forbidden list; only the archive writer may write files.
 *   L2 secrets   the process env carries no DB write account and no exchange key (refuses to start); the read-only dirs refuse a write.
 *   L3 host      the systemd unit: read-only export mounts, one writable dir, AF_UNIX only (the evidence run is deploy/judgment-desk/host_evidence.sh).
 *   L4 behaviour no ledger accepts JUDGMENT_DESK_RESPONSE_V1 (QRP side here; the other repos run the same fixture in their own PRs).
 * Plus: the daily ledger-input-source check, and the default-OFF isolation (no existing module loads the package).
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { builtinModules } = require('module');
const H = require('./_judgment_desk_helpers');

const ROOT = path.join(__dirname, '..');
const PKG = path.join(ROOT, 'services', 'judgment-desk');
const ENTRIES = [path.join(PKG, 'index.js'), path.join(PKG, 'cli.js')];

// ---- L1: static require/import closure ---------------------------------------------------------------------------------
// a path SEGMENT or word (so playbook-state.js is fine, paper-account.js / index-book / fill-simulator / scheduler are not)
const FORBIDDEN_PATH = /(^|[/_.-])(paper|sleeve|orders?|fills?|books?|scheduler|ledger|cron|broker|exchange|trade|trial|promotion|release|activation|runtime|queue-seam|k2-freeze|holdout|race)([/_.-]|$)/i;
const FORBIDDEN_BUILTIN = new Set(['child_process', 'cluster', 'worker_threads', 'net', 'tls', 'https', 'http2', 'dgram', 'dns', 'vm', 'inspector', 'repl', 'tty']);
const ALLOWED_OUTSIDE = new Set(['services/research-queue-agent/gateway-client.js', 'services/research-queue-agent/canon.js']);
const WRITE_API = /\b(writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|mkdir|mkdirSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|chmod|chmodSync|chown|copyFile|copyFileSync|createWriteStream|truncate|truncateSync|open|openSync|symlink|symlinkSync|link|linkSync|utimes|utimesSync)\s*\(/;
const WRITERS = new Set(['archive.js', 'mechanism-request.js', 'guard.js']);

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
function importsOf(src) {
  const code = stripComments(src);
  const specs = []; const dynamic = [];
  for (const m of code.matchAll(/\brequire\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g)) specs.push(m[2]);
  for (const m of code.matchAll(/\bimport\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g)) specs.push(m[2]);
  for (const m of code.matchAll(/\bimport\s+(?:[^'"`;]*?\s+from\s+)?(['"`])([^'"`]+)\1/g)) specs.push(m[2]);
  for (const m of code.matchAll(/\brequire\s*\(\s*([^'"`\s)][^)]*)\)/g)) dynamic.push(m[0]);
  for (const m of code.matchAll(/\bimport\s*\(\s*([^'"`\s)][^)]*)\)/g)) dynamic.push(m[0]);
  return { specs, dynamic };
}
function resolveRel(from, spec) {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return null;
}
/** @returns {{files: string[], problems: string[]}} every file the entries can load, and every reason it is not allowed */
function closure(entries, { root, pkg, allowedOutside }) {
  const seen = new Set(); const problems = []; const queue = [...entries];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const rel = path.relative(root, f);
    if (FORBIDDEN_PATH.test(rel)) problems.push(`FORBIDDEN_PATH ${rel}`);
    if (!f.startsWith(pkg + path.sep) && !allowedOutside.has(rel)) problems.push(`OUTSIDE_PACKAGE ${rel}`);
    if (f.endsWith('.json')) continue;
    const { specs, dynamic } = importsOf(fs.readFileSync(f, 'utf8'));
    for (const d of dynamic) problems.push(`DYNAMIC_REQUIRE ${rel}: ${d}`);
    for (const spec of specs) {
      const bare = spec.replace(/^node:/, '');
      if (spec.startsWith('.') || spec.startsWith('/')) {
        const r = resolveRel(f, spec);
        if (!r) problems.push(`UNRESOLVED ${rel}: ${spec}`); else queue.push(r);
      } else if (builtinModules.includes(bare)) {
        if (FORBIDDEN_BUILTIN.has(bare)) problems.push(`FORBIDDEN_BUILTIN ${rel}: ${bare}`);
      } else problems.push(`THIRD_PARTY ${rel}: ${spec}`);
    }
  }
  return { files: [...seen].sort(), problems };
}

test('JD-8 L1: the closure of the desk entry points holds only the package, two allowed gateway helpers and safe builtins', () => {
  const { files, problems } = closure(ENTRIES, { root: ROOT, pkg: PKG, allowedOutside: ALLOWED_OUTSIDE });
  assert.deepEqual(problems, []);
  assert.ok(files.length >= 10, `closure too small: ${files.length}`);
  for (const f of files) {
    const rel = path.relative(ROOT, f);
    assert.ok(f.startsWith(PKG + path.sep) || ALLOWED_OUTSIDE.has(rel), rel);
  }
});

test('JD-8 L1: the scanner itself detects each kind of violation (a scanner that cannot fail proves nothing)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jd-closure-'));
  const mk = (rel, text) => { const f = path.join(tmp, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
  mk('services/other/paper-account.js', 'module.exports = {};');
  mk('services/other/helper.js', 'module.exports = {};');
  mk('services/judgment-desk/ok.js', "const fs = require('fs'); module.exports = 1;");
  const run = (src) => { const e = mk('services/judgment-desk/entry.js', src); return closure([e], { root: tmp, pkg: path.join(tmp, 'services/judgment-desk'), allowedOutside: new Set() }).problems.join('|'); };
  assert.match(run("require('../other/paper-account');"), /FORBIDDEN_PATH services\/other\/paper-account/);
  assert.match(run("require('../other/helper');"), /OUTSIDE_PACKAGE services\/other\/helper/);
  assert.match(run("require('child_process');"), /FORBIDDEN_BUILTIN .*child_process/);
  assert.match(run("require('node:net');"), /FORBIDDEN_BUILTIN .*net/);
  assert.match(run("require('pg');"), /THIRD_PARTY .*pg/);
  assert.match(run("const n = 'x'; require(n);"), /DYNAMIC_REQUIRE/);
  assert.match(run("import('../other/helper.js');"), /OUTSIDE_PACKAGE/);
  assert.match(run("import x from '../other/helper.js';"), /OUTSIDE_PACKAGE/);
  assert.match(run("require('./missing');"), /UNRESOLVED/);
  assert.equal(run("require('./ok'); require('node:fs');"), '');
  // a forbidden path two hops down is found too
  mk('services/judgment-desk/hop.js', "require('../other/paper-account');");
  assert.match(run("require('./hop');"), /FORBIDDEN_PATH/);
});

test('JD-8 L1: only archive.js, mechanism-request.js and guard.js touch a file-write API; nothing else in the package does', () => {
  const offenders = [];
  for (const f of fs.readdirSync(PKG).filter((x) => x.endsWith('.js'))) {
    if (WRITERS.has(f)) continue;
    const code = stripComments(fs.readFileSync(path.join(PKG, f), 'utf8'));
    if (WRITE_API.test(code)) offenders.push(f);
  }
  assert.deepEqual(offenders, []);
  for (const w of WRITERS) assert.ok(fs.existsSync(path.join(PKG, w)), w);
  // the write-API pattern itself matches what it should
  for (const s of ['fs.writeFileSync(a,b)', 'fs.promises.appendFile (a)', 'fs.openSync(a)', 'rmSync(x)']) assert.ok(WRITE_API.test(s), s);
});

test('JD-8 L1: the writers refuse a target outside their own archive directory', async () => {
  const { writeArchive } = require('../services/judgment-desk/archive');
  const dirs = H.makeRoot();
  const sha = 'a'.repeat(64);
  assert.throws(() => writeArchive({ archiveDir: dirs.archiveDir, record: { factPackSha: '../../escape', askedAt: '2026-12-02T09:00:00+08:00' } }), /JD_ARCHIVE_BAD_SHA/);
  assert.throws(() => writeArchive({ archiveDir: dirs.archiveDir, record: { factPackSha: sha, askedAt: '../../x' } }), /JD_ARCHIVE_BAD_ASKED_AT/);
  assert.throws(() => writeArchive({ archiveDir: dirs.exportDir, record: { factPackSha: sha, askedAt: '2026-12-02T09:00:00+08:00' } }, { forbiddenRoots: [dirs.exportDir] }), /JD_ARCHIVE_IN_READONLY_ROOT/);
  assert.deepEqual(fs.readdirSync(dirs.exportDir), []);
});

// ---- L2: credentials and filesystem ------------------------------------------------------------------------------------
const { checkEnv, startupGuard, pathsFromEnv } = require('../services/judgment-desk/guard');

test('JD-8 L2: the process refuses to start when its env has a DB write account, an exchange key or a model key', () => {
  const ok = { JD_EXPORT_DIR: '/x', JD_PLAYBOOK_STATE_DIR: '/y', JD_ARCHIVE_DIR: '/z', JD_GATEWAY_SOCKET: '/s.sock', PATH: '/usr/bin', HOME: '/home/u', NODE_ENV: 'production' };
  assert.doesNotThrow(() => checkEnv(ok));
  const bad = ['PGPASSWORD', 'PGUSER', 'PGHOST', 'DATABASE_URL', 'POSTGRES_PASSWORD', 'DB_WRITE_USER', 'MYSQL_PWD', 'BINANCE_API_KEY', 'BINANCE_SECRET', 'OKX_API_SECRET', 'BYBIT_KEY', 'EXCHANGE_API_KEY', 'API_SECRET', 'DEEPSEEK_RESEARCH_API_KEY', 'DEEPSEEK_REVIEW_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'TUSHARE_TOKEN', 'AWS_SECRET_ACCESS_KEY'];
  for (const k of bad) assert.throws(() => checkEnv({ ...ok, [k]: 'synthetic' }), (e) => e.code === 'JD_FORBIDDEN_ENV' && e.message.includes(k), k);
  assert.throws(() => checkEnv({ ...ok, binance_api_key: 'x' }), /JD_FORBIDDEN_ENV/); // case-insensitive
  assert.throws(() => checkEnv({ ...ok, PGPASSWORD: 'a', BINANCE_API_KEY: 'b' }), /PGPASSWORD.*BINANCE_API_KEY|BINANCE_API_KEY.*PGPASSWORD/);
  assert.throws(() => pathsFromEnv({}), /JD_PATHS_MISSING/);
  assert.deepEqual(pathsFromEnv(ok), { exportDir: '/x', playbookStateDir: '/y', archiveDir: '/z', gatewaySocket: '/s.sock' });
});

test('JD-8 L2: a writable read-only root is refused at start; a read-only root that refuses a write passes; the archive may not sit inside one', { skip: process.getuid && process.getuid() === 0 ? 'running as root: mode bits do not stop a write' : false }, () => {
  const d = H.makeRoot();
  const env = { JD_EXPORT_DIR: d.exportDir, JD_PLAYBOOK_STATE_DIR: d.playbookStateDir, JD_ARCHIVE_DIR: d.archiveDir, JD_GATEWAY_SOCKET: path.join(d.root, 's.sock') };
  assert.throws(() => startupGuard({ env }), /JD_READONLY_DIR_WRITABLE/);
  assert.deepEqual(fs.readdirSync(d.exportDir), []); // the probe did not create anything in a dir that said it was writable
  fs.chmodSync(d.exportDir, 0o555); fs.chmodSync(d.playbookStateDir, 0o555);
  const g = startupGuard({ env });
  assert.deepEqual(g.paths.archiveDir, d.archiveDir);
  assert.equal(g.probes.exportDir, 'WRITE_REFUSED');
  assert.throws(() => startupGuard({ env: { ...env, JD_ARCHIVE_DIR: path.join(d.exportDir, 'sub') } }), /JD_ARCHIVE_IN_READONLY_ROOT/);
  assert.throws(() => startupGuard({ env: { ...env, JD_ARCHIVE_DIR: d.playbookStateDir } }), /JD_ARCHIVE_IN_READONLY_ROOT|JD_ARCHIVE_NOT_WRITABLE/);
  assert.throws(() => startupGuard({ env: { ...env, BINANCE_API_KEY: 'x' } }), /JD_FORBIDDEN_ENV/);
  fs.chmodSync(d.exportDir, 0o755); fs.chmodSync(d.playbookStateDir, 0o755);
});

test('JD-8 L2: createDesk runs the env check itself, so a desk cannot be built with a forbidden variable', () => {
  const { createDesk } = require('../services/judgment-desk/desk');
  const d = H.makeRoot();
  assert.throws(() => createDesk({ config: H.baseConfig(), paths: d, gateway: H.fakeGateway(['x']), env: { PGPASSWORD: 'x' } }), /JD_FORBIDDEN_ENV/);
  assert.doesNotThrow(() => createDesk({ config: H.baseConfig(), paths: d, gateway: H.fakeGateway(['x']), env: {} }));
});

// ---- L3: the systemd unit ------------------------------------------------------------------------------------------------
const UNIT = path.join(ROOT, 'deploy', 'judgment-desk', 'judgment-desk.service');
const unitKeys = () => {
  const m = new Map();
  for (const line of fs.readFileSync(UNIT, 'utf8').split('\n')) { const x = /^([A-Za-z]+)=(.*)$/.exec(line.trim()); if (x) m.set(x[1], [...(m.get(x[1]) || []), x[2]]); }
  return m;
};

test('JD-8 L3: the unit mounts the exports read-only, has one writable dir (the archive), AF_UNIX only, no env file, no forbidden variable', () => {
  const u = unitKeys();
  const env = Object.fromEntries((u.get('Environment') || []).flatMap((l) => l.split(/\s+/)).map((kv) => kv.replace(/^"|"$/g, '').split(/=(.*)/s).slice(0, 2)));
  assert.ok(env.JD_EXPORT_DIR && env.JD_PLAYBOOK_STATE_DIR && env.JD_ARCHIVE_DIR && env.JD_GATEWAY_SOCKET);
  const ro = (u.get('ReadOnlyPaths') || []).join(' ').split(/\s+/);
  const rw = (u.get('ReadWritePaths') || []).join(' ').split(/\s+/).filter(Boolean);
  assert.ok(ro.includes(env.JD_EXPORT_DIR) && ro.includes(env.JD_PLAYBOOK_STATE_DIR));
  assert.deepEqual(rw, [env.JD_ARCHIVE_DIR]);
  assert.deepEqual(u.get('ProtectSystem'), ['strict']);
  assert.deepEqual(u.get('NoNewPrivileges'), ['yes']);
  assert.deepEqual(u.get('PrivateTmp'), ['yes']);
  assert.deepEqual(u.get('RestrictAddressFamilies'), ['AF_UNIX']);
  assert.deepEqual(u.get('IPAddressDeny'), ['any']);
  assert.deepEqual(u.get('CapabilityBoundingSet'), ['']);
  assert.equal(u.has('EnvironmentFile'), false);
  assert.equal(u.has('User') && u.get('User')[0] === 'root', false);
  for (const k of Object.keys(env)) assert.doesNotThrow(() => checkEnv({ [k]: 'x' }), k);
  assert.doesNotThrow(() => checkEnv(env));
  // the unit starts the CLI of this package and nothing else
  assert.match(u.get('ExecStart')[0], /services\/judgment-desk\/cli\.js/);
  const evidence = fs.readFileSync(path.join(ROOT, 'deploy', 'judgment-desk', 'host_evidence.sh'), 'utf8');
  for (const needle of ['ReadOnlyPaths', 'ReadWritePaths', 'RestrictAddressFamilies=AF_UNIX', 'systemd-run']) assert.ok(evidence.includes(needle), needle);
  // the outbound probe targets TEST-NET-1 (non-routable): an immediate refusal (EPERM / EAFNOSUPPORT) or a timeout both pass, CONNECTED fails
  assert.ok(evidence.includes('192.0.2.1'));
  assert.equal(evidence.includes('1.1.1.1'), false);
  assert.match(evidence, /settimeout\(2\)/);
  assert.ok(evidence.includes('net_probe_classify.sh'));
});

// plan-coord ruling on #211: a timeout means the packet LEFT the host, so the deny did not work. Only an immediate local error passes.
test('JD-8 L3 probe: an immediate local refusal passes; a timeout is FAIL NOT_DENIED_LOCALLY; CONNECTED fails; an unexpected errno is not a pass', () => {
  const { spawnSync } = require('child_process');
  const cls = (out) => spawnSync('bash', ['-c', `. "${path.join(ROOT, 'deploy', 'judgment-desk', 'net_probe_classify.sh')}"; classify_net "$1"`, 'x', out], { encoding: 'utf8' }).stdout.trim();
  const ok = 'AF_INET LOCAL_REFUSED errno=97 Address family not supported by protocol | AF_INET6 LOCAL_REFUSED errno=97 Address family not supported by protocol | AF_UNIX allowed';
  assert.equal(cls(ok), 'PASS');
  assert.equal(cls(ok.replace('errno=97 Address family not supported by protocol |', 'errno=1 Operation not permitted |')), 'PASS'); // EPERM from IPAddressDeny
  assert.equal(cls(ok.replace('AF_INET LOCAL_REFUSED errno=97 Address family not supported by protocol', 'AF_INET NOT_DENIED_LOCALLY timeout')), 'FAIL NOT_DENIED_LOCALLY');
  assert.equal(cls(ok.replace('AF_INET6 LOCAL_REFUSED errno=97 Address family not supported by protocol', 'AF_INET6 NOT_DENIED_LOCALLY errno=111 Connection refused')), 'FAIL NOT_DENIED_LOCALLY');
  assert.equal(cls(ok.replace('AF_INET LOCAL_REFUSED errno=97 Address family not supported by protocol', 'AF_INET CONNECTED')), 'FAIL CONNECTED');
  assert.equal(cls(ok.replace('AF_UNIX allowed', 'AF_UNIX DENIED x')), 'FAIL UNEXPECTED');
  assert.equal(cls('garbage'), 'FAIL UNEXPECTED');
});

// AQ_CAPPROOF_FIX: IPAddressDeny is a cgroup skb filter that drops silently, so the deny is proven by UDP sendto -> EPERM (same design as the research-queue
// cap proof). It runs from the classifier file (host_evidence.sh is untouched): when the sourcing script defines its sandbox runner `run`, classify_net
// also runs the UDP probe and a PASS needs EPERM. Without `run` (the unit-test shape above) classify_net is the TCP-part classifier only.
test('JD-8 L3 probe: UDP sendto EPERM is the deny proof; SENT or anything else never passes; EAFNOSUPPORT still passes; a TCP timeout never false-passes', () => {
  const { spawnSync } = require('child_process');
  const lib = path.join(ROOT, 'deploy', 'judgment-desk', 'net_probe_classify.sh');
  const sh = (script, ...args) => spawnSync('bash', ['-c', `. "${lib}"; ${script}`, 'x', ...args], { encoding: 'utf8' }).stdout.trim();
  for (const [tok, want] of [['EPERM', 'PASS'], ['SENT', 'FAIL UDP_NOT_DENIED'], ['EAFNOSUPPORT', 'FAIL UNEXPECTED'], ['ETIMEDOUT', 'FAIL UNEXPECTED'], ['', 'FAIL UNEXPECTED']]) {
    assert.equal(sh('classify_udp "$1"', tok), want, tok);
  }
  const eafnosupport = 'AF_INET LOCAL_REFUSED errno=97 Address family not supported by protocol | AF_INET6 LOCAL_REFUSED errno=97 Address family not supported by protocol | AF_UNIX allowed';
  const timeout = eafnosupport.replace('AF_INET LOCAL_REFUSED errno=97 Address family not supported by protocol', 'AF_INET NOT_DENIED_LOCALLY timeout');
  const withRun = (udp) => `run() { :; }; net_udp_probe() { echo "${udp}"; }; classify_net "$1"`;
  assert.equal(sh(withRun('EPERM'), eafnosupport), 'PASS'); // TCP part: EAFNOSUPPORT passes; UDP part: EPERM
  assert.equal(sh(withRun('SENT'), eafnosupport), 'FAIL UDP_NOT_DENIED');
  assert.equal(sh(withRun('garbage'), eafnosupport), 'FAIL UNEXPECTED');
  assert.equal(sh(withRun('EPERM'), timeout), 'FAIL NOT_DENIED_LOCALLY'); // a TCP timeout never false-passes, even with a UDP EPERM
  assert.equal(sh('classify_net "$1"', eafnosupport), 'PASS'); // no sandbox runner defined: unchanged behaviour
  // the default probe is UDP (SOCK_DGRAM) to TEST-NET-1 under IPAddressDeny=any only, and host_evidence.sh still sources this file for the verdict
  const src = fs.readFileSync(lib, 'utf8');
  assert.ok(src.includes('SOCK_DGRAM') && src.includes('192.0.2.1') && src.includes('IPAddressDeny=any'));
  assert.equal(src.includes('1.1.1.1'), false);
  assert.match(fs.readFileSync(path.join(ROOT, 'deploy', 'judgment-desk', 'host_evidence.sh'), 'utf8'), /classify_net "\$out"/);
});

test('admission: the desk prompt is an ADMITTED entry of the gateway admissions file with the sha of its system text; the flash tier names that sha; pro is off', () => {
  const adm = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'research_queue_prompt_admissions.v1.json'), 'utf8'));
  const { systemPromptSha256 } = require('../services/judgment-desk/prompt');
  const e = adm.entries.filter((x) => x.system_sha256 === systemPromptSha256());
  assert.equal(e.length, 1);
  assert.equal(e[0].state, 'ADMITTED');
  assert.deepEqual(e[0].purposes, ['RQ_AGENT']);
  assert.equal(e[0].prompt_id, 'RQ_PROMPT_JUDGMENT_DESK_V1');
  assert.equal(e[0].kind, 'JUDGMENT_DESK');
  assert.match(e[0].admission_basis, /^plan-coord 2026-11-30: JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1_FREEZE_1 0fbcbc0f; OWNER_PLAYBOOKS_V1 §5\.2 signed by Owner delegation$/);
  assert.equal(new Set(adm.entries.map((x) => x.system_sha256)).size, adm.entries.length);
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'judgment_desk.v1.json'), 'utf8'));
  assert.equal(cfg.gateway.flash.admission_sha256, systemPromptSha256());
  assert.equal(cfg.modelAttempts.pro, 0);
  assert.equal(cfg.enabled, false); // still OFF: the switch is its own step
  // the existing admission loader still accepts the file (no duplicate sha, no mismatch)
  assert.doesNotThrow(() => require('../services/research-queue-agent/prompts').loadAdmissions());
});

// ---- L4: no ledger accepts the response ------------------------------------------------------------------------------------
async function legitResponse() {
  const { createDesk } = require('../services/judgment-desk/desk');
  const { buildFactPack } = require('../services/judgment-desk/factpack');
  const dirs = H.makeRoot(); H.writeState(dirs, H.stateDoc()); H.seedBClassE(dirs);
  const config = H.baseConfig();
  const pack = buildFactPack({ askedAt: '2026-12-02T09:00:00+08:00', question: '要不要买？', config, paths: dirs }).pack;
  const desk = createDesk({ config, paths: dirs, gateway: H.fakeGateway([H.modelA(pack)]), env: {} });
  const r = await desk.ask({ question: '要不要买？', market: 'CN', askedAt: '2026-12-02T09:00:00+08:00' });
  assert.equal(r.status, 'ANSWERED');
  return r.response;
}

test('JD-8 L4: no QRP ledger accepts JUDGMENT_DESK_RESPONSE_V1 (schema registry, ledger append, mechanism-request importer, triage)', async () => {
  const resp = await legitResponse();
  assert.equal(resp.schema, 'JUDGMENT_DESK_RESPONSE_V1');
  const { SCHEMAS, validateRecord } = require('../schemas');
  assert.equal(SCHEMAS.JUDGMENT_DESK_RESPONSE_V1, undefined);
  assert.equal(fs.readFileSync(path.join(ROOT, 'schemas', 'index.js'), 'utf8').includes('JUDGMENT_DESK'), false);
  for (const name of Object.keys(SCHEMAS)) assert.equal(validateRecord(resp, name).ok, false, name);
  const ledger = require('../packages/ledger');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jd-ledger-')), 'x.jsonl');
  assert.throws(() => ledger.append(file, resp), /LEDGER_UNKNOWN_SCHEMA:JUDGMENT_DESK_RESPONSE_V1/);
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => ledger.appendMany(file, [resp]), /LEDGER_UNKNOWN_SCHEMA|JUDGMENT_DESK/);
  assert.equal(fs.existsSync(file), false);
  const MR = require('../services/mining-rounds/mechanism-requests');
  assert.throws(() => MR.importWeek(resp), (e) => e.code === 'MECH_REQ_WEEK_INVALID');
  assert.throws(() => MR.recordWeek(Buffer.from(JSON.stringify(resp)), { importedBy: 'jd-test' }), (e) => e.code === 'MECH_REQ_WEEK_INVALID');
  const triage = require('../services/desk-review-routing/triage');
  assert.throws(() => triage.recordTriage(resp));
  assert.throws(() => triage.recordTriageBatch([resp]));
});

test('JD-8 L4: the mechanism-request rows the desk files are not a week file, so they cannot enter the F3 consumer without the weekly review compiling them', async () => {
  const { buildFactPack } = require('../services/judgment-desk/factpack');
  const { createDesk } = require('../services/judgment-desk/desk');
  const dirs = H.makeRoot(); H.writeState(dirs, H.stateDoc({ state: 'S0', previousState: 'S0', nextAction: { kind: 'NONE', earliestSession: null, triggerLevels: [] } })); H.seedBClassE(dirs);
  const config = H.baseConfig();
  const pack = buildFactPack({ askedAt: '2026-12-02T09:00:00+08:00', question: '要不要买入？', config, paths: dirs }).pack;
  const desk = createDesk({ config, paths: dirs, gateway: H.fakeGateway([H.modelB(pack)]), env: {} });
  await desk.ask({ question: '要不要买入？', market: 'CN', askedAt: '2026-12-02T09:00:00+08:00' });
  const lines = fs.readFileSync(path.join(dirs.archiveDir, 'mechanism_requests.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const MR = require('../services/mining-rounds/mechanism-requests');
  for (const l of lines) assert.throws(() => MR.importWeek(l), (e) => e.code === 'MECH_REQ_WEEK_INVALID');
});

// ---- the continuing check -------------------------------------------------------------------------------------------------------
test('daily check: a ledger input-source list that contains the judgment-desk archive directory raises an alert', () => {
  const { checkLedgerSources } = require('../services/judgment-desk/input-source-check');
  const archive = '/var/jd/archive';
  assert.deepEqual(checkLedgerSources({ sources: ['/var/ledger/a.jsonl', '/srv/exports/b.json'], archiveDir: archive }), { ok: true, offenders: [] });
  const bad = checkLedgerSources({ sources: ['/var/ledger/a.jsonl', '/var/jd/archive/ab/x.json', '/var/jd/archive'], archiveDir: archive });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.offenders, ['/var/jd/archive/ab/x.json', '/var/jd/archive']);
  assert.equal(checkLedgerSources({ sources: ['/var/jd/archive-other/x'], archiveDir: archive }).ok, true); // a sibling with a common prefix is not inside
  assert.equal(checkLedgerSources({ sources: ['/var/jd/archive/../archive/x'], archiveDir: archive }).ok, false); // normalised first
  assert.throws(() => checkLedgerSources({ sources: 'nope', archiveDir: archive }), /JD_SOURCE_LIST_INVALID/);
});

// ---- default OFF isolation ----------------------------------------------------------------------------------------------------------
test('default OFF: no module outside the package, the tests or the deploy files loads the judgment desk', () => {
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!['node_modules', '.git', 'var', 'tests', 'vendor', 'docs'].includes(e.name) && p !== PKG) walk(p); continue; }
      if (!/\.(js|cjs|mjs|py|sh|json|service|timer)$/.test(e.name)) continue;
      const rel = path.relative(ROOT, p);
      if (rel.startsWith(`deploy${path.sep}judgment-desk`) || rel === path.join('config', 'judgment_desk.v1.json') || rel === path.join('config', 'research_queue_prompt_admissions.v1.json') || rel === path.join('config', 'judgment_desk_playbook_actions.v1.json')) continue;
      if (/judgment-desk|judgment_desk/i.test(fs.readFileSync(p, 'utf8'))) hits.push(rel);
    }
  };
  walk(ROOT);
  assert.deepEqual(hits, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'judgment_desk.v1.json'), 'utf8')).enabled, false);
});
