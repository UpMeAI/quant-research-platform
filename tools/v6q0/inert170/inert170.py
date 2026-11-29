#!/usr/bin/env python3
"""#170 P1: the G_INERT inertness gate, Linux port (BRIEF 1d4820c1, RULING_1 39adcced; Mac source tools/inertness.py 0d907aba).
Python 3.12 stdlib.

Same two halves and the same gate-file schema as the Mac inertness.py (codeShas, label, result, schemaVersion, sessions, static,
writtenAt), plus `host: "LINUX"`, `replayDb` (the replay DB copy's name, container and origin dump sha256) and `subsetGuard`.

Versions (RULING_1 R1):
  --runtime-engine  the code of the runtime half (i) and ASHARE_BUILD_REVISION ({rev}) of (i) and (ii): 9c0db655 for every label
                    (the Mac A0-L baseline runs were produced by ashare-v6-main:9c0db655 at codeSha 9c0db655).
  --static-base     the base of the static half: s3ph 9c0db655 (tools/inertness.py), k2v 4792694d (rstkd4c/a0l.py ENGINE).

Modes:
  gate (default)  static half: git diff <static-base> <sha> -- package-lock.json config  must be empty;
                               git diff --name-only <static-base> <sha> -- src           only src/research/** + THIRTEEN + --extra-src.
                  runtime half, per session: (i) the runtime engine's `git archive src scripts config`, (ii) the arm's, each staged
                  read-only and replayed through --replay-cmd. (i) and (ii) are run fresh on Linux; if (ii) differs from (i), (i) is
                  rerun at once: IDENTICAL | IDENTICAL_AFTER_FRESH_I | DIFFERENT | DIFFERENT_I_NOT_RERUN. Only `replayedAt` is
                  normalised, as on the Mac.
                  result: INERTNESS_FAIL (rc 2) only for a static FAIL or a confirmed DIFFERENT; INERTNESS_PASS (rc 0) when every
                  session is IDENTICAL or IDENTICAL_AFTER_FRESH_I; otherwise INCOMPLETE (rc 3), DIFFERENT_I_NOT_RERUN included (F4).
  calibrate (C1)  (i) only, for the plan's sessions; each normalised report is compared with the Mac A0-L file
                  <baseline-dir>/a0/runs/<s>.engine.A0_<s>.json, after --baseline-sums is checked against --baseline-sums-sha and every
                  listed file against its sha256. Stops at the first DIFFERENT (later sessions NOT_RUN, as the brief's P2 says).
                  Writes CALIBRATION_C1.LINUX.json: C1_PASS (rc 0) | C1_FAIL (rc 2, with the first differing JSON path) | INCOMPLETE (rc 3).

Excluded-table read guard (RULING_1 R3, F3), on when --excluded-tables and --db-stats-cmd are given:
  --excluded-tables FILE  one schema.table per line (# comments allowed): the tables whose data the restore left out (set E).
  --db-stats-cmd JSON     prints `schema.table|seq_scan|idx_scan|n_tup_ins|n_tup_upd|n_tup_del` for the user tables
                          (e.g. psql -At -F'|' over pg_stat_user_tables on the single q170-postgres instance, no other client).
  Before and after EVERY replay ((i), (ii), fresh (i)) the counters of E are read; the after-read follows the replay container's
  exit plus --stats-settle-seconds (backends flush their stats at exit). Any non-zero delta on an E table makes the session
  INVALID_SUBSET (not a verdict, not a FAIL) and the run INCOMPLETE_SUBSET, rc 4; the remaining sessions still run so that one
  pass names every E table read. A static FAIL still gives INERTNESS_FAIL. Without the two flags: subsetGuard NOT_APPLICABLE.

Refusals, before any replay and before any output file is written:
  rc 64 LOCK_SHA_MISMATCH     package-lock.json sha256 of the runtime engine, the static base or the arm differs from --expect-lock;
  rc 65 DB_NOT_READ_ONLY      --db-check-cmd (run as the replay session would connect) does not print exactly `on`;
  rc 66 BASELINE_SHA_MISMATCH calibrate: the sums file or a listed baseline file does not match, or a session's file is not listed;
  rc 67 GUARD_TABLE_MISSING   an E table is absent from the --db-stats-cmd output (or the command fails).

Outputs (in --out-dir, all 0444): gate: INERTNESS_<label>_<sha12>.LINUX.json and RELEASE_BOUNDARY_<label>_<sha12>.LINUX.json
(a recorded fact, not a check: a DB copy cannot receive a production release during the run, so before = during = 0, with the
copy's origin dump sha256); calibrate: CALIBRATION_C1.LINUX.json. An existing output is moved aside (.prev-<stamp>), never deleted.

  inert170.py [gate] --git-dir V6_GIT --runtime-engine SHA --static-base SHA --sha ARM --label s3ph [--extra-src a,b] COMMON
  inert170.py calibrate --git-dir V6_GIT --runtime-engine SHA --baseline-dir DIR --baseline-sums FILE --baseline-sums-sha SHA COMMON
  COMMON: --sessions S1,S2|plan.json --out-dir DIR --code-root DIR
          --replay-cmd '[..., "{role}", "{session}", "{code}", "{rev}", "{out}"]' (must write {out}/A0_{session}.json)
          --db-check-cmd '[...]' --expect-lock SHA256 --db-name N --db-container C --db-origin-sha SHA256
          [--excluded-tables FILE --db-stats-cmd '[...]'] [--stats-settle-seconds 2]
"""
import argparse, hashlib, io, json, os, subprocess, sys, tarfile, time
from datetime import datetime, timezone

