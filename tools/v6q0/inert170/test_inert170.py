#!/usr/bin/env python3
"""#170 P1 red-first tests for the G_INERT Linux port (Python 3.12 stdlib, Linux only).

A synthetic V6-like git repo (engine commit + arm commits) and a fake replay command stand in for the real engine:
the fake replay reads src/research/mark.json from the mounted code and writes A0_<session>.json with a fresh replayedAt.
Run: python3 -m unittest -v test_inert170   (from this directory)
"""
import json, os, stat, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import inert170  # noqa: E402

FAKE_REPLAY = r'''
import json, os, sys, datetime
role, session, code, rev, out = sys.argv[1:6]
with open(os.path.join(code, 'src/research/mark.json')) as fh:
    marks = json.load(fh)
value = marks.get(session, 'base')
flaky = os.environ.get('FAKE_FLAKY_DIR')
if flaky and role == 'i':
    f = os.path.join(flaky, session)
    if os.path.exists(f):            # first (i) of a flaky session differs once, then never again
        os.rename(f, f + '.used')
        value = 'flaky'
os.makedirs(out, exist_ok=True)
doc = {'session': session, 'value': value, 'buildRevision': rev,
       'replayedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
       'derivedIds': {'pairs': [['rec', 'id-' + value]]}}
with open(os.path.join(out, 'A0_%s.json' % session), 'w') as fh:
    json.dump(doc, fh)
'''

def load_json(p):
    with open(p) as fh:
        return json.load(fh)


def dump_json(doc, p):
    with open(p, "w") as fh:
        json.dump(doc, fh)


SESSIONS = ['2026-10-08', '2026-10-09']


def sh(cwd, *args):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class Fixture:
    def __init__(self, root):
        self.root = root
        self.repo = os.path.join(root, 'v6')
        os.makedirs(os.path.join(self.repo, 'src/research'))
        os.makedirs(os.path.join(self.repo, 'scripts'))
        os.makedirs(os.path.join(self.repo, 'config'))
        sh(self.repo, 'git', 'init', '-q')
        sh(self.repo, 'git', 'config', 'user.email', 't@example.invalid')
        sh(self.repo, 'git', 'config', 'user.name', 't')
        self.write('package-lock.json', '{"lock":1}\n')
        self.write('src/research/mark.json', json.dumps({}))
        self.write('src/a.js', 'a\n')
        self.write('scripts/s.js', 's\n')
        self.write('config/c.json', '{}\n')
        self.engine = self.commit('engine')
        self.fake = os.path.join(root, 'fake_replay.py')
        with open(self.fake, 'w') as fh:
            fh.write(FAKE_REPLAY)
        self.db_on = os.path.join(root, 'db_on.sh')
        self.db_off = os.path.join(root, 'db_off.sh')
        for p, v in ((self.db_on, 'on'), (self.db_off, 'off')):
            with open(p, 'w') as fh:
                fh.write('#!/bin/sh\necho %s\n' % v)
            os.chmod(p, 0o755)
        self.out = os.path.join(root, 'out')
        self.lock = inert170.sha256_bytes(b'{"lock":1}\n')

    def write(self, rel, text):
        p = os.path.join(self.repo, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'w') as fh:
            fh.write(text)

    def commit(self, msg):
        sh(self.repo, 'git', 'add', '-A')
        sh(self.repo, 'git', 'commit', '-q', '-m', msg)
        return sh(self.repo, 'git', 'rev-parse', 'HEAD')

    def branch_from_engine(self, name):
        sh(self.repo, 'git', 'checkout', '-q', '-B', name, self.engine)

    def argv(self, arm, db_check=None, expect_lock=None, extra=()):
        return ['--git-dir', self.repo, '--engine', self.engine, '--sha', arm, '--label', 't',
                '--sessions', ','.join(SESSIONS), '--out-dir', self.out, '--code-root', os.path.join(self.root, 'code'),
                '--replay-cmd', json.dumps([sys.executable, '-I', self.fake, '{role}', '{session}', '{code}', '{rev}', '{out}']),
                '--db-check-cmd', json.dumps([db_check or self.db_on]),
                '--expect-lock', expect_lock or self.lock,
                '--db-name', 'synthetic', '--db-container', 'q170-synthetic', '--db-origin-sha', 'f' * 64, *extra]


class InertLinuxTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ.get('TMPDIR'))
        self.f = Fixture(self.tmp.name)
        os.environ.pop('FAKE_FLAKY_DIR', None)

    def tearDown(self):
        os.environ.pop('FAKE_FLAKY_DIR', None)
        self.tmp.cleanup()

    def gate(self, arm):
        return load_json(os.path.join(self.f.out, 'INERTNESS_t_%s.LINUX.json' % arm[:12]))

    def inert_arm(self):
        self.f.branch_from_engine('arm-inert')
        self.f.write('src/research/new.js', 'research only\n')
        return self.f.commit('inert arm')

    def test_two_session_identical_pass_and_schema(self):
        arm = self.inert_arm()
        rc = inert170.main(self.f.argv(arm))
        self.assertEqual(rc, 0)
        g = self.gate(arm)
        for key in ('codeShas', 'label', 'result', 'schemaVersion', 'sessions', 'static', 'writtenAt', 'host', 'replayDb'):
            self.assertIn(key, g)
        self.assertEqual(g['host'], 'LINUX')
        self.assertEqual(g['result'], 'INERTNESS_PASS')
        self.assertEqual(g['static']['state'], 'PASS')
        self.assertEqual(sorted(g['sessions']), SESSIONS)
        self.assertEqual({r['verdict'] for r in g['sessions'].values()}, {'IDENTICAL'})
        self.assertEqual(g['replayDb']['originSha256'], 'f' * 64)
        self.assertEqual(g['codeShas'], {'engine': self.f.engine, 'branch': arm})
        mode = stat.S_IMODE(os.stat(os.path.join(self.f.out, 'INERTNESS_t_%s.LINUX.json' % arm[:12])).st_mode)
        self.assertEqual(mode, 0o444)
        rb = load_json(os.path.join(self.f.out, 'RELEASE_BOUNDARY_t_%s.LINUX.json' % arm[:12]))
        self.assertEqual((rb['before'], rb['during'], rb['dbOriginSha256']), (0, 0, 'f' * 64))

    def test_differing_session_fails(self):
        self.f.branch_from_engine('arm-diff')
        self.f.write('src/research/mark.json', json.dumps({'2026-10-09': 'changed'}))
        arm = self.f.commit('differing arm')
        rc = inert170.main(self.f.argv(arm))
        self.assertEqual(rc, 2)
        g = self.gate(arm)
        self.assertEqual(g['result'], 'INERTNESS_FAIL')
        self.assertEqual(g['sessions']['2026-10-08']['verdict'], 'IDENTICAL')
        self.assertEqual(g['sessions']['2026-10-09']['verdict'], 'DIFFERENT')
        self.assertIn('iFresh', g['sessions']['2026-10-09'])

    def test_fresh_i_rerun_path(self):
        arm = self.inert_arm()
        flaky = os.path.join(self.tmp.name, 'flaky')
        os.makedirs(flaky)
        with open(os.path.join(flaky, '2026-10-09'), 'w'):
            pass
        os.environ['FAKE_FLAKY_DIR'] = flaky
        rc = inert170.main(self.f.argv(arm))
        self.assertEqual(rc, 0)
        g = self.gate(arm)
        self.assertEqual(g['sessions']['2026-10-08']['verdict'], 'IDENTICAL')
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
        rc = inert170.main(self.f.argv(arm, db_check=self.f.db_off))
        self.assertEqual(rc, inert170.RC_DB_NOT_READ_ONLY)
        self.assertFalse(os.path.exists(os.path.join(self.f.out, 'INERTNESS_t_%s.LINUX.json' % arm[:12])))
        self.assertFalse(os.path.exists(os.path.join(self.f.out, 'runs')))

    def test_refuses_lock_mismatch(self):
        self.f.branch_from_engine('arm-lock')
        self.f.write('package-lock.json', '{"lock":2}\n')
        arm = self.f.commit('lock change')
        rc = inert170.main(self.f.argv(arm))
        self.assertEqual(rc, inert170.RC_LOCK_MISMATCH)
        self.assertFalse(os.path.exists(os.path.join(self.f.out, 'runs')))
        arm2 = self.inert_arm()
        rc = inert170.main(self.f.argv(arm2, expect_lock='0' * 64))
        self.assertEqual(rc, inert170.RC_LOCK_MISMATCH)

    def test_static_fail_outside_allowed(self):
        self.f.branch_from_engine('arm-static')
        self.f.write('src/a.js', 'changed\n')
        arm = self.f.commit('src outside research')
        rc = inert170.main(self.f.argv(arm))
        self.assertEqual(rc, 2)
        g = self.gate(arm)
        self.assertEqual(g['static']['state'], 'FAIL')
        self.assertEqual(g['static']['srcOutsideAllowed'], ['src/a.js'])
        self.f.branch_from_engine('arm-static-extra')
        self.f.write('src/a.js', 'changed\n')
        arm2 = self.f.commit('allowed by extra-src')
        self.assertEqual(inert170.main(self.f.argv(arm2, extra=['--extra-src', 'src/a.js'])), 0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
