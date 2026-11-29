"""Step 4a (Monday chain 11-30): the deploy-pins commit. The pins in services/master-table/mtl/pins.py and the bundle in
config/master-table/ must agree byte for byte, the seed must be the registry the runner expects for the frozen rev 102,
and the real pins must run the real frozen shapes end to end (empty ledgers: no new rows, rev 103, rerun NO_CHANGE)."""

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SERVICE = ROOT / "services" / "master-table"
BUNDLE = ROOT / "config" / "master-table"
sys.path.insert(0, str(SERVICE))

from mtl import pins, registry, writer  # noqa: E402

EXPECTED = {
    "FROZEN_JSON_SHA256": ("FROZEN_REV102.json", "3a132b09fa4571e1a69e3e6a932311cc1e2ab434c255a342f5ee1f541db911b1"),
    "FROZEN_MD_SHA256": ("FROZEN_REV102.md", "7743ca3d5731591f2391e14692f8283492cf53785af42be96c42ea3151937aab"),
    "JOIN_MAP_SHA256": ("JOIN_MAP_V1.json", "5b5f38b54999737bce650f02ece8935a4a24498da0b793d4c5c234a66e949fb7"),
    "TSTART_REGISTRY_SHA256": ("FORWARD_SHADOW_TSTART_REGISTRY_20261114.json",
                               "6deeae3ff3f6bcb57595b7095563a0d1c47982496ceceeaff569a594c2228ad2"),
}
OTHER = {
    "FREEZE_MANIFEST_V1.json": "7217b0980688ec22fd377fa26776d7fc625d793e20fec79d7239502c42f3146f",
    "ROW_REGISTRY_V1.seed.jsonl": "ec27c0a3f147f8485261292a3f21483c79cf4ec83a6a35556bda2b3e0f15d78c",
}


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class PinTests(unittest.TestCase):
    def test_pins_are_set_and_equal_the_literal_expected_values(self):
        self.assertEqual(102, int(pins.FROZEN_REV))
        pins.require_set()
        for name, (_, digest) in EXPECTED.items():
            self.assertEqual(digest, getattr(pins, name), name)

    def test_pins_equal_the_sha256_of_the_bundled_files(self):
        for name, (filename, digest) in EXPECTED.items():
            self.assertEqual(digest, sha(BUNDLE / filename), filename)
            self.assertEqual(getattr(pins, name), sha(BUNDLE / filename), filename)
        for filename, digest in OTHER.items():
            self.assertEqual(digest, sha(BUNDLE / filename), filename)
        frozen = json.loads((BUNDLE / "FROZEN_REV102.json").read_text(encoding="utf-8"))
        self.assertEqual(int(pins.FROZEN_REV), frozen["revision"])

    def test_pins_manifest_and_sha256sums_cover_every_bundle_file(self):
        listing = json.loads((BUNDLE / "PINS_V1.json").read_text(encoding="utf-8"))
        self.assertEqual("MASTER_TABLE_PINS_V1", listing["schema"])
        files = sorted(p.name for p in BUNDLE.iterdir() if p.is_file())
        self.assertEqual(sorted(set(files) - {"PINS_V1.json", "SHA256SUMS"}), sorted(listing["artifacts"]))
        for filename, fact in listing["artifacts"].items():
            self.assertEqual(fact["sha256"], sha(BUNDLE / filename), filename)
            self.assertEqual(fact["bytes"], (BUNDLE / filename).stat().st_size, filename)
            if "pin" in fact:
                self.assertEqual(fact["sha256"], getattr(pins, fact["pin"].split(":")[1]), filename)
        sums = {}
        for line in (BUNDLE / "SHA256SUMS").read_text(encoding="utf-8").splitlines():
            digest, name = line.split("  ", 1)
            sums[name] = digest
        self.assertEqual(sorted(set(files) - {"SHA256SUMS"}), sorted(sums))
        for name, digest in sums.items():
            self.assertEqual(digest, sha(BUNDLE / name), name)


