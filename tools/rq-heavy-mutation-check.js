#!/usr/bin/env node
'use strict';

/**
 * Frozen HR-27 (AQ_HEAVY_RUN_TEMPLATES_V1_FREEZE_1 §6): one mutation per name in rq/heavy.py MUTATION_INVARIANTS; each must be KILLED (the Python tests fail).
 *   node tools/rq-heavy-mutation-check.js [--json] [--only BINARY_GIB,V2_GATES]
 * Each run (the unmutated baseline first, which must pass, then every mutant) uses its own fresh temp copy of the queue code, tests and config, so the
 * repository is never edited. The copies are left in the OS temp dir (nothing is deleted). python3 -B, stdlib only, no network, no keys.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const COPY = ['services/research-queue', 'tests/research_queue', 'config', 'deploy/research-queue'];
const RQ = 'services/research-queue/rq';
const HEAVY = `${RQ}/heavy.py`, ACCEPT = `${RQ}/heavy_accept.py`, PAUSE = `${RQ}/pause.py`;
const T = ['test_heavy', 'test_heavy_mutation_kills'];

const m = (id, guard, file, find, replace, tests = T) => ({ id, guard, file, find, replace, tests });
const MUTANTS = [
  m('BINARY_GIB', 'the 150 GiB floor is binary (2^30), not 10^9', HEAVY, 'GIB = 2 ** 30\n', 'GIB = 10 ** 9\n'),
  m('UNKNOWN_IS_FALSE', 'an unreadable precondition is false, never true', HEAVY,
    '        except (OSError, ValueError, TypeError, KeyError):\n            ok = False\n        rows.append({"kind": kind',
    '        except (OSError, ValueError, TypeError, KeyError):\n            ok = True\n        rows.append({"kind": kind'),
  m('V2_GATES', 'NORM_V2 (Q02) gates; only NORM_V1 (Q01) is report-only', ACCEPT, 'result, reason = decide(rows, non_gate_rows={"Q01"})', 'result, reason = decide(rows, non_gate_rows={"Q01", "Q02"})'),
  m('MISSING_INVALID', 'a MISSING row is INVALID, not a FAIL', ACCEPT, 'return "INVALID", "INVALID_MISSING:" + ",".join(missing)', 'return "DONE_REFUSED", "INVALID_MISSING:" + ",".join(missing)'),
  m('COOPERATIVE_NOT_FROZEN', 'a COOPERATIVE_FILE task gets a PAUSE file and is never frozen', PAUSE,
    '            res["paused"].append(tid)\n            continue\n        if bo and bo.mode == "STOP"', '            res["paused"].append(tid)\n        if bo and bo.mode == "STOP"'),
  m('CLEAN_STRAYS', 'stray task-prefixed containers are stopped at cleanup', HEAVY,
    '        if isinstance(name, str) and name.startswith(prefix):\n            stop_exact(name)\n', '        if isinstance(name, str) and name.startswith(prefix):\n            pass\n'),
  m('DB_PROBE_REQUIRED', 'a missing read-only probe report is DB_NOT_READ_ONLY', HEAVY,
    '    if not isinstance(report, dict):\n        return "DB_NOT_READ_ONLY"\n', '    if not isinstance(report, dict):\n        return None\n'),
  m('COMPARATOR_SHA', 'comparator files are sha-checked before the run', HEAVY, '        if not _pin_file(comp):\n            return "INVALID_PIN_COMPARATOR"', '        if False:\n            return "INVALID_PIN_COMPARATOR"'),
  m('YIELD_NOT_T1', 'a window yield (75) is a wait, never a T1 interruption', HEAVY,
    '                return DriverOutcome("WAITING", "WAITING_EXTERNAL", name)', '                return DriverOutcome("WAITING", "WAITING_EXTERNAL", name, name == "WINDOW_YIELD")'),
  m('LEDGER_HASH_CHAIN', 'each ledger row chains to the previous row hash', HEAVY, '        prev, seq = last["hash"], int(last["seq"]) + 1', '        prev, seq = core.GENESIS, int(last["seq"]) + 1'),
];

function stage(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rq-heavy-mut-${tag}-`));
  for (const rel of COPY) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(dir, rel), { recursive: true, filter: (s) => !s.includes('__pycache__') });
  }
  return dir;
}

function runTests(dir, tests) {
  for (const t of tests) {
    const r = spawnSync('python3', ['-B', '-m', 'unittest', t], { cwd: path.join(dir, 'tests', 'research_queue'), encoding: 'utf8', timeout: 300000 });
    if (r.status !== 0) return { pass: false, by: t, tail: `${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-3).join(' | ') };
  }
  return { pass: true };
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
  const base = runTests(stage('base'), [...new Set(MUTANTS.flatMap((x) => x.tests))]);
  const out = { schema: 'RQ_HEAVY_MUTATION_RESULT_V1', baseline: base.pass ? 'PASS' : 'FAIL', mutants: [], killed: 0 };
  if (!base.pass) {
    out.baseline_detail = base.tail;
  } else {
    for (const mu of MUTANTS.filter((x) => !only || only.has(x.id))) {
      const dir = stage(mu.id);
      const bad = mutate(dir, mu);
      const res = bad ? { pass: true, tail: bad } : runTests(dir, mu.tests);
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
