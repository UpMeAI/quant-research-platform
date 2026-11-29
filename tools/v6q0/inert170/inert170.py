#!/usr/bin/env python3
"""#170 P1: the G_INERT inertness gate, Linux port (BRIEF 1d4820c1; Mac source tools/inertness.py 0d907aba). Python 3.12 stdlib.

Same two halves and the same gate-file schema as the Mac inertness.py (codeShas, label, result, schemaVersion, sessions, static,
writtenAt), plus `host: "LINUX"` and `replayDb` (the replay DB copy's name, container and origin dump sha256).

  static half   git diff <engine> <sha> -- package-lock.json config  must be empty;
                git diff --name-only <engine> <sha> -- src           only src/research/** + THIRTEEN + --extra-src.
  runtime half  per session: (i) the engine's `git archive src scripts config`, (ii) the arm's, each staged read-only and replayed
                through --replay-cmd (in production a wrapper around scripts/ops/replay-container.js on image ashare-v6-main:9c0db655,
                ASHARE_BUILD_REVISION = the engine sha for both, as on the Mac, so content ids compare byte for byte).
                (i) and (ii) are run fresh on Linux. If (ii) differs from (i), (i) is rerun at once:
                IDENTICAL | IDENTICAL_AFTER_FRESH_I | DIFFERENT. Only `replayedAt` is normalised, as on the Mac.

Refusals, before any replay and before any gate file is written:
  rc 64 LOCK_SHA_MISMATCH   package-lock.json sha256 of the engine or the arm differs from --expect-lock;
  rc 65 DB_NOT_READ_ONLY    --db-check-cmd (run as the replay session would connect) does not print exactly `on`
                            for default_transaction_read_only.
Other rcs: 0 INERTNESS_PASS, 2 INERTNESS_FAIL, 3 INCOMPLETE (a replay did not produce its report).

Outputs (in --out-dir): INERTNESS_<label>_<sha12>.LINUX.json and RELEASE_BOUNDARY_<label>_<sha12>.LINUX.json, both 0444.
RELEASE_BOUNDARY is a recorded fact, not a check: a DB copy cannot receive a production release during the run, so
before = during = 0, with the copy's origin dump sha256.

  inert170.py --git-dir V6_GIT --engine SHA --sha ARM --label s3ph [--extra-src a,b] --sessions S1,S2|plan.json
              --out-dir DIR --code-root DIR --replay-cmd '[..., "{role}", "{session}", "{code}", "{rev}", "{out}"]'
              --db-check-cmd '[...]' --expect-lock SHA256 --db-name N --db-container C --db-origin-sha SHA256
The replay command must write {out}/A0_{session}.json.
"""
import argparse, hashlib, io, json, os, subprocess, sys, tarfile
from datetime import datetime, timezone

SCHEMA = 'ASHARE_V6_Q0_INERTNESS_GATE_V1'
THIRTEEN = {
    'src/core-pools/core-pool-repository.js', 'src/data-runtime/feature-stock-type-repository.js', 'src/stock-book/five-stage/industry-capacity.js',
    'src/stock-book/five-stage/mainline-ranking.js', 'src/stock-book/five-stage/paper-simulator.js', 'src/stock-book/five-stage/shortlist.js',
    'src/timing/kline/rules.js',
    'src/alpha/compounder/v3/financial-production.js', 'src/core-pools/core-pool-producer.js', 'src/kernel/config/effective-registry.js',
    'src/kernel/config/policy-lock.js', 'src/kernel/config/research-configuration.js', 'src/stock-book/five-stage/shadow-runtime.js',
}
VOLATILE = ('replayedAt',)
RC_PASS, RC_FAIL, RC_INCOMPLETE, RC_LOCK_MISMATCH, RC_DB_NOT_READ_ONLY = 0, 2, 3, 64, 65


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def git(git_dir, *args, binary=False):
    res = subprocess.run(['git', '-C', git_dir, *args], capture_output=True, check=True)
    return res.stdout if binary else res.stdout.decode()


def lock_sha(git_dir, sha):
    return sha256_bytes(git(git_dir, 'show', f'{sha}:package-lock.json', binary=True))