SCHEMA = 'ASHARE_V6_Q0_INERTNESS_GATE_V1'
C1_SCHEMA = 'ASHARE_V6_Q0_CALIBRATION_C1_LINUX_V1'
THIRTEEN = {
    'src/core-pools/core-pool-repository.js', 'src/data-runtime/feature-stock-type-repository.js', 'src/stock-book/five-stage/industry-capacity.js',
    'src/stock-book/five-stage/mainline-ranking.js', 'src/stock-book/five-stage/paper-simulator.js', 'src/stock-book/five-stage/shortlist.js',
    'src/timing/kline/rules.js',
    'src/alpha/compounder/v3/financial-production.js', 'src/core-pools/core-pool-producer.js', 'src/kernel/config/effective-registry.js',
    'src/kernel/config/policy-lock.js', 'src/kernel/config/research-configuration.js', 'src/stock-book/five-stage/shadow-runtime.js',
}
VOLATILE = ('replayedAt',)
STAT_FIELDS = ('seq_scan', 'idx_scan', 'n_tup_ins', 'n_tup_upd', 'n_tup_del')
RC_PASS, RC_FAIL, RC_INCOMPLETE, RC_INCOMPLETE_SUBSET = 0, 2, 3, 4
RC_LOCK_MISMATCH, RC_DB_NOT_READ_ONLY, RC_BASELINE_MISMATCH, RC_GUARD_TABLE_MISSING = 64, 65, 66, 67
CONFIRMED = ('IDENTICAL', 'IDENTICAL_AFTER_FRESH_I')


class Refusal(Exception):
    def __init__(self, rc, code, **detail):
        super().__init__(code)
        self.rc, self.code, self.detail = rc, code, detail


def now():
    return datetime.now(timezone.utc)


def stamp():
    return now().strftime('%Y%m%dT%H%M%S%f')


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    with open(path, 'rb') as fh:
        return sha256_bytes(fh.read())


def load_json(path):
    with open(path) as fh:
        return json.load(fh)


def git(git_dir, *args, binary=False):
    res = subprocess.run(['git', '-C', git_dir, *args], capture_output=True, check=True)
    return res.stdout if binary else res.stdout.decode()


