#!/usr/bin/env python3
"""#170 P1 red-first tests for the G_INERT Linux port (Python 3.12 stdlib, Linux only). RULING_1 39adcced R5 F1-F4.

A synthetic V6-like git repo and a fake replay command stand in for the real engine: the fake replay reads
src/research/mark.json from the mounted code and writes A0_<session>.json with a fresh replayedAt. A fake stats command
prints pg_stat_user_tables-shaped lines from a JSON file the fake replay bumps when told to "read" a table.
Run: python3 -X dev -W error -m unittest -v test_inert170   (from this directory, on Linux)
"""
import hashlib, json, os, shutil, stat, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import inert170  # noqa: E402

FAKE_REPLAY = r'''
import json, os, sys, datetime
role, session, code, rev, out = sys.argv[1:6]
with open(os.path.join(code, 'src/research/mark.json')) as fh:
    marks = json.load(fh)
value = marks.get(session, 'base')
state = os.environ.get('FAKE_STATE_DIR')
calls = 0
if state:
    counter = os.path.join(state, 'calls-%s-%s' % (role, session))
    calls = int(open(counter).read()) + 1 if os.path.exists(counter) else 1
    with open(counter, 'w') as fh:
        fh.write(str(calls))
flaky = os.environ.get('FAKE_FLAKY_DIR')
if flaky and role == 'i':
    f = os.path.join(flaky, session)
    if os.path.exists(f):            # first (i) of a flaky session differs once, then never again
        os.rename(f, f + '.used')
        value = 'flaky'
if os.environ.get('FAKE_I_FAIL_ON') == '%s:%d' % (session, calls) and role == 'i':
    sys.exit(7)
reads = os.environ.get('FAKE_READS', '')       # "session:schema.table,..." bumps seq_scan of that table
stats = os.environ.get('FAKE_STATS_FILE')
for item in [x for x in reads.split(',') if x]:
    s, table = item.split(':', 1)
    if s == session and stats:
        with open(stats) as fh:
            doc = json.load(fh)
        doc[table][0] += 1
        with open(stats, 'w') as fh:
            json.dump(doc, fh)
os.makedirs(out, exist_ok=True)
doc = {'session': session, 'value': value, 'buildRevision': rev,
       'replayedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
       'derivedIds': {'pairs': [['rec', 'id-' + value]]}}
with open(os.path.join(out, 'A0_%s.json' % session), 'w') as fh:
    json.dump(doc, fh)
'''

FAKE_STATS = r'''
import json, os, sys
with open(os.environ['FAKE_STATS_FILE']) as fh:
    doc = json.load(fh)
for table, (seq, idx, ins, upd, dele) in sorted(doc.items()):
    print('%s|%s|%s|%s|%s|%s' % (table, seq, '' if idx is None else idx, ins, upd, dele))
'''

SESSIONS = ['2026-10-08', '2026-10-09']


def load_json(p):
    with open(p) as fh:
        return json.load(fh)


def dump_json(doc, p):
    with open(p, 'w') as fh:
        json.dump(doc, fh)


def write_text(p, text, mode=None):
    with open(p, 'w') as fh:
        fh.write(text)
    if mode:
        os.chmod(p, mode)