class SeedAndMapTests(unittest.TestCase):
    def frozen(self):
        return json.loads((BUNDLE / "FROZEN_REV102.json").read_text(encoding="utf-8"))

    def test_seed_is_the_frozen_registry_for_rev_102(self):
        lines = [json.loads(line) for line in (BUNDLE / "ROW_REGISTRY_V1.seed.jsonl").read_text(encoding="utf-8").splitlines()]
        frozen_ids = [row["id"] for row in self.frozen()["items"]]
        self.assertEqual(107, len(lines))
        self.assertEqual(frozen_ids, [line["row_id"] for line in lines])
        self.assertTrue(registry.verify(lines, {}, 102))
        self.assertTrue(all(line["join"] == {"entry_ids": [], "result_ids": [], "study_refs": []} for line in lines))
        self.assertTrue(all(line["origin"] == "FROZEN_REV102" and line["source"] is None for line in lines))

    def test_signed_join_map_matches_the_frozen_rows(self):
        join = json.loads((BUNDLE / "JOIN_MAP_V1.json").read_text(encoding="utf-8"))
        self.assertEqual(("JOIN_MAP_V1", 102, "SIGNED"), (join["schema"], join["frozenRev"], join["state"]))
        self.assertEqual({row["id"] for row in self.frozen()["items"]}, set(join["rows"]))
        for row_id, spec in join["rows"].items():
            self.assertNotIn("TEXT_SHA8", spec.get("evidence", []), row_id)

    def test_config_template_binds_the_bundled_manifest_and_stays_inert(self):
        template = json.loads((BUNDLE / "MASTER_TABLE_CONFIG_V1.json.template").read_text(encoding="utf-8"))
        manifest = json.loads((BUNDLE / "FREEZE_MANIFEST_V1.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest, template["freeze_manifest"])
        self.assertIs(False, template["qrp_var_authoritative"])
        self.assertEqual("@@PINS_DEPLOY_COMMIT_40HEX@@", template["qrp_commit"])
        self.assertEqual("/srv/research-lane/master-table/config", template["frozen_dir"])
        self.assertEqual(102, manifest["frozenRev"])

    def test_install_names_the_bundle_seed(self):
        text = (ROOT / "deploy" / "master-table" / "INSTALL.md").read_text(encoding="utf-8")
        for needle in ("ROW_REGISTRY_V1.seed.jsonl", "PINS_V1.json", "SHA256SUMS", "ec27c0a3", "3a132b09", "7743ca3d", "5b5f38b5", "6deeae3f"):
            self.assertIn(needle, text)


class RealPinsRunTests(unittest.TestCase):
    """The checked-in pins on the checked-in bundle, empty required ledgers: 107 frozen rows, no new rows."""

    def test_real_pins_frozen_only_then_normal_run_then_no_change(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            frozen, ledgers, root = base / "config", base / "ledgers", base / "root"
            frozen.mkdir(); ledgers.mkdir(); (root / "state").mkdir(parents=True)
            for name in ("FROZEN_REV102.json", "FROZEN_REV102.md", "JOIN_MAP_V1.json"):
                (frozen / name).write_bytes((BUNDLE / name).read_bytes())
            (root / "state" / "ROW_REGISTRY_V1.jsonl").write_bytes((BUNDLE / "ROW_REGISTRY_V1.seed.jsonl").read_bytes())
            required = ["ashare_sealed_verdicts.jsonl", "overseas_sealed_verdicts.jsonl", "sealed_research_results.jsonl",
                        "adoption_decisions.jsonl", "data_segments.jsonl"]
            for name in required:
                (ledgers / name).write_bytes(b"")
            config = base / "config.json"
            config.write_text(json.dumps({
                "schema": "MASTER_TABLE_CONFIG_V1", "qrp_var_authoritative": True, "allowed_roots": [str(base)],
                "ledger_dir": str(ledgers), "root": str(root), "frozen_dir": str(frozen),
                "required_ledgers": required, "optional_ledgers": [], "qrp_commit": "test"}), encoding="utf-8")

            def run(*args):
                return subprocess.run([sys.executable, "-I", "-B", str(SERVICE / "run_master_table.py"), "--config", str(config),
                                       "--evaluated-on", "2026-11-30", *args], text=True, capture_output=True, check=False)

            def status():
                return json.loads((root / "state" / "run_status.json").read_text(encoding="utf-8"))

            done = run("--frozen-only")
            self.assertEqual(0, done.returncode, done.stderr)
            for suffix in ("json", "md"):
                self.assertEqual((BUNDLE / f"FROZEN_REV102.{suffix}").read_bytes(),
                                 (root / "live" / f"{writer.BASE}.{suffix}").read_bytes())
            done = run()
            self.assertEqual(0, done.returncode, done.stderr)
            self.assertEqual(("NEW_REV", 103), (status()["result"], status()["rev"]))
            live = json.loads((root / "live" / f"{writer.BASE}.json").read_text(encoding="utf-8"))
            self.assertEqual(107, len(live["items"]))
            self.assertEqual(103, live["revision"])
            md = (root / "live" / f"{writer.BASE}.md").read_bytes()
            self.assertEqual(1, md.count(b"<!-- FROZEN_REV102_BEGIN -->\n"))
            self.assertIn((BUNDLE / "FROZEN_REV102.md").read_bytes(), md)
            before = {p.name: p.read_bytes() for p in sorted((root / "live").iterdir())}
            done = run()
            self.assertEqual(0, done.returncode, done.stderr)
            self.assertEqual("NO_CHANGE", status()["result"])
            self.assertEqual(before, {p.name: p.read_bytes() for p in sorted((root / "live").iterdir())})


if __name__ == "__main__":
    unittest.main()