def lock_sha(git_dir, sha):
    return sha256_bytes(git(git_dir, 'show', f'{sha}:package-lock.json', binary=True))


def normalised_doc(path):
    doc = load_json(path)
    for key in VOLATILE:
        doc.pop(key, None)
    return doc


def normalised_sha(path):
    return sha256_bytes(json.dumps(normalised_doc(path), sort_keys=True, separators=(',', ':')).encode())


def first_diff(a, b, path='$'):
    """The first JSON path (sorted keys, list order) where a and b differ, or None."""
    if type(a) is not type(b):
        return path
    if isinstance(a, dict):
        for key in sorted(set(a) | set(b)):
            sub = f'{path}.{key}'
            if key not in a or key not in b:
                return sub
            found = first_diff(a[key], b[key], sub)
            if found:
                return found
        return None
    if isinstance(a, list):
        for i in range(max(len(a), len(b))):
            if i >= len(a) or i >= len(b):
                return f'{path}[{i}]'
            found = first_diff(a[i], b[i], f'{path}[{i}]')
            if found:
                return found
        return None
    return None if a == b else path


def artefacts(path):
    doc = load_json(path)
    pairs = (doc.get('derivedIds') or {}).get('pairs') or []
    inforce = (((doc.get('A0_5_delivery') or {}).get('inForce') or {}).get('replayed') or {}).get('sha256')
    return {'replayedIds': [p[1] for p in pairs], 'inForceFileSha256': inforce}


def stage_code(git_dir, code_root, sha):
    """`git archive <sha> src scripts config` extracted once to <code_root>/<sha>, files made read-only."""
    target = os.path.join(code_root, sha)
    marker = os.path.join(target, '.complete')
    if os.path.exists(marker):
        return target
    if os.path.exists(target):
        os.rename(target, f'{target}.incomplete-{stamp()}')  # no deletion
    os.makedirs(target)
    data = git(git_dir, 'archive', sha, 'src', 'scripts', 'config', binary=True)
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        tar.extractall(target, filter='data')
    with open(marker, 'w') as fh:
        fh.write(sha)
    for root, _dirs, files in os.walk(target):
        for name in files:
            os.chmod(os.path.join(root, name), 0o444)
    return target


def static_half(git_dir, base, sha, allowed):
    static = {
        'base': base,
        'lockAndConfigDiff': git(git_dir, 'diff', '--stat', base, sha, '--', 'package-lock.json', 'config').strip(),
        'srcOutsideAllowed': sorted(f for f in git(git_dir, 'diff', '--name-only', base, sha, '--', 'src').split()
                                    if not f.startswith('src/research/') and f not in allowed),
    }
    static['state'] = 'PASS' if not static['lockAndConfigDiff'] and not static['srcOutsideAllowed'] else 'FAIL'
    return static