def sh(cwd, *args):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class Fixture:
    def __init__(self, root):
        self.root = root
        self.repo = os.path.join(root, 'v6')
        for d in ('src/research', 'scripts', 'config'):
            os.makedirs(os.path.join(self.repo, d))
        sh(self.repo, 'git', 'init', '-q')
        sh(self.repo, 'git', 'config', 'user.email', 't@example.invalid')
        sh(self.repo, 'git', 'config', 'user.name', 't')
        self.write('package-lock.json', '{"lock":1}\n')
        self.write('src/research/mark.json', json.dumps({}))
        self.write('src/a.js', 'a\n')
        self.write('src/b.js', 'b\n')
        self.write('scripts/s.js', 's\n')
        self.write('config/c.json', '{}\n')
        self.engine = self.commit('engine')              # plays 9c0db655
        self.fake = os.path.join(root, 'fake_replay.py')
        write_text(self.fake, FAKE_REPLAY)
        self.fake_stats = os.path.join(root, 'fake_stats.py')
        write_text(self.fake_stats, FAKE_STATS)
        self.db_on = os.path.join(root, 'db_on.sh')
        self.db_off = os.path.join(root, 'db_off.sh')
        write_text(self.db_on, '#!/bin/sh\necho on\n', 0o755)
        write_text(self.db_off, '#!/bin/sh\necho off\n', 0o755)
        self.out = os.path.join(root, 'out')
        self.lock = inert170.sha256_bytes(b'{"lock":1}\n')
        self.stats_file = os.path.join(root, 'stats.json')
        dump_json({'public.big': [0, None, 0, 0, 0], 'public.other': [5, 3, 0, 0, 0], 'public.used': [9, 9, 0, 0, 0]}, self.stats_file)
        os.environ['FAKE_STATS_FILE'] = self.stats_file
        self.excluded = os.path.join(root, 'E.txt')
        write_text(self.excluded, 'public.big\npublic.other\n')

    def write(self, rel, text):
        p = os.path.join(self.repo, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        write_text(p, text)

    def commit(self, msg):
        sh(self.repo, 'git', 'add', '-A')
        sh(self.repo, 'git', 'commit', '-q', '-m', msg)
        return sh(self.repo, 'git', 'rev-parse', 'HEAD')

    def branch_from(self, base, name):
        sh(self.repo, 'git', 'checkout', '-q', '-B', name, base)

    def common(self, db_check=None, expect_lock=None):
        return ['--git-dir', self.repo, '--sessions', ','.join(SESSIONS), '--out-dir', self.out,
                '--code-root', os.path.join(self.root, 'code'),
                '--replay-cmd', json.dumps([sys.executable, '-I', self.fake, '{role}', '{session}', '{code}', '{rev}', '{out}']),
                '--db-check-cmd', json.dumps([db_check or self.db_on]), '--expect-lock', expect_lock or self.lock,
                '--db-name', 'synthetic', '--db-container', 'q170-synthetic', '--db-origin-sha', 'f' * 64,
                '--stats-settle-seconds', '0']

    def guard(self):
        return ['--excluded-tables', self.excluded, '--db-stats-cmd', json.dumps([sys.executable, '-I', self.fake_stats])]

    def argv(self, arm, static_base=None, db_check=None, expect_lock=None, extra=()):
        return ['gate', '--runtime-engine', self.engine, '--static-base', static_base or self.engine, '--sha', arm, '--label', 't',
                *self.common(db_check, expect_lock), *extra]


class Base(unittest.TestCase):
    ENV = ('FAKE_FLAKY_DIR', 'FAKE_STATE_DIR', 'FAKE_I_FAIL_ON', 'FAKE_READS', 'FAKE_STATS_FILE')

    def setUp(self):
        for k in self.ENV:
            os.environ.pop(k, None)
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ.get('TMPDIR'))
        self.f = Fixture(self.tmp.name)
        self.state = os.path.join(self.tmp.name, 'state')
        os.makedirs(self.state)
        os.environ['FAKE_STATE_DIR'] = self.state

    def tearDown(self):
        for k in self.ENV:
            os.environ.pop(k, None)
        self.tmp.cleanup()

    def gate_path(self, arm):
        return os.path.join(self.f.out, 'INERTNESS_t_%s.LINUX.json' % arm[:12])

    def gate(self, arm):
        return load_json(self.gate_path(arm))

    def inert_arm(self, base=None, name='arm-inert'):
        self.f.branch_from(base or self.f.engine, name)
        self.f.write('src/research/new.js', 'research only %s\n' % name)
        return self.f.commit('inert arm ' + name)