def normalised_sha(path):
    with open(path) as fh:
        doc = json.load(fh)
    for key in VOLATILE:
        doc.pop(key, None)
    return sha256_bytes(json.dumps(doc, sort_keys=True, separators=(',', ':')).encode())


def artefacts(path):
    with open(path) as fh:
        doc = json.load(fh)
    pairs = (doc.get('derivedIds') or {}).get('pairs') or []
    inforce = (((doc.get('A0_5_delivery') or {}).get('inForce') or {}).get('replayed') or {}).get('sha256')
    return {'replayedIds': [p[1] for p in pairs], 'inForceFileSha256': inforce}


def stage_code(git_dir, code_root, sha):
    """`git archive <sha> src scripts config` extracted once to <code_root>/<sha>, made read-only."""
    target = os.path.join(code_root, sha)
    marker = os.path.join(target, '.complete')
    if os.path.exists(marker):
        return target
    if os.path.exists(target):
        os.rename(target, f'{target}.incomplete-{datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f")}')  # no deletion
    os.makedirs(target)
    data = git(git_dir, 'archive', sha, 'src', 'scripts', 'config', binary=True)
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        tar.extractall(target, filter='data')
    with open(marker, 'w') as fh:
        fh.write(sha)
    for root, dirs, files in os.walk(target):
        for name in files:
            os.chmod(os.path.join(root, name), 0o444)
    return target


def static_half(git_dir, engine, sha, allowed):
    static = {
        'lockAndConfigDiff': git(git_dir, 'diff', '--stat', engine, sha, '--', 'package-lock.json', 'config').strip(),
        'srcOutsideAllowed': sorted(f for f in git(git_dir, 'diff', '--name-only', engine, sha, '--', 'src').split()
                                    if not f.startswith('src/research/') and f not in allowed),
    }
    static['state'] = 'PASS' if not static['lockAndConfigDiff'] and not static['srcOutsideAllowed'] else 'FAIL'
    return static


class Runner:
    def __init__(self, template, out_dir, rev):
        self.template, self.out_dir, self.rev, self.n = template, out_dir, rev, 0

    def __call__(self, role, session, code):
        self.n += 1
        out = os.path.join(self.out_dir, f'{self.n:03d}-{role}-{session}')
        os.makedirs(out)
        sub = {'{role}': role, '{session}': session, '{code}': code, '{rev}': self.rev, '{out}': out}
        argv = [sub.get(tok, tok) for tok in self.template]
        res = subprocess.run(argv, capture_output=True, text=True)
        report = os.path.join(out, f'A0_{session}.json')
        if res.returncode != 0 or not os.path.exists(report):
            return None, f'EXIT_{res.returncode}:{(res.stderr or "")[-400:]}'
        return report, None


def entry(path):
    return {'report': path, 'normalisedSha256': normalised_sha(path), **artefacts(path)}


def write_0444(path, doc):
    tmp = f'{path}.tmp-{os.getpid()}'
    with open(tmp, 'w') as fh:
        json.dump(doc, fh, indent=1, sort_keys=True)
    os.chmod(tmp, 0o444)
    if os.path.exists(path):
        os.rename(path, f'{path}.prev-{datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f")}')  # no deletion
    os.rename(tmp, path)


def parse(argv):
    ap = argparse.ArgumentParser()
    for name in ('--git-dir', '--engine', '--sha', '--sessions', '--out-dir', '--code-root', '--replay-cmd', '--db-check-cmd',
                 '--expect-lock', '--db-name', '--db-container', '--db-origin-sha'):
        ap.add_argument(name, required=True)
    ap.add_argument('--label', default='q0')
    ap.add_argument('--extra-src', default='')
    return ap.parse_args(argv)


def sessions_of(spec):
    if spec.endswith('.json'):
        with open(spec) as fh:
            return [r['session'] for r in json.load(fh)['sessions']]
    return [s for s in spec.split(',') if s]


