"""QRP_FAILOPEN_LINT: no fail-open `test … && test …` / `[ … ] && [ … ]` guard in
a set -e shell script or a runbook shell block.  Mark an intended case with an
inline `# andlist-ok` comment.  Run on Linux:
    python3 -m unittest tests/shell_andlist/test_andlist_failopen.py
"""
import pathlib
import sys
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import andlist_scan as S  # noqa: E402

ROOT = HERE.parents[1]


def hits(src):
    return S.find_guard_pairs(src.split("\n"))


class DetectorFixtures(unittest.TestCase):
    def test_flags_test_and_test(self):
        self.assertEqual(len(hits('test -f "$X" && test ! -L "$X"')), 1)

    def test_flags_bracket_pair_and_continuation(self):
        self.assertEqual(len(hits('[ -f a ] && [ ! -L a ]')), 1)
        self.assertEqual(len(hits('test -f a && \\\n  test -d b')), 1)
        self.assertEqual(len(hits('test -f a &&\ntest -d b')), 1)

    def test_flags_inside_then_body_and_brace_without_or(self):
        self.assertEqual(len(hits('if x; then test -f a && test -d b; fi')), 1)
        self.assertEqual(len(hits('{ test -f a && test -d b; }')), 1)

    def test_allows_or_consumed_if_condition_and_marker(self):
        self.assertEqual(hits('test -f a && test -d b || die X'), [])
        self.assertEqual(hits('test -f a && test -d b ||\n  { echo x >&2; exit 1; }'), [])
        self.assertEqual(hits('{ test -f a && test -d b; } || { exit 1; }'), [])
        self.assertEqual(hits('if test -f a && test -d b; then :; fi'), [])
        self.assertEqual(hits('while [ a ] && [ b ]; do :; done'), [])
        self.assertEqual(hits('f() { test -f a && test -d b; } # andlist-ok'), [])
        self.assertEqual(hits('test -f a && \\\n test -d b # andlist-ok'), [])
        self.assertEqual(hits('test -f a; test -d b'), [])
        self.assertEqual(hits('x=$(cd d && test -f a && test -d b)'), [])
        self.assertEqual(hits('echo "test -f a && test -d b"'), [])
        self.assertEqual(hits('# test -f a && test -d b'), [])

    def test_non_guard_lists_not_flagged(self):
        self.assertEqual(hits('[ -n "$x" ] && echo OK'), [])
        self.assertEqual(hits('cd d && make'), [])

    def test_md_block_extraction(self):
        md = "text\n```sh\nset -eu\ntest -f a && test -d b\n```\n"
        blocks = list(S.md_sh_blocks(md))
        self.assertEqual(len(blocks), 1)
        self.assertEqual(len(S.find_guard_pairs(blocks[0][1])), 1)

    def test_heredoc_data_skipped_shell_heredoc_scanned(self):
        self.assertEqual(hits("cat <<'E'\ntest -f a && test -d b\nE"), [])
        self.assertEqual(len(hits("/bin/bash -eu -s <<'E'\ntest -f a && test -d b\nE")), 1)


class RepoLint(unittest.TestCase):
    def test_no_failopen_guard_pairs_in_repo(self):
        found = S.scan_repo(str(ROOT))
        msg = "\n".join(f"{p}:{n}: {t}" for p, n, t in found)
        self.assertEqual(found, [], "fail-open `&&` guard (use `;` or `|| exit 1`, "
                         "or mark intended with `# andlist-ok`):\n" + msg)


if __name__ == "__main__":
    unittest.main()