class Guard:
    """F3: pg_stat_user_tables counters of E before and after every replay."""

    def __init__(self, tables_file, stats_cmd, settle):
        self.on = bool(tables_file and stats_cmd)
        if bool(tables_file) != bool(stats_cmd):
            raise SystemExit('--excluded-tables and --db-stats-cmd go together')
        self.settle = settle
        self.reads = {}
        if not self.on:
            self.tables, self.file_sha, self.cmd = [], None, None
            return
        with open(tables_file) as fh:
            lines = [x.split('#', 1)[0].strip() for x in fh]
        self.tables = sorted({x for x in lines if x})
        self.file, self.file_sha, self.cmd = tables_file, sha256_file(tables_file), json.loads(stats_cmd)

    def snapshot(self):
        res = subprocess.run(self.cmd, capture_output=True, text=True)
        if res.returncode != 0:
            raise Refusal(RC_GUARD_TABLE_MISSING, 'GUARD_STATS_CMD_FAILED', exitCode=res.returncode, stderr=res.stderr[-400:])
        rows = {}
        for line in res.stdout.splitlines():
            parts = line.strip().split('|')
            if len(parts) == 6:
                rows[parts[0]] = parts[1:]
        missing = [t for t in self.tables if t not in rows]
        if missing:
            raise Refusal(RC_GUARD_TABLE_MISSING, 'GUARD_TABLE_MISSING', tables=missing)
        return {t: rows[t] for t in self.tables}

    def check(self):
        if self.on:
            self.snapshot()

    def around(self, fn):
        """Runs fn() between two snapshots; returns (fn result, guard record or None)."""
        if not self.on:
            return fn(), None
        before = self.snapshot()
        result = fn()
        if self.settle:
            time.sleep(self.settle)
        after = self.snapshot()
        as_int = lambda v: int(v) if v != '' else 0  # idx_scan is NULL for a table without indexes: no index scans
        delta = {}
        for t in self.tables:
            d = {f: as_int(a) - as_int(b) for f, b, a in zip(STAT_FIELDS, before[t], after[t]) if as_int(a) != as_int(b)}
            if d:
                delta[t] = d
        return result, {'before': before, 'after': after, 'delta': delta}

    def record(self, entry_, guard_row):
        if guard_row is not None:
            entry_['subsetGuard'] = guard_row
            for t in guard_row['delta']:
                self.reads[t] = self.reads.get(t, 0) + 1
        return bool(guard_row and guard_row['delta'])

    def summary(self):
        if not self.on:
            return {'state': 'NOT_APPLICABLE', 'reason': 'no --excluded-tables / --db-stats-cmd: full restore, set E empty'}
        return {'state': 'READ_EXCLUDED_TABLE' if self.reads else 'CLEAN', 'excludedTablesFile': self.file,
                'excludedTablesSha256': self.file_sha, 'tables': self.tables, 'readTables': sorted(self.reads),
                'fields': list(STAT_FIELDS), 'settleSeconds': self.settle}


class Runner:
    def __init__(self, template, run_dir, rev, guard):
        self.template, self.run_dir, self.rev, self.guard, self.n = template, run_dir, rev, guard, 0

    def __call__(self, role, session, code):
        """-> (report path or None, error or None, guard row or None)."""
        self.n += 1
        out = os.path.join(self.run_dir, f'{self.n:03d}-{role}-{session}')
        os.makedirs(out)
        sub = {'{role}': role, '{session}': session, '{code}': code, '{rev}': self.rev, '{out}': out}
        argv = [sub.get(tok, tok) for tok in self.template]
        res, guard_row = self.guard.around(lambda: subprocess.run(argv, capture_output=True, text=True))
        report = os.path.join(out, f'A0_{session}.json')
        if res.returncode != 0 or not os.path.exists(report):
            return None, f'EXIT_{res.returncode}:{(res.stderr or "")[-400:]}', guard_row
        return report, None, guard_row


def entry(path):
    return {'report': path, 'normalisedSha256': normalised_sha(path), **artefacts(path)}


def write_0444(path, doc):
    tmp = f'{path}.tmp-{os.getpid()}'
    with open(tmp, 'w') as fh:
        json.dump(doc, fh, indent=1, sort_keys=True)
    os.chmod(tmp, 0o444)
    if os.path.exists(path):
        os.rename(path, f'{path}.prev-{stamp()}')  # no deletion
    os.rename(tmp, path)