def main(argv=None):
    a = parse(argv if argv is not None else sys.argv[1:])
    engine = git(a.git_dir, 'rev-parse', a.engine).strip()
    sha = git(a.git_dir, 'rev-parse', a.sha).strip()
    locks = {'engine': lock_sha(a.git_dir, engine), 'branch': lock_sha(a.git_dir, sha), 'expected': a.expect_lock}
    if not (locks['engine'] == locks['branch'] == a.expect_lock):
        print(json.dumps({'refused': 'LOCK_SHA_MISMATCH', 'locks': locks}))
        return RC_LOCK_MISMATCH
    check = subprocess.run(json.loads(a.db_check_cmd), capture_output=True, text=True)
    if check.returncode != 0 or check.stdout.strip() != 'on':
        print(json.dumps({'refused': 'DB_NOT_READ_ONLY', 'defaultTransactionReadOnly': check.stdout.strip(), 'rc': check.returncode}))
        return RC_DB_NOT_READ_ONLY

    os.makedirs(a.out_dir, exist_ok=True)
    base = f'{a.label}_{sha[:12]}.LINUX.json'
    gate_file = os.path.join(a.out_dir, f'INERTNESS_{base}')
    boundary_file = os.path.join(a.out_dir, f'RELEASE_BOUNDARY_{base}')
    allowed = THIRTEEN | {x for x in a.extra_src.split(',') if x}
    static = static_half(a.git_dir, engine, sha, allowed)
    sessions = sessions_of(a.sessions)
    code_i, code_ii = stage_code(a.git_dir, a.code_root, engine), stage_code(a.git_dir, a.code_root, sha)
    started = datetime.now(timezone.utc).isoformat(timespec='seconds')
    run_dir = os.path.join(a.out_dir, 'runs', f'{a.label}_{sha[:12]}_{datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f")}')
    run = Runner(json.loads(a.replay_cmd), run_dir, engine)
    rows = {}
    for session in sessions:
        i_path, err = run('i', session, code_i)
        ii_path, err2 = (None, None) if err else run('ii', session, code_ii)
        if err or err2:
            rows[session] = {'verdict': 'NOT_RUN', 'error': err or err2}
            continue
        row = {'i': entry(i_path), 'ii': entry(ii_path)}
        if row['i']['normalisedSha256'] == row['ii']['normalisedSha256']:
            row['verdict'] = 'IDENTICAL'
        else:
            fresh, err = run('i', session, code_i)
            if fresh:
                row['iFresh'] = entry(fresh)
                row['verdict'] = 'IDENTICAL_AFTER_FRESH_I' if row['iFresh']['normalisedSha256'] == row['ii']['normalisedSha256'] else 'DIFFERENT'
            else:
                row['verdict'], row['error'] = 'DIFFERENT_I_NOT_RERUN', err
        rows[session] = row
        print(json.dumps({'session': session, 'verdict': row['verdict']}), flush=True)
    verdicts = [rows[s]['verdict'] for s in sessions]
    done = all(v != 'NOT_RUN' for v in verdicts)
    result = ('INERTNESS_FAIL' if static['state'] == 'FAIL' or any(v.startswith('DIFFERENT') for v in verdicts)
              else 'INERTNESS_PASS' if done and sessions else 'INCOMPLETE')
    replay_db = {'name': a.db_name, 'container': a.db_container, 'originSha256': a.db_origin_sha,
                 'defaultTransactionReadOnly': 'on'}
    gate = {'schemaVersion': SCHEMA, 'host': 'LINUX', 'label': a.label, 'codeShas': {'engine': engine, 'branch': sha},
            'buildRevision': engine, 'packageLockSha256': locks['engine'], 'replayDb': replay_db, 'static': static,
            'sessions': rows, 'result': result, 'startedAt': started,
            'writtenAt': datetime.now(timezone.utc).isoformat(timespec='seconds')}
    write_0444(gate_file, gate)
    write_0444(boundary_file, {'schemaVersion': 'ASHARE_V6_Q0_RELEASE_BOUNDARY_LINUX_V1', 'host': 'LINUX', 'label': a.label,
                               'branch': sha, 'before': 0, 'during': 0, 'dbOriginSha256': a.db_origin_sha, 'replayDb': replay_db,
                               'basis': 'recorded fact: a DB copy cannot receive a production release during the run',
                               'window': {'startedAt': started, 'endedAt': gate['writtenAt']}})
    print(json.dumps({'result': result, 'static': static['state'], 'gateFile': gate_file}))
    return RC_PASS if result == 'INERTNESS_PASS' else RC_FAIL if result == 'INERTNESS_FAIL' else RC_INCOMPLETE


if __name__ == '__main__':
    sys.exit(main())
