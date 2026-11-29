"""Monday-chain 11-30 blockers on the real rev-102 input shapes (frozen MD without the rev-100 sentences, frozen-only
publish followed by a normal run, an unseeded registry, and an overseas verdict that a later -r2 record supersedes)."""

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from test_runner_e2e import FIXTURE, RunnerHarness, compact, tree_bytes  # noqa: E402

from mtl import counts, selfcheck, writer  # noqa: E402
from mtl.errors import MtlError  # noqa: E402

SHAPE_MD = FIXTURE / "frozen_rev102_shape" / "FROZEN_REV9.md"
EV = "2026-11-30"


def overseas(result_id, entry_id, decision, kind="RESULT", supersedes=None, sealed_on="2026-11-03", locked="2026-11-04T17:58:10.111Z"):
    return {"schema": "OVERSEAS_SEALED_VERDICT_LOCK_V1", "result_id": result_id, "entry_id": entry_id, "kind": kind,
            "strategy_ref": "US_CORE_9000USD_3X_GATEOBS", "sealed_on": sealed_on, "decision": decision,
            "file_sha256": hashlib.sha256(result_id.encode()).hexdigest(), "refs": [], "supersedes_ref": supersedes,
            "production_effect": "NONE", "locked_at": locked}


class Shape(RunnerHarness):
    """The harness with the rev-102 MD shape pinned and the registry seeded the way INSTALL.md says (freeze output)."""

    def __init__(self, base, seeded=True):
        super().__init__(base)
        (self.frozen / "FROZEN_REV9.md").write_bytes(SHAPE_MD.read_bytes())
        self._write_pins()
        if not seeded:
            self.registry_path.unlink()
        self.config_value["required_ledgers"] = [self.ledger_path.name, "overseas_sealed_verdicts.jsonl"]
        self.overseas = self.ledger_dir / "overseas_sealed_verdicts.jsonl"
        self.overseas.write_bytes(b"")
        self.write_config()

    def add(self, record):
        with self.overseas.open("a", encoding="utf-8") as stream:
            stream.write(compact(record) + "\n")

    def ids(self):
        return [row["id"] for row in self.live()["items"]]


class FrozenMdMarkersTests(unittest.TestCase):
    def test_frozen_only_then_normal_run(self):  # blocker 1: FROZEN_MD_CHANGED
        with tempfile.TemporaryDirectory() as td:
            h = Shape(td)
            self.assertEqual(0, h.run("--frozen-only", "--evaluated-on", EV).returncode)
            done = h.run("--check", "--evaluated-on", EV)
            self.assertEqual(0, done.returncode, done.stderr)
            done = h.run("--evaluated-on", EV)
            self.assertEqual(0, done.returncode, done.stderr)
            self.assertEqual("NEW_REV", h.status()["result"])

    def test_tampered_live_md_is_still_refused(self):
        with tempfile.TemporaryDirectory() as td:
            h = Shape(td)
            self.assertEqual(0, h.run("--frozen-only", "--evaluated-on", EV).returncode)
            live = h.root / "live" / f"{writer.BASE}.md"
            live.write_bytes(live.read_bytes().replace(b"Frozen body.", b"Frozen bodY."))
            self.assertEqual(3, h.run("--evaluated-on", EV).returncode)
            self.assertEqual("FROZEN_MD_CHANGED", h.status()["code"])


class SeedTests(unittest.TestCase):
    def test_unseeded_registry_has_its_own_code(self):  # blocker 2
        with tempfile.TemporaryDirectory() as td:
            h = Shape(td, seeded=False)
            done = h.run("--evaluated-on", EV)
            self.assertEqual(3, done.returncode)
            self.assertEqual("ROW_REGISTRY_NOT_SEEDED", h.status()["code"])
            self.assertFalse(h.registry_path.exists())

    def test_install_documents_the_seed(self):
        text = (Path(__file__).resolve().parents[2] / "deploy" / "master-table" / "INSTALL.md").read_text(encoding="utf-8")
        for needle in ("state/ROW_REGISTRY_V1.jsonl", "ROW_REGISTRY_NOT_SEEDED", "build_freeze.py", "NEW_REV"):
            self.assertIn(needle, text)
        self.assertNotIn("must report `NO_CHANGE`", text.split("4. From a scratch root")[1][:400])