def parse(argv):
    argv = list(argv)
    mode = argv.pop(0) if argv and argv[0] in ('gate', 'calibrate') else 'gate'
    ap = argparse.ArgumentParser(prog=f'inert170.py {mode}')
    for name in ('--git-dir', '--runtime-engine', '--sessions', '--out-dir', '--code-root', '--replay-cmd', '--db-check-cmd',
                 '--expect-lock', '--db-name', '--db-container', '--db-origin-sha'):
        ap.add_argument(name, required=True)
    ap.add_argument('--excluded-tables')
    ap.add_argument('--db-stats-cmd')
    ap.add_argument('--stats-settle-seconds', type=float, default=2.0)
    if mode == 'gate':
        ap.add_argument('--static-base', required=True)
        ap.add_argument('--sha', required=True)
        ap.add_argument('--label', default='q0')
        ap.add_argument('--extra-src', default='')
    else:
        ap.add_argument('--baseline-dir', required=True)
        ap.add_argument('--baseline-sums', required=True)
        ap.add_argument('--baseline-sums-sha', required=True)
    a = ap.parse_args(argv)
    a.mode = mode
    return a


def sessions_of(spec):
    if spec.endswith('.json'):
        return [r['session'] for r in load_json(spec)['sessions']]
    return [s for s in spec.split(',') if s]


def check_db(a):
    check = subprocess.run(json.loads(a.db_check_cmd), capture_output=True, text=True)
    if check.returncode != 0 or check.stdout.strip() != 'on':
        raise Refusal(RC_DB_NOT_READ_ONLY, 'DB_NOT_READ_ONLY', defaultTransactionReadOnly=check.stdout.strip(), exitCode=check.returncode)


def check_locks(a, shas):
    locks = {name: lock_sha(a.git_dir, sha) for name, sha in shas.items()}
    if any(v != a.expect_lock for v in locks.values()):
        raise Refusal(RC_LOCK_MISMATCH, 'LOCK_SHA_MISMATCH', locks=locks, expected=a.expect_lock)
    return locks


def verify_baseline(a, sessions):
    """Sums file sha, every listed file's sha, and one listed file per session (RULING_1 F2: af64169f)."""
    if sha256_file(a.baseline_sums) != a.baseline_sums_sha:
        raise Refusal(RC_BASELINE_MISMATCH, 'BASELINE_SUMS_SHA_MISMATCH', expected=a.baseline_sums_sha, file=a.baseline_sums)
    listed = {}
    with open(a.baseline_sums) as fh:
        for line in fh:
            if line.strip():
                digest, rel = line.rstrip('\n').split(None, 1)
                listed[rel.strip()] = digest
    bad = [rel for rel, digest in listed.items()
           if not os.path.exists(os.path.join(a.baseline_dir, rel)) or sha256_file(os.path.join(a.baseline_dir, rel)) != digest]
    if bad:
        raise Refusal(RC_BASELINE_MISMATCH, 'BASELINE_FILE_SHA_MISMATCH', files=sorted(bad))
    files = {s: f'a0/runs/{s}.engine.A0_{s}.json' for s in sessions}
    unlisted = [rel for rel in files.values() if rel not in listed]
    if unlisted:
        raise Refusal(RC_BASELINE_MISMATCH, 'BASELINE_SESSION_NOT_LISTED', files=unlisted)
    return {s: {'file': rel, 'sha256': listed[rel]} for s, rel in files.items()}


def replay_db(a):
    return {'name': a.db_name, 'container': a.db_container, 'originSha256': a.db_origin_sha, 'defaultTransactionReadOnly': 'on'}