class GateTests(Base):
    def test_two_session_identical_pass_and_schema(self):
        arm = self.inert_arm()
        self.assertEqual(inert170.main(self.f.argv(arm)), 0)
        g = self.gate(arm)
        for key in ('codeShas', 'label', 'result', 'schemaVersion', 'sessions', 'static', 'writtenAt', 'host', 'replayDb', 'subsetGuard'):
            self.assertIn(key, g)
        self.assertEqual(g['host'], 'LINUX')
        self.assertEqual(g['result'], 'INERTNESS_PASS')
        self.assertEqual(g['static']['state'], 'PASS')
        self.assertEqual(sorted(g['sessions']), SESSIONS)
        self.assertEqual({r['verdict'] for r in g['sessions'].values()}, {'IDENTICAL'})
        self.assertEqual(g['replayDb']['originSha256'], 'f' * 64)
        self.assertEqual(g['subsetGuard']['state'], 'NOT_APPLICABLE')
        self.assertEqual(stat.S_IMODE(os.stat(self.gate_path(arm)).st_mode), 0o444)
        rb = load_json(os.path.join(self.f.out, 'RELEASE_BOUNDARY_t_%s.LINUX.json' % arm[:12]))
        self.assertEqual((rb['before'], rb['during'], rb['dbOriginSha256']), (0, 0, 'f' * 64))

    def test_f1_runtime_engine_and_static_base_split(self):
        # k2v shape: static base (4792694d) = runtime engine (9c0db655) + one src file outside the allowed set
        self.f.branch_from(self.f.engine, "k2base")
        self.f.write('src/b.js', 'b changed by the static base\n')
        k2base = self.f.commit('static base (4792694d-like)')
        arm = self.inert_arm(base=k2base, name='arm-k2v')
        self.assertEqual(inert170.main(self.f.argv(arm, static_base=k2base)), 0)
        g = self.gate(arm)
        self.assertEqual(g['codeShas'], {'runtimeEngine': self.f.engine, 'staticBase': k2base, 'branch': arm})
        self.assertEqual(g['static']['state'], 'PASS')
        self.assertEqual(g['buildRevision'], self.f.engine)
        report = load_json(g['sessions'][SESSIONS[0]]['i']['report'])
        self.assertEqual(report['buildRevision'], self.f.engine)          # (i) and its label are the runtime engine
        # the same arm against the runtime engine as static base: src/b.js is outside the allowed set
        self.assertEqual(inert170.main(self.f.argv(arm, static_base=self.f.engine)), 2)
        g = self.gate(arm)
        self.assertEqual(g['static']['srcOutsideAllowed'], ['src/b.js'])

    def test_differing_session_fails(self):
        self.f.branch_from(self.f.engine, 'arm-diff')
        self.f.write('src/research/mark.json', json.dumps({'2026-10-09': 'changed'}))
        arm = self.f.commit('differing arm')
        self.assertEqual(inert170.main(self.f.argv(arm)), 2)
        g = self.gate(arm)
        self.assertEqual(g['result'], 'INERTNESS_FAIL')
        self.assertEqual(g['sessions']['2026-10-08']['verdict'], 'IDENTICAL')
        self.assertEqual(g['sessions']['2026-10-09']['verdict'], 'DIFFERENT')
        self.assertIn('iFresh', g['sessions']['2026-10-09'])

    def test_f4_different_i_not_rerun_is_incomplete(self):
        self.f.branch_from(self.f.engine, 'arm-diff2')
        self.f.write('src/research/mark.json', json.dumps({'2026-10-09': 'changed'}))
        arm = self.f.commit('differing arm, fresh (i) fails')
        os.environ['FAKE_I_FAIL_ON'] = '2026-10-09:2'
        self.assertEqual(inert170.main(self.f.argv(arm)), 3)
        g = self.gate(arm)
        self.assertEqual(g['sessions']['2026-10-09']['verdict'], 'DIFFERENT_I_NOT_RERUN')
        self.assertEqual(g['result'], 'INCOMPLETE')

    def test_fresh_i_rerun_path(self):
        arm = self.inert_arm()
        flaky = os.path.join(self.tmp.name, 'flaky')
        os.makedirs(flaky)
        write_text(os.path.join(flaky, '2026-10-09'), '')
        os.environ['FAKE_FLAKY_DIR'] = flaky
        self.assertEqual(inert170.main(self.f.argv(arm)), 0)
        g = self.gate(arm)
        row = g['sessions']['2026-10-09']
        self.assertEqual(row['verdict'], 'IDENTICAL_AFTER_FRESH_I')
        self.assertNotEqual(row['i']['normalisedSha256'], row['ii']['normalisedSha256'])
        self.assertEqual(row['iFresh']['normalisedSha256'], row['ii']['normalisedSha256'])
        self.assertEqual(g['result'], 'INERTNESS_PASS')

    def test_replayedAt_only_is_normalised(self):
        a = os.path.join(self.tmp.name, 'a.json'); b = os.path.join(self.tmp.name, 'b.json')
        dump_json({'x': 1, 'replayedAt': 'A'}, a); dump_json({'x': 1, 'replayedAt': 'B'}, b)
        self.assertEqual(inert170.normalised_sha(a), inert170.normalised_sha(b))
        dump_json({'x': 1, 'replayedAt': 'B', 'recordedAt': 'C'}, b)
        self.assertNotEqual(inert170.normalised_sha(a), inert170.normalised_sha(b))

    def test_refuses_writable_db(self):
        arm = self.inert_arm()
        self.assertEqual(inert170.main(self.f.argv(arm, db_check=self.f.db_off)), inert170.RC_DB_NOT_READ_ONLY)
        self.assertFalse(os.path.exists(self.gate_path(arm)))
        self.assertFalse(os.path.exists(os.path.join(self.f.out, 'runs')))

    def test_refuses_lock_mismatch(self):
        self.f.branch_from(self.f.engine, 'arm-lock')
        self.f.write('package-lock.json', '{"lock":2}\n')
        arm = self.f.commit('lock change')
        self.assertEqual(inert170.main(self.f.argv(arm)), inert170.RC_LOCK_MISMATCH)
        self.assertFalse(os.path.exists(os.path.join(self.f.out, 'runs')))
        arm2 = self.inert_arm()
        self.assertEqual(inert170.main(self.f.argv(arm2, expect_lock='0' * 64)), inert170.RC_LOCK_MISMATCH)

    def test_static_fail_outside_allowed(self):
        self.f.branch_from(self.f.engine, 'arm-static')
        self.f.write('src/a.js', 'changed\n')
        arm = self.f.commit('src outside research')
        self.assertEqual(inert170.main(self.f.argv(arm)), 2)
        g = self.gate(arm)
        self.assertEqual(g['static']['state'], 'FAIL')
        self.assertEqual(g['static']['srcOutsideAllowed'], ['src/a.js'])
        self.f.branch_from(self.f.engine, 'arm-static-extra')
        self.f.write('src/a.js', 'changed\n')
        arm2 = self.f.commit('allowed by extra-src')
        self.assertEqual(inert170.main(self.f.argv(arm2, extra=['--extra-src', 'src/a.js'])), 0)