class SelfCheckMdTests(unittest.TestCase):
    def doc(self):
        d = json.loads((FIXTURE / "frozen" / "FROZEN_REV9.json").read_text())
        d["revision"] = 10
        for row in d["items"]:
            row["ledgerFed"] = {"schema": "MASTER_TABLE_FED_V1", "rowClass": "FROZEN_CLOSED",
                                **{k: {"state": "MISSING", "value": None, "reason": "X", "src": None} for k in counts.FED_FIELDS},
                                "records": []}
        d.update(counts.compute(d["items"]))
        return d

    def md(self, body):
        return b"# rev 10\n<!-- FROZEN_REV9_BEGIN -->\n" + body + b"<!-- FROZEN_REV9_END -->\n"

    def test_real_shape_md_passes_without_rev100_sentences(self):  # blocker 3
        body = SHAPE_MD.read_bytes()
        self.assertTrue(selfcheck.check(self.doc(), self.md(body), ["Z01", "Z02"], ["Z01", "Z02"],
                                        frozen_md=body, frozen_rev=9))

    def test_byte_check_refuses_changed_or_missing_frozen_block(self):
        body = SHAPE_MD.read_bytes()
        for md in (self.md(body.replace(b"rev 102", b"rev 101")), b"# rev 10\n" + body):
            with self.assertRaisesRegex(MtlError, "SELF_CHECK_MD"):
                selfcheck.check(self.doc(), md, ["Z01", "Z02"], ["Z01", "Z02"], frozen_md=body, frozen_rev=9)


