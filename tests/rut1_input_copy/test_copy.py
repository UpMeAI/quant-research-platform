import datetime as dt
import fcntl
import hashlib
import inspect
import json
import os
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parents[2] / "services" / "rut1-input-copy"))

from rut1copy import copy, forms


CST = dt.timezone(dt.timedelta(hours=8))
P1_NOW = dt.datetime(2026, 11, 28, 5, 0, tzinfo=CST)
P2_NOW = dt.datetime(2026, 12, 5, 15, 0, tzinfo=CST)
P1_LEGACY_CONFIG = {"p1Deadline": "2026-11-28T07:30:00+08:00"}
P1_RETRY_NOW = dt.datetime(2026, 12, 2, 5, 0, tzinfo=CST)
P1_RETRY_CONFIG = {"p1Deadline": "2026-12-02T07:30:00+08:00"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def write_sum(root, entries):
    lines = []
    for rel, data in entries:
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        lines.append(f"{sha(data)}  {rel}")
    (root / "SHA256SUMS").write_text("\n".join(lines) + "\n")


class FixtureRunner:
    def __init__(self, *, bad_sha=False, appledouble=False, rc=0, clocks=None):
        self.calls = []
        self.bad_sha = bad_sha
        self.appledouble = appledouble
        self.rc = rc
        self.clocks = iter(clocks or [])

    def __call__(self, operation):
        self.calls.append(operation.argv)
        if self.rc:
            return self.rc
        dest = operation.destination
        if dest is None:
            return 0
        if operation.form_id == "R-16-SUMS":
            dest.parent.mkdir(parents=True, exist_ok=True)
        else:
            dest.mkdir(parents=True, exist_ok=True)
        if operation.form_id.startswith("R-04-"):
            write_sum(dest, [("SPY.jsonl", operation.form_id.encode())])
        elif operation.form_id == "R-05":
            entries = [(f"{day}.jsonl.gz", day.encode()) for day in forms.TRADING_DAYS]
            write_sum(dest, entries)
        elif operation.form_id == "R-06-READ":
            payload = json.dumps({"schema": "US_V5_FILLS_E3_V2", "to": "2026-11-27"}).encode()
            write_sum(dest, [("US_V5_FILLS_E3_V2.json", payload)])
        elif operation.form_id in {"R-16-RAW", "R-16-ALL"}:
            for index in range(79):
                symbol = f"SYM{index:03d}"
                data = f"{operation.form_id}:{symbol}".encode()
                data_rel = pathlib.Path(symbol) / "2026-11.jsonl.gz"
                manifest = json.dumps({"file": data_rel.name, "sha256": sha(data)}).encode()
                (dest / data_rel).parent.mkdir(parents=True, exist_ok=True)
                (dest / data_rel).write_bytes(data)
                (dest / symbol / "2026-11.jsonl.gz.MANIFEST.json").write_bytes(manifest)
        elif operation.form_id == "R-16-SUMS":
            root = dest.parent
            lines = []
            for path in sorted(root.glob("*/*/2026-11*")):
                rel = path.relative_to(root)
                lines.append(f"{sha(path.read_bytes())}  {rel}")
            dest.write_text("\n".join(lines) + "\n")
        if self.appledouble:
            (dest / "._x").write_bytes(b"forbidden")
            self.appledouble = False
        if self.bad_sha and (dest / "SHA256SUMS").exists():
            text = (dest / "SHA256SUMS").read_text()
            (dest / "SHA256SUMS").write_text("0" * 64 + text[64:])
            self.bad_sha = False
        return 0


class TreeMutatingRunner(FixtureRunner):
    def __init__(self, mutation, *, phase="p1"):
        super().__init__()
        self.mutation = mutation
        self.final_form = "R-06-READ" if phase == "p1" else "R-16-SUMS"

    def __call__(self, operation):
        rc = super().__call__(operation)
        if operation.form_id == self.final_form:
            stage = operation.destination.resolve().parent
            self.mutation(stage)
        return rc


class CopyTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.temp.name) / "overseas"
        self.base.mkdir()

    def tearDown(self):
        self.temp.cleanup()

    def run_phase_case(self, phase, runner, now, **kwargs):
        if phase == "p1":
            kwargs.setdefault("config", P1_LEGACY_CONFIG)
        return copy.run_phase(
            phase, base=self.base, runner=runner, clock=lambda: now,
            free_bytes=copy.MIN_FREE_AFTER_BYTES + copy.EXPECTED_BYTES[phase] + 1,
            run_id=f"test-{phase}", **kwargs)

    def run_p1_config_case(self, config, runner, now=P1_RETRY_NOW, **kwargs):
        call = {
            "base": self.base,
            "runner": runner,
            "clock": lambda: now,
            "free_bytes": copy.MIN_FREE_AFTER_BYTES + copy.EXPECTED_BYTES["p1"] + 1,
            "run_id": kwargs.pop("run_id", "retry-p1"),
            **kwargs,
        }
        # On the red commit the production function has no config parameter;
        # invoking the old path proves that its frozen 11-28 deadline rejects
        # the otherwise valid 12-02 attempt.
        if "config" in inspect.signature(copy.run_phase).parameters:
            call["config"] = config
        return copy.run_phase("p1", **call)

    def status_path(self):
        return self.base / "research" / "rut1-input-copy.status.json"

    def seed_ok_status(self):
        path = self.status_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({
            "lastOkAt": "2026-11-27T01:02:03+08:00",
            "lastAttemptAt": "2026-11-27T01:02:03+08:00",
            "phase": "p1",
            "result": "COMPLETE",
            "rc": 0,
        }))
        return path

    def test_p1_complete_delivery_and_read_only_receipt(self):
        runner = FixtureRunner()
        result = self.run_phase_case("p1", runner, P1_NOW)
        self.assertEqual(0, result.code)
        target = self.base / "data" / "rut1-s8parity"
        self.assertTrue((target / "us-1m" / "2026-11-27" / "SHA256SUMS").is_file())
        self.assertTrue((target / "decision-inputs" / "us-v5" / "2026-11-27.jsonl.gz").is_file())
        self.assertTrue((target / "fills" / "US_V5_FILLS_E3_V2.json").is_file())
        self.assertEqual(
            target / "RUT1_INPUT_COPY_RECEIPT_V1.p1-2026-11-28.json",
            result.receipt,
        )
        receipt = json.loads(result.receipt.read_text())
        self.assertEqual(("RUT1_INPUT_COPY_RECEIPT_V1", "p1", "COMPLETE"),
                         (receipt["schema"], receipt["phase"], receipt["result"]))
        self.assertEqual(0o444, result.receipt.stat().st_mode & 0o777)
        status = json.loads(self.status_path().read_text())
        self.assertEqual((0, "p1", "COMPLETE", P1_NOW.isoformat()),
                         (status["rc"], status["phase"], status["result"], status["lastOkAt"]))

    def test_p1_retry_uses_required_config_deadline_and_keyed_receipt(self):
        runner = FixtureRunner()
        result = self.run_p1_config_case(P1_RETRY_CONFIG, runner)
        self.assertEqual((0, "COMPLETE"), (result.code, result.reason))
        self.assertEqual(
            "RUT1_INPUT_COPY_RECEIPT_V1.p1-2026-12-02.json",
            result.receipt.name,
        )
        receipt = json.loads(result.receipt.read_text())
        self.assertEqual("p1-2026-12-02", receipt["attemptKey"])
        self.assertEqual(P1_RETRY_CONFIG["p1Deadline"], receipt["deadline"])

    def test_p1_missing_or_invalid_deadline_refuses_before_transfer(self):
        invalid = (
            None,
            {},
            {"p1Deadline": "not-an-instant"},
            {"p1Deadline": "2026-12-02T07:30:00"},
            {"p1Deadline": "2026-12-02T07:30:00+08:00", "target": "/tmp"},
        )
        for index, config in enumerate(invalid):
            with self.subTest(config=config), tempfile.TemporaryDirectory() as td:
                self.base = pathlib.Path(td) / "overseas"
                self.base.mkdir()
                runner = FixtureRunner()
                result = self.run_p1_config_case(
                    config, runner, run_id=f"invalid-{index}")
                self.assertEqual((3, "CONFIG_REFUSED"), (result.code, result.reason))
                self.assertEqual([], runner.calls)
                self.assertFalse((self.base / "data" / "rut1-s8parity").exists())

    def test_p1_config_path_is_regular_bounded_and_nofollow(self):
        config_path = pathlib.Path(self.temp.name) / "p1.json"
        config_path.write_text(json.dumps(P1_RETRY_CONFIG))
        runner = FixtureRunner()
        result = copy.run_phase(
            "p1", base=self.base, runner=runner, clock=lambda: P1_RETRY_NOW,
            free_bytes=copy.MIN_FREE_AFTER_BYTES + copy.EXPECTED_BYTES["p1"] + 1,
            run_id="config-file", config_path=config_path,
        )
        self.assertEqual((0, "COMPLETE"), (result.code, result.reason))

        for name in ("missing", "symlink", "fifo", "oversized"):
            with self.subTest(path=name), tempfile.TemporaryDirectory() as td:
                root = pathlib.Path(td)
                self.base = root / "overseas"
                self.base.mkdir()
                candidate = root / "config.json"
                if name == "symlink":
                    actual = root / "actual.json"
                    actual.write_text(json.dumps(P1_RETRY_CONFIG))
                    candidate.symlink_to(actual)
                elif name == "fifo":
                    os.mkfifo(candidate)
                elif name == "oversized":
                    candidate.write_bytes(b" " * (copy.CONFIG_MAX_BYTES + 1))
                refused_runner = FixtureRunner()
                refused = copy.run_phase(
                    "p1", base=self.base, runner=refused_runner,
                    clock=lambda: P1_RETRY_NOW,
                    free_bytes=copy.MIN_FREE_AFTER_BYTES + copy.EXPECTED_BYTES["p1"] + 1,
                    run_id=f"config-{name}", config_path=candidate,
                )
                self.assertEqual((3, "CONFIG_REFUSED"),
                                 (refused.code, refused.reason))
                self.assertEqual([], refused_runner.calls)

    def test_p1_configured_deadline_still_aborts_after_cutoff(self):
        runner = FixtureRunner()
        after = dt.datetime(2026, 12, 2, 7, 31, tzinfo=CST)
        result = self.run_p1_config_case(P1_RETRY_CONFIG, runner, now=after)
        self.assertEqual((5, "DEADLINE"), (result.code, result.reason))
        self.assertEqual([], runner.calls)
        self.assertEqual(
            "RUT1_INPUT_COPY_RECEIPT_V1.p1-2026-12-02.json",
            result.receipt.name,
        )

    def test_p1_retry_preserves_legacy_receipt_and_same_date_is_once_only(self):
        legacy = (
            self.base / "data" / "rut1-s8parity.staging" / "legacy-20261128"
            / "RUT1_INPUT_COPY_RECEIPT_V1.json"
        )
        legacy.parent.mkdir(parents=True)
        legacy_bytes = b'{"schema":"RUT1_INPUT_COPY_RECEIPT_V1","result":"ABORTED"}\n'
        legacy.write_bytes(legacy_bytes)

        first = self.run_p1_config_case(P1_RETRY_CONFIG, FixtureRunner())
        self.assertEqual((0, "COMPLETE"), (first.code, first.reason))
        self.assertEqual(legacy_bytes, legacy.read_bytes())
        first_receipt = first.receipt.read_bytes()

        refused_runner = FixtureRunner(rc=126)
        second = self.run_p1_config_case(P1_RETRY_CONFIG, refused_runner)
        self.assertEqual((0, "ALREADY_COMPLETE"), (second.code, second.reason))
        self.assertEqual([], refused_runner.calls)
        self.assertEqual(first_receipt, second.receipt.read_bytes())
        self.assertEqual(legacy_bytes, legacy.read_bytes())

    def test_sha_mismatch_moves_nothing(self):
        result = self.run_phase_case("p1", FixtureRunner(bad_sha=True), P1_NOW)
        self.assertEqual(4, result.code)
        self.assertFalse((self.base / "data" / "rut1-s8parity").exists())
        self.assertEqual("PARTIAL", json.loads(result.receipt.read_text())["result"])

    def test_deadline_after_partial_pull_aborts_and_keeps_staging(self):
        times = iter((P1_NOW, dt.datetime(2026, 11, 28, 7, 31, tzinfo=CST)))
        result = copy.run_phase(
            "p1", base=self.base, runner=FixtureRunner(), clock=lambda: next(times),
            free_bytes=copy.MIN_FREE_AFTER_BYTES + copy.EXPECTED_BYTES["p1"] + 1,
            run_id="deadline", config=P1_LEGACY_CONFIG)
        self.assertEqual(5, result.code)
        self.assertTrue(result.receipt.is_file())
        self.assertEqual("ABORTED", json.loads(result.receipt.read_text())["result"])
        self.assertFalse((self.base / "data" / "rut1-s8parity").exists())
        status = json.loads(self.status_path().read_text())
        self.assertEqual((5, "p1", "DEADLINE"),
                         (status["rc"], status["phase"], status["result"]))

    def test_existing_different_file_is_conflict_and_untouched(self):
        target = self.base / "data" / "rut1-s8parity" / "fills" / "US_V5_FILLS_E3_V2.json"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"existing")
        result = self.run_phase_case("p1", FixtureRunner(), P1_NOW)
        self.assertEqual(4, result.code)
        self.assertEqual(b"existing", target.read_bytes())
        self.assertEqual("CONFLICT", json.loads(result.receipt.read_text())["result"])

    def test_appledouble_is_refused(self):
        result = self.run_phase_case("p1", FixtureRunner(appledouble=True), P1_NOW)
        self.assertEqual(3, result.code)
        self.assertEqual("APPLEDOUBLE_REFUSED", result.reason)
        self.assertFalse((self.base / "data" / "rut1-s8parity").exists())

    def test_second_instance_exits_75(self):
        self.seed_ok_status()
        lock_path = self.base / "data" / "rut1-input-copy.lock"
        lock_path.parent.mkdir(parents=True)
        with lock_path.open("a+") as held:
            fcntl.flock(held.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.run_phase_case("p1", FixtureRunner(), P1_NOW)
        self.assertEqual(75, result.code)
        status = json.loads(self.status_path().read_text())
        self.assertEqual((75, "p1", "LOCKED", "2026-11-27T01:02:03+08:00"),
                         (status["rc"], status["phase"], status["result"], status["lastOkAt"]))

    def test_rerun_after_complete_is_noop(self):
        self.assertEqual(0, self.run_phase_case("p1", FixtureRunner(), P1_NOW).code)
        runner = FixtureRunner(rc=126)
        result = self.run_phase_case("p1", runner, P1_NOW)
        self.assertEqual(0, result.code)
        self.assertEqual([], runner.calls)

    def test_p2_has_no_marker_and_delivers_79_by_two(self):
        runner = FixtureRunner()
        result = self.run_phase_case("p2", runner, P2_NOW)
        self.assertEqual(0, result.code)
        target = self.base / "data" / "rut1-s8parity-b" / "alpaca-1m"
        self.assertEqual(79, len(list((target / "raw").glob("*/2026-11.jsonl.gz"))))
        self.assertEqual(79, len(list((target / "all").glob("*/2026-11.jsonl.gz"))))
        receipt = json.loads((target / "alpaca-1m.RECEIPT.json").read_text())
        self.assertEqual("ALPACA_1M_COPY_RECEIPT_V1", receipt["schema"])
        self.assertEqual(79, receipt["copies"]["raw"]["dataFiles"])
        self.assertNotIn("marker", json.dumps(receipt).lower())

    def test_p2_malformed_existing_copy_receipt_remains_a_conflict(self):
        target = self.base / "data" / "rut1-s8parity-b" / "alpaca-1m"
        target.mkdir(parents=True)
        existing = target / "RUT1_INPUT_COPY_RECEIPT_V1.json"
        original = b'{"schema":"BROKEN","result":"PARTIAL"}\n'
        existing.write_bytes(original)
        runner = FixtureRunner()
        result = self.run_phase_case("p2", runner, P2_NOW)
        self.assertEqual((4, "CONFLICT"), (result.code, result.reason))
        self.assertEqual(original, existing.read_bytes())

    def test_gate_refusal_is_exit_three(self):
        result = self.run_phase_case("p1", FixtureRunner(rc=126), P1_NOW)
        self.assertEqual((3, "GATE_REFUSED"), (result.code, result.reason))

    def test_check_print_plan_touches_nothing(self):
        runner = FixtureRunner()
        result = copy.run_phase("p1", base=self.base, runner=runner, clock=lambda: P1_NOW,
                                check=True, run_id="check")
        self.assertEqual(0, result.code)
        self.assertTrue(result.plan)
        self.assertEqual([], runner.calls)
        self.assertEqual([], list(self.base.iterdir()))

    def test_disk_floor_refuses_before_runner(self):
        runner = FixtureRunner()
        result = copy.run_phase("p1", base=self.base, runner=runner, clock=lambda: P1_NOW,
                                free_bytes=copy.MIN_FREE_AFTER_BYTES, run_id="disk",
                                config=P1_LEGACY_CONFIG)
        self.assertEqual((3, "DISK_FLOOR"), (result.code, result.reason))
        self.assertEqual([], runner.calls)

    def test_unregistered_regular_directory_symlink_and_fifo_are_refused(self):
        def regular(stage):
            (stage / "fills" / "unlisted.txt").write_text("extra")

        def directory(stage):
            (stage / "fills" / "unlisted-dir").mkdir()

        def symlink(stage):
            (stage / "fills" / "unlisted-link").symlink_to("US_V5_FILLS_E3_V2.json")

        def fifo(stage):
            os.mkfifo(stage / "fills" / "unlisted-fifo")

        for name, mutation in (("file", regular), ("directory", directory),
                               ("symlink", symlink), ("fifo", fifo)):
            with self.subTest(entry=name), tempfile.TemporaryDirectory() as td:
                self.base = pathlib.Path(td) / "overseas"
                self.base.mkdir()
                result = self.run_phase_case("p1", TreeMutatingRunner(mutation), P1_NOW)
                self.assertEqual((4, "UNREGISTERED_TREE_ENTRY"),
                                 (result.code, result.reason))
                self.assertFalse((self.base / "data" / "rut1-s8parity").exists())

    def test_p2_root_manifest_rejects_unlisted_file(self):
        def extra(stage):
            (stage / "unlisted.txt").write_text("extra")

        result = self.run_phase_case(
            "p2", TreeMutatingRunner(extra, phase="p2"), P2_NOW)
        self.assertEqual((4, "UNREGISTERED_TREE_ENTRY"),
                         (result.code, result.reason))
        self.assertFalse((self.base / "data" / "rut1-s8parity-b" / "alpaca-1m").exists())

    def test_staging_and_target_symlinks_cannot_escape_base(self):
        for name in ("staging-parent", "target"):
            with self.subTest(path=name), tempfile.TemporaryDirectory() as td:
                root = pathlib.Path(td)
                self.base = root / "overseas"
                data = self.base / "data"
                data.mkdir(parents=True)
                outside = root / "outside"
                outside.mkdir()
                if name == "staging-parent":
                    (data / "rut1-s8parity.staging").symlink_to(outside, target_is_directory=True)
                else:
                    (data / "rut1-s8parity").symlink_to(outside, target_is_directory=True)
                result = self.run_phase_case("p1", FixtureRunner(), P1_NOW)
                self.assertEqual((4, "UNSAFE_PATH"), (result.code, result.reason))
                self.assertEqual([], list(outside.iterdir()))

    def test_parent_symlink_cannot_redirect_fixed_root(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            self.base = root / "overseas"
            self.base.mkdir()
            outside = root / "outside"
            outside.mkdir()
            (self.base / "data").symlink_to(outside, target_is_directory=True)
            result = self.run_phase_case("p1", FixtureRunner(), P1_NOW)
            self.assertEqual((4, "UNSAFE_PATH"), (result.code, result.reason))
            self.assertEqual([], list(outside.iterdir()))

    def test_failures_replace_stale_success_status_but_preserve_last_ok(self):
        def raises(_operation):
            raise RuntimeError("details must not escape")

        cases = (
            ("disk", FixtureRunner(), copy.MIN_FREE_AFTER_BYTES, 3, "DISK_FLOOR"),
            ("gate", FixtureRunner(rc=126),
             copy.MIN_FREE_AFTER_BYTES + copy.EXPECTED_BYTES["p1"] + 1,
             3, "GATE_REFUSED"),
            ("verify", FixtureRunner(bad_sha=True),
             copy.MIN_FREE_AFTER_BYTES + copy.EXPECTED_BYTES["p1"] + 1,
             4, "SHA256_MISMATCH"),
            ("unexpected", raises,
             copy.MIN_FREE_AFTER_BYTES + copy.EXPECTED_BYTES["p1"] + 1,
             3, "UNEXPECTED:RuntimeError"),
        )
        for name, runner, free, rc, reason in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as td:
                self.base = pathlib.Path(td) / "overseas"
                self.base.mkdir()
                status_path = self.seed_ok_status()
                result = copy.run_phase(
                    "p1", base=self.base, runner=runner, clock=lambda: P1_NOW,
                    free_bytes=free, run_id=f"failure-{name}",
                    config=P1_LEGACY_CONFIG)
                self.assertEqual((rc, reason), (result.code, result.reason))
                status = json.loads(status_path.read_text())
                self.assertEqual("2026-11-27T01:02:03+08:00", status["lastOkAt"])
                self.assertEqual((rc, "p1", reason),
                                 (status["rc"], status["phase"], status["result"]))
                self.assertEqual(P1_NOW.isoformat(), status["lastAttemptAt"])
                self.assertEqual([], list(status_path.parent.glob("*.tmp.*")))


if __name__ == "__main__":
    unittest.main()