class GuardTests(Base):
    """F3 (RULING_1 R3): snapshots of pg_stat_user_tables for E before and after every replay."""

    def test_guard_clean_behaves_normally(self):
        arm = self.inert_arm()
        os.environ['FAKE_READS'] = '2026-10-09:public.used'          # a read on a table NOT in E is fine
        self.assertEqual(inert170.main(self.f.argv(arm, extra=self.f.guard())), 0)
        g = self.gate(arm)
        self.assertEqual(g['result'], 'INERTNESS_PASS')
        self.assertEqual(g['subsetGuard']['state'], 'CLEAN')
        with open(self.f.excluded, 'rb') as fh:
            self.assertEqual(g['subsetGuard']['excludedTablesSha256'], hashlib.sha256(fh.read()).hexdigest())
        self.assertEqual(g['subsetGuard']['tables'], ['public.big', 'public.other'])

    def test_guard_delta_gives_rc4_and_no_pass(self):
        arm = self.inert_arm()
        os.environ['FAKE_READS'] = '2026-10-09:public.big'
        self.assertEqual(inert170.main(self.f.argv(arm, extra=self.f.guard())), inert170.RC_INCOMPLETE_SUBSET)
        g = self.gate(arm)
        self.assertEqual(g['result'], 'INCOMPLETE_SUBSET')
        self.assertEqual(g['sessions']['2026-10-08']['verdict'], 'IDENTICAL')
        self.assertEqual(g['sessions']['2026-10-09']['verdict'], 'INVALID_SUBSET')
        self.assertEqual(g['subsetGuard']['state'], 'READ_EXCLUDED_TABLE')
        self.assertEqual(g['subsetGuard']['readTables'], ['public.big'])

    def test_guard_refuses_unknown_excluded_table(self):
        arm = self.inert_arm()
        write_text(self.f.excluded, 'public.big\npublic.absent\n')
        self.assertEqual(inert170.main(self.f.argv(arm, extra=self.f.guard())), inert170.RC_GUARD_TABLE_MISSING)
        self.assertFalse(os.path.exists(os.path.join(self.f.out, 'runs')))