class DuplicateIdTests(unittest.TestCase):
    def test_superseded_pair_by_entry_id_rerun_is_byte_identical(self):  # blocker 4 / A2
        with tempfile.TemporaryDirectory() as td:
            h = Shape(td)
            h.add(overseas("OSV-UC-U08-Q0-5f85", "UC-U08-Q0", "INSUFFICIENT"))
            h.add(overseas("OSV-UC-U08-Q0-5f85-r2", "UC-U08-Q0", "做", supersedes="OSV-UC-U08-Q0-5f85", locked="2026-11-04T18:12:18Z"))
            h.add(overseas("OSV-UC-U13-30M-78a9", "UC-U13-30M", "做", sealed_on="2026-11-04"))
            h.add(overseas("OSV-UC-U13-30M-78a9-r2", "UC-U13-30M", "只报读数（不改规则）", kind="READING",
                           supersedes="OSV-UC-U13-30M-78a9", sealed_on="2026-11-04", locked="2026-11-04T18:12:18Z"))
            self.assertEqual(0, h.run("--evaluated-on", EV).returncode)
            self.assertEqual("NEW_REV", h.status()["result"])
            ids = h.ids()
            self.assertEqual(len(ids), len(set(ids)))
            self.assertEqual(["Z01", "Z02", "L-UC-U08-Q0", "L-UC-U13-30M"], ids)
            rows = {r["id"]: r for r in h.live()["items"]}
            self.assertEqual("做", rows["L-UC-U08-Q0"]["verdict"])
            self.assertEqual("已出结论", rows["L-UC-U13-30M"]["status"])
            self.assertEqual("OK", rows["L-UC-U08-Q0"]["ledgerFed"]["verdict"]["state"])
            before = tree_bytes(h.root, exclude={"run_status.json", ".lock"})
            for _ in range(2):
                done = h.run("--evaluated-on", EV)
                self.assertEqual(0, done.returncode, done.stderr)
                self.assertEqual("NO_CHANGE", h.status()["result"])
            self.assertEqual(before, tree_bytes(h.root, exclude={"run_status.json", ".lock"}))
            self.assertEqual(0, h.run("--check", "--evaluated-on", EV).returncode)

    def test_superseded_pair_without_entry_id_leaves_no_ghost_row(self):
        with tempfile.TemporaryDirectory() as td:
            h = Shape(td)
            first = overseas("OSV-ONLY-RESULT-ID-aa", None, "INSUFFICIENT")
            second = overseas("OSV-ONLY-RESULT-ID-aa-r2", None, "做", supersedes="OSV-ONLY-RESULT-ID-aa")
            h.add(first); h.add(second)
            self.assertEqual(0, h.run("--evaluated-on", EV).returncode)
            self.assertEqual(["Z01", "Z02", "L-OSV-ONLY-RESULT-ID-aa-r2"], h.ids())
            before = tree_bytes(h.root, exclude={"run_status.json", ".lock"})
            self.assertEqual(0, h.run("--evaluated-on", EV).returncode)
            self.assertEqual("NO_CHANGE", h.status()["result"])
            self.assertEqual(before, tree_bytes(h.root, exclude={"run_status.json", ".lock"}))

    def test_later_supersession_updates_the_row_and_does_not_duplicate_it(self):
        with tempfile.TemporaryDirectory() as td:
            h = Shape(td)
            h.add(overseas("OSV-UC-U08-Q0-5f85", "UC-U08-Q0", "INSUFFICIENT"))
            h.add(overseas("OSV-UC-U08-Q0-5f85-r2", "UC-U08-Q0", "做", supersedes="OSV-UC-U08-Q0-5f85"))
            self.assertEqual(0, h.run("--evaluated-on", EV).returncode)
            h.add(overseas("OSV-UC-U08-Q0-5f85-r3", "UC-U08-Q0", "暂停", supersedes="OSV-UC-U08-Q0-5f85-r2", sealed_on="2026-11-10"))
            done = h.run("--evaluated-on", EV)
            self.assertEqual(0, done.returncode, done.stderr)
            self.assertEqual("NEW_REV", h.status()["result"])
            self.assertEqual(["Z01", "Z02", "L-UC-U08-Q0"], h.ids())
            self.assertEqual("暂停", h.live()["items"][2]["verdict"])
            self.assertEqual(3, len(h.registry_path.read_text().splitlines()))

    def test_two_unlinked_heads_of_one_entry_are_one_row_with_a_visible_conflict(self):
        with tempfile.TemporaryDirectory() as td:
            h = Shape(td)
            h.add(overseas("OSV-UC-X-1", "UC-X", "做"))
            h.add(overseas("OSV-UC-X-2", "UC-X", "不做"))
            done = h.run("--evaluated-on", EV)
            self.assertEqual(0, done.returncode, done.stderr)
            self.assertEqual(["Z01", "Z02", "L-UC-X"], h.ids())
            self.assertEqual("CONFLICT", h.live()["items"][2]["ledgerFed"]["verdict"]["state"])
            self.assertEqual(0, h.run("--evaluated-on", EV).returncode)
            self.assertEqual("NO_CHANGE", h.status()["result"])


class ByteCheckTests(unittest.TestCase):
    def test_generated_md_embeds_the_frozen_bytes_exactly(self):  # A1 byte check
        with tempfile.TemporaryDirectory() as td:
            h = Shape(td)
            self.assertEqual(0, h.run("--evaluated-on", EV).returncode)
            md = (h.root / "live" / f"{writer.BASE}.md").read_bytes()
            frozen = (h.frozen / "FROZEN_REV9.md").read_bytes()
            begin = b"<!-- FROZEN_REV9_BEGIN -->\n"
            start = md.index(begin) + len(begin)
            self.assertEqual(frozen, md[start:start + len(frozen)])
            self.assertEqual(1, md.count(begin))


if __name__ == "__main__":
    unittest.main()