def run_gate(a, guard):
    engine = git(a.git_dir, 'rev-parse', a.runtime_engine).strip()
    base = git(a.git_dir, 'rev-parse', a.static_base).strip()
    sha = git(a.git_dir, 'rev-parse', a.sha).strip()
    locks = check_locks(a, {'runtimeEngine': engine, 'staticBase': base, 'branch': sha})
    check_db(a)
    guard.check()
    os.makedirs(a.out_dir, exist_ok=True)
    name = f'{a.label}_{sha[:12]}.LINUX.json'
    allowed = THIRTEEN | {x for x in a.extra_src.split(',') if x}
    static = static_half(a.git_dir, base, sha, allowed)
    sessions = sessions_of(a.sessions)
    code_i, code_ii = stage_code(a.git_dir, a.code_root, engine), stage_code(a.git_dir, a.code_root, sha)
    started = now().isoformat(timespec='seconds')
    run = Runner(json.loads(a.replay_cmd), os.path.join(a.out_dir, 'runs', f'{a.label}_{sha[:12]}_{stamp()}'), engine, guard)
    rows = {}
    for session in sessions:
        row, invalid = {}, False
        i_path, err, g = run('i', session, code_i)
        invalid |= guard.record(row.setdefault('iRun', {}), g)
        ii_path, err2 = None, None
        if not err:
            ii_path, err2, g = run('ii', session, code_ii)
            invalid |= guard.record(row.setdefault('iiRun', {}), g)
        if err or err2:
            row.update({'verdict': 'INVALID_SUBSET' if invalid else 'NOT_RUN', 'error': err or err2})
        else:
            row.update({'i': entry(i_path), 'ii': entry(ii_path)})
            if row['i']['normalisedSha256'] == row['ii']['normalisedSha256']:
                row['verdict'] = 'IDENTICAL'
            else:
                fresh, err, g = run('i', session, code_i)
                invalid |= guard.record(row.setdefault('iFreshRun', {}), g)
                if fresh:
                    row['iFresh'] = entry(fresh)
                    row['verdict'] = 'IDENTICAL_AFTER_FRESH_I' if row['iFresh']['normalisedSha256'] == row['ii']['normalisedSha256'] else 'DIFFERENT'
                else:
                    row['verdict'], row['error'] = 'DIFFERENT_I_NOT_RERUN', err
            if invalid:
                row['verdictBeforeGuard'], row['verdict'] = row['verdict'], 'INVALID_SUBSET'
        rows[session] = row
        print(json.dumps({'session': session, 'verdict': row['verdict']}), flush=True)
    verdicts = [rows[s]['verdict'] for s in sessions]
    if static['state'] == 'FAIL':
        result = 'INERTNESS_FAIL'
    elif 'INVALID_SUBSET' in verdicts:
        result = 'INCOMPLETE_SUBSET'
    elif 'DIFFERENT' in verdicts:
        result = 'INERTNESS_FAIL'
    elif sessions and all(v in CONFIRMED for v in verdicts):
        result = 'INERTNESS_PASS'
    else:
        result = 'INCOMPLETE'  # NOT_RUN or DIFFERENT_I_NOT_RERUN (F4: the cause cannot be attributed to the code)
    gate = {'schemaVersion': SCHEMA, 'host': 'LINUX', 'mode': 'gate', 'label': a.label,
            'codeShas': {'runtimeEngine': engine, 'staticBase': base, 'branch': sha}, 'buildRevision': engine,
            'packageLockSha256': locks, 'replayDb': replay_db(a), 'subsetGuard': guard.summary(), 'static': static,
            'sessions': rows, 'result': result, 'startedAt': started, 'writtenAt': now().isoformat(timespec='seconds')}
    write_0444(os.path.join(a.out_dir, f'INERTNESS_{name}'), gate)
    write_0444(os.path.join(a.out_dir, f'RELEASE_BOUNDARY_{name}'),
               {'schemaVersion': 'ASHARE_V6_Q0_RELEASE_BOUNDARY_LINUX_V1', 'host': 'LINUX', 'label': a.label, 'branch': sha,
                'before': 0, 'during': 0, 'dbOriginSha256': a.db_origin_sha, 'replayDb': replay_db(a),
                'basis': 'recorded fact: a DB copy cannot receive a production release during the run',
                'window': {'startedAt': started, 'endedAt': gate['writtenAt']}})
    print(json.dumps({'result': result, 'static': static['state'], 'gateFile': os.path.join(a.out_dir, f'INERTNESS_{name}')}))
    return {'INERTNESS_PASS': RC_PASS, 'INERTNESS_FAIL': RC_FAIL, 'INCOMPLETE_SUBSET': RC_INCOMPLETE_SUBSET}.get(result, RC_INCOMPLETE)