class CalibrateTests(Base):
    """F2 (C1): (i) only, compared with the Mac A0-L files after their shas are verified."""

    def make_baseline(self, mutate=None):
        base = os.path.join(self.tmp.name, 'baseline')
        os.makedirs(os.path.join(base, 'a0/runs'))
        code = inert170.stage_code(self.f.repo, os.path.join(self.tmp.name, 'bcode'), self.f.engine)
        lines = []
        for s in SESSIONS:
            out = os.path.join(self.tmp.name, 'bout-' + s)
            subprocess.run([sys.executable, '-I', self.f.fake, 'base', s, code, self.f.engine, out], check=True)
            rel = 'a0/runs/%s.engine.A0_%s.json' % (s, s)
            shutil.copy(os.path.join(out, 'A0_%s.json' % s), os.path.join(base, rel))
            if mutate and s == mutate[0]:
                doc = load_json(os.path.join(base, rel)); mutate[1](doc); dump_json(doc, os.path.join(base, rel))
            with open(os.path.join(base, rel), 'rb') as fh:
                lines.append('%s  %s\n' % (hashlib.sha256(fh.read()).hexdigest(), rel))
        sums = os.path.join(self.tmp.name, 'SUMS.txt')
        write_text(sums, ''.join(lines))
        with open(sums, 'rb') as fh:
            return base, sums, hashlib.sha256(fh.read()).hexdigest()

    def argv(self, base, sums, sums_sha, extra=()):
        return ['calibrate', '--runtime-engine', self.f.engine, '--baseline-dir', base, '--baseline-sums', sums,
                '--baseline-sums-sha', sums_sha, *self.f.common(), *extra]

    def c1(self):
        return load_json(os.path.join(self.f.out, 'CALIBRATION_C1.LINUX.json'))

    def test_identical_fixture_gives_c1_pass(self):
        base, sums, sha = self.make_baseline()
        self.assertEqual(inert170.main(self.argv(base, sums, sha)), 0)
        c = self.c1()
        self.assertEqual(c['result'], 'C1_PASS')
        self.assertEqual({r['verdict'] for r in c['sessions'].values()}, {'IDENTICAL'})
        self.assertEqual(c['codeShas'], {'runtimeEngine': self.f.engine})
        self.assertEqual(c['baseline']['sumsSha256'], sha)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.f.out, 'CALIBRATION_C1.LINUX.json')).st_mode), 0o444)
        self.assertFalse(any('-ii-' in d for d in os.listdir(os.path.join(self.f.out, 'runs', os.listdir(os.path.join(self.f.out, 'runs'))[0]))))

    def test_one_field_difference_fails_naming_the_path(self):
        base, sums, sha = self.make_baseline(mutate=('2026-10-09', lambda d: d['derivedIds']['pairs'][0].__setitem__(1, 'id-other')))
        self.assertEqual(inert170.main(self.argv(base, sums, sha)), 2)
        c = self.c1()
        self.assertEqual(c['result'], 'C1_FAIL')
        self.assertEqual(c['sessions']['2026-10-08']['verdict'], 'IDENTICAL')
        self.assertEqual(c['sessions']['2026-10-09']['verdict'], 'DIFFERENT')
        self.assertEqual(c['sessions']['2026-10-09']['firstDifferingPath'], '$.derivedIds.pairs[0][1]')

    def test_baseline_sha_mismatch_is_refused(self):
        base, sums, sha = self.make_baseline()
        self.assertEqual(inert170.main(self.argv(base, sums, '0' * 64)), inert170.RC_BASELINE_MISMATCH)
        rel = 'a0/runs/2026-10-08.engine.A0_2026-10-08.json'
        with open(os.path.join(base, rel), 'a') as fh:
            fh.write(' ')
        self.assertEqual(inert170.main(self.argv(base, sums, sha)), inert170.RC_BASELINE_MISMATCH)
        self.assertFalse(os.path.exists(os.path.join(self.f.out, 'runs')))
        self.assertFalse(os.path.exists(os.path.join(self.f.out, 'CALIBRATION_C1.LINUX.json')))

    def test_calibrate_guard_delta_gives_rc4(self):
        base, sums, sha = self.make_baseline()
        os.environ['FAKE_READS'] = '2026-10-08:public.other'
        self.assertEqual(inert170.main(self.argv(base, sums, sha, extra=self.f.guard())), inert170.RC_INCOMPLETE_SUBSET)
        c = self.c1()
        self.assertEqual(c['result'], 'INCOMPLETE_SUBSET')
        self.assertEqual(c['sessions']['2026-10-08']['verdict'], 'INVALID_SUBSET')


if __name__ == '__main__':
    unittest.main(verbosity=2)