def run_calibrate(a, guard):
    engine = git(a.git_dir, 'rev-parse', a.runtime_engine).strip()
    sessions = sessions_of(a.sessions)
    baseline = verify_baseline(a, sessions)
    locks = check_locks(a, {'runtimeEngine': engine})
    check_db(a)
    guard.check()
    os.makedirs(a.out_dir, exist_ok=True)
    code_i = stage_code(a.git_dir, a.code_root, engine)
    started = now().isoformat(timespec='seconds')
    run = Runner(json.loads(a.replay_cmd), os.path.join(a.out_dir, 'runs', f'c1_{engine[:12]}_{stamp()}'), engine, guard)
    rows, stopped = {}, None
    for session in sessions:
        if stopped:
            rows[session] = {'verdict': 'NOT_RUN', 'reason': f'STOPPED_AFTER_DIFFERENT:{stopped}'}
            continue
        row = {'baseline': {**baseline[session], 'normalisedSha256': normalised_sha(os.path.join(a.baseline_dir, baseline[session]['file']))}}
        i_path, err, g = run('i', session, code_i)
        invalid = guard.record(row.setdefault('iRun', {}), g)
        if err:
            row.update({'verdict': 'INVALID_SUBSET' if invalid else 'NOT_RUN', 'error': err})
        else:
            row['i'] = entry(i_path)
            if row['i']['normalisedSha256'] == row['baseline']['normalisedSha256']:
                row['verdict'] = 'IDENTICAL'
            else:
                row['verdict'] = 'DIFFERENT'
                row['firstDifferingPath'] = first_diff(normalised_doc(os.path.join(a.baseline_dir, baseline[session]['file'])),
                                                       normalised_doc(i_path))
            if invalid:
                row['verdictBeforeGuard'], row['verdict'] = row['verdict'], 'INVALID_SUBSET'
            elif row['verdict'] == 'DIFFERENT':
                stopped = session
        rows[session] = row
        print(json.dumps({'session': session, 'verdict': row['verdict']}), flush=True)
    verdicts = [rows[s]['verdict'] for s in sessions]
    result = ('INCOMPLETE_SUBSET' if 'INVALID_SUBSET' in verdicts else 'C1_FAIL' if 'DIFFERENT' in verdicts
              else 'C1_PASS' if sessions and all(v == 'IDENTICAL' for v in verdicts) else 'INCOMPLETE')
    doc = {'schemaVersion': C1_SCHEMA, 'host': 'LINUX', 'mode': 'calibrate', 'codeShas': {'runtimeEngine': engine},
           'buildRevision': engine, 'packageLockSha256': locks, 'replayDb': replay_db(a), 'subsetGuard': guard.summary(),
           'baseline': {'dir': a.baseline_dir, 'sumsFile': a.baseline_sums, 'sumsSha256': a.baseline_sums_sha},
           'normalised': list(VOLATILE), 'sessions': rows, 'result': result, 'startedAt': started,
           'writtenAt': now().isoformat(timespec='seconds')}
    path = os.path.join(a.out_dir, 'CALIBRATION_C1.LINUX.json')
    write_0444(path, doc)
    print(json.dumps({'result': result, 'file': path}))
    return {'C1_PASS': RC_PASS, 'C1_FAIL': RC_FAIL, 'INCOMPLETE_SUBSET': RC_INCOMPLETE_SUBSET}.get(result, RC_INCOMPLETE)


def main(argv=None):
    a = parse(argv if argv is not None else sys.argv[1:])
    try:
        guard = Guard(a.excluded_tables, a.db_stats_cmd, a.stats_settle_seconds)
        return run_gate(a, guard) if a.mode == 'gate' else run_calibrate(a, guard)
    except Refusal as refusal:
        print(json.dumps({'refused': refusal.code, **refusal.detail}))
        return refusal.rc


if __name__ == '__main__':
    sys.exit(main())
