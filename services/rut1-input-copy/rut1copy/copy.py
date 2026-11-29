"""Atomic, non-overwriting, descriptor-bound RUT1 input delivery."""

import datetime as dt
import fcntl
import json
import os
import shutil
import stat
import subprocess
from dataclasses import dataclass, replace
from pathlib import Path, PurePosixPath

from . import forms, verify
from .securefs import Root, Tree, UnsafePath


MIN_FREE_AFTER_BYTES = 220_000_000_000
EXPECTED_BYTES = {"p1": 1_000_000_000, "p2": 10_000_000_000}
DEFAULT_BASE = Path("/srv/research-lane/overseas")
CST = dt.timezone(dt.timedelta(hours=8))
P2_DEADLINE = dt.datetime(2026, 12, 6, 11, 30, tzinfo=CST)
STATUS_RELATIVE = "research/rut1-input-copy.status.json"
RECEIPT = "RUT1_INPUT_COPY_RECEIPT_V1.json"
RECEIPT_PREFIX = "RUT1_INPUT_COPY_RECEIPT_V1"
CONFIG_MAX_BYTES = 4096


class ConfigRefused(ValueError):
    pass


@dataclass(frozen=True)
class RunResult:
    code: int
    reason: str
    receipt: Path | None = None
    plan: tuple[tuple[str, ...], ...] = ()


def _target_relative(phase: str) -> str:
    return "data/rut1-s8parity" if phase == "p1" else "data/rut1-s8parity-b/alpaca-1m"


def _stage_relative(phase: str, run_id: str, attempt_key: str | None = None) -> str:
    name = "rut1-s8parity.staging" if phase == "p1" else "rut1-s8parity-b.staging"
    if phase == "p1" and attempt_key is not None:
        return f"data/{name}/{attempt_key}/{run_id}"
    return f"data/{name}/{run_id}"


def _target(base: Path, phase: str) -> Path:
    return Path(base) / _target_relative(phase)


def _stage(base: Path, phase: str, run_id: str,
           attempt_key: str | None = None) -> Path:
    return Path(base) / _stage_relative(phase, run_id, attempt_key)


def _read_config(path: Path) -> dict:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK)
    except (OSError, TypeError, ValueError) as exc:
        raise ConfigRefused("config unavailable") from exc
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > CONFIG_MAX_BYTES:
            raise ConfigRefused("config is not a bounded regular file")
        raw = b""
        while len(raw) <= CONFIG_MAX_BYTES:
            block = os.read(fd, min(65536, CONFIG_MAX_BYTES + 1 - len(raw)))
            if not block:
                break
            raw += block
        if len(raw) > CONFIG_MAX_BYTES:
            raise ConfigRefused("config is too large")
    finally:
        os.close(fd)
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise ConfigRefused("config is not JSON") from exc
    return value


def _p1_runtime(config: dict | None, config_path: Path | None):
    if config is not None and config_path is not None:
        raise ConfigRefused("config has two authorities")
    if config_path is not None:
        config = _read_config(config_path)
    if type(config) is not dict or set(config) != {"p1Deadline"}:
        raise ConfigRefused("p1Deadline is the only accepted field")
    raw = config.get("p1Deadline")
    if type(raw) is not str or not raw or len(raw) > 64:
        raise ConfigRefused("p1Deadline is invalid")
    try:
        deadline = dt.datetime.fromisoformat(raw)
    except ValueError as exc:
        raise ConfigRefused("p1Deadline is invalid") from exc
    if deadline.tzinfo is None or deadline.utcoffset() is None:
        raise ConfigRefused("p1Deadline must be an instant")
    deadline = deadline.astimezone(CST)
    attempt_key = f"p1-{deadline.date().isoformat()}"
    receipt_name = f"{RECEIPT_PREFIX}.{attempt_key}.json"
    return deadline, raw, attempt_key, receipt_name


def _receipt_payload(phase: str, run_id: str, started: dt.datetime,
                     ended: dt.datetime, result: str, tree: Tree,
                     *, attempt_key: str | None = None,
                     deadline_text: str | None = None) -> dict:
    files = []
    for relative, kind in sorted(tree.entries().items()):
        if kind != "file" or PurePosixPath(relative).name.startswith(RECEIPT_PREFIX):
            continue
        files.append({
            "path": relative,
            "sha256": tree.digest(relative),
            "bytes": tree.lstat(relative).st_size,
        })
    payload = {
        "schema": "RUT1_INPUT_COPY_RECEIPT_V1", "phase": phase,
        "runId": run_id, "startedAt": started.isoformat(), "endedAt": ended.isoformat(),
        "forms": [operation.form_id for operation in forms.build_plan(phase, Path("/stage"))],
        "files": files, "result": result,
    }
    if attempt_key is not None:
        payload["attemptKey"] = attempt_key
        payload["deadline"] = deadline_text
    return payload


def _write_receipt(tree: Tree, phase: str, run_id: str, started: dt.datetime,
                   ended: dt.datetime, result: str, *, receipt_name: str = RECEIPT,
                   attempt_key: str | None = None,
                   deadline_text: str | None = None) -> None:
    tree.atomic_json(
        receipt_name,
        _receipt_payload(
            phase, run_id, started, ended, result, tree,
            attempt_key=attempt_key, deadline_text=deadline_text,
        ),
        0o444,
    )


def _receipt_path(base: Path, relative: str, receipt_name: str = RECEIPT) -> Path:
    return Path(base) / relative / receipt_name


def _complete_receipt(root: Root, target_relative: str, phase: str,
                      *, receipt_name: str = RECEIPT,
                      attempt_key: str | None = None) -> bool:
    try:
        with root.tree(target_relative) as target:
            payload = json.loads(target.read_bytes(receipt_name).decode("utf-8"))
    except (FileNotFoundError, OSError, UnsafePath, UnicodeError, json.JSONDecodeError):
        return False
    complete = (payload.get("schema"), payload.get("phase"), payload.get("result")) == (
        "RUT1_INPUT_COPY_RECEIPT_V1", phase, "COMPLETE")
    return complete and (attempt_key is None or payload.get("attemptKey") == attempt_key)


def _expected_target_entries(files: dict[str, str], phase: str) -> dict[str, str]:
    expected = {}
    for relative in files:
        parts = PurePosixPath(relative).parts
        for index in range(1, len(parts)):
            expected.setdefault(PurePosixPath(*parts[:index]).as_posix(), "dir")
        expected[relative] = "file"
    if phase == "p2":
        expected["alpaca-1m.RECEIPT.json"] = "file"
    return expected


def _move_without_overwrite(source: Tree, target: Tree,
                            files: dict[str, str], phase: str,
                            *, receipt_name: str = RECEIPT) -> bool:
    allowed = _expected_target_entries(files, phase)
    if phase == "p1":
        allowed[RECEIPT] = "file"
        allowed[receipt_name] = "file"
    for relative, kind in target.entries().items():
        if relative not in allowed or allowed[relative] != kind:
            return False
    for relative, expected_digest in files.items():
        existing = target.digest_existing(relative)
        if existing is not None and existing != expected_digest:
            return False
    for relative, expected_digest in files.items():
        if target.digest_existing(relative) is None:
            target.install_from(source, relative, expected_digest)
    return True


def _p2_receipt(target: Tree) -> None:
    entries = target.entries()
    payload = {
        "schema": "ALPACA_1M_COPY_RECEIPT_V1", "result": "PASS",
        "copies": {
            name: {
                "dataFiles": len([
                    path for path, kind in entries.items()
                    if kind == "file" and path.startswith(name + "/")
                    and path.endswith("/2026-11.jsonl.gz")
                ])
            }
            for name in ("raw", "all")
        },
    }
    target.atomic_json("alpaca-1m.RECEIPT.json", payload, 0o444)


def _subprocess_runner(operation: forms.Operation) -> int:
    return subprocess.run(
        operation.argv,
        check=False,
        pass_fds=operation.pass_fds,
    ).returncode


def _bound_operation(operation: forms.Operation, stage_path: Path, stage: Tree):
    """Bind a pull destination to a held directory descriptor."""
    if operation.destination is None:
        return operation, None
    relative = operation.destination.relative_to(stage_path)
    if operation.form_id == "R-16-SUMS":
        destination_tree = Tree(os.dup(stage.fd))
        bound_destination = Path(f"/proc/self/fd/{destination_tree.fd}") / relative.name
    else:
        destination_tree = stage.subtree(relative.as_posix(), create=True)
        bound_destination = Path(f"/proc/self/fd/{destination_tree.fd}")
    argv = list(operation.argv)
    argv[-1] = str(bound_destination)
    return replace(
        operation,
        argv=argv,
        destination=bound_destination,
        pass_fds=(destination_tree.fd,),
    ), destination_tree


def _status(root: Root, phase: str, code: int, result: str,
            attempted: dt.datetime, *, success=False) -> None:
    previous = root.read_json(STATUS_RELATIVE, {}) or {}
    last_ok = attempted.isoformat() if success else previous.get("lastOkAt")
    payload = {
        "schema": "RUT1_INPUT_COPY_STATUS_V1",
        "lastOkAt": last_ok,
        "lastAttemptAt": attempted.isoformat(),
        "phase": phase,
        "result": result,
        "rc": code,
    }
    root.atomic_json(STATUS_RELATIVE, payload)


def _finish(root: Root, phase: str, code: int, reason: str, attempted: dt.datetime,
            receipt: Path | None = None, plan=()) -> RunResult:
    _status(root, phase, code, reason, attempted, success=(code == 0))
    return RunResult(code, reason, receipt, plan)


def _run_phase(phase: str, *, base: Path, root: Root, runner, clock,
               free_bytes: int | None, run_id: str, rendered,
               deadline: dt.datetime, receipt_name: str = RECEIPT,
               attempt_key: str | None = None,
               deadline_text: str | None = None) -> RunResult:
    stage_relative = _stage_relative(phase, run_id, attempt_key)
    target_relative = _target_relative(phase)
    stage_path = _stage(base, phase, run_id, attempt_key)
    started = clock()
    if started >= deadline:
        root.ensure_dir(stage_relative)
        with root.tree(stage_relative) as stage:
            _write_receipt(
                stage, phase, run_id, started, started, "ABORTED",
                receipt_name=receipt_name, attempt_key=attempt_key,
                deadline_text=deadline_text,
            )
        return _finish(
            root, phase, 5, "DEADLINE", started,
            _receipt_path(base, stage_relative, receipt_name), rendered)
    if _complete_receipt(
            root, target_relative, phase,
            receipt_name=receipt_name, attempt_key=attempt_key):
        return _finish(
            root, phase, 0, "ALREADY_COMPLETE", started,
            _receipt_path(base, target_relative, receipt_name), rendered)
    if free_bytes is None:
        free_bytes = shutil.disk_usage(base).free
    if free_bytes < MIN_FREE_AFTER_BYTES + EXPECTED_BYTES[phase]:
        return _finish(root, phase, 3, "DISK_FLOOR", started, plan=rendered)

    root.ensure_dir("data")
    lock_fd = root.open_regular(
        "data/rut1-input-copy.lock",
        os.O_RDWR | os.O_CREAT,
        create_parents=True,
    )
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return _finish(root, phase, 75, "LOCKED", clock(), plan=rendered)
        root.ensure_dir(stage_relative)
        with root.tree(stage_relative) as stage:
            for operation in forms.build_plan(phase, stage_path):
                bound, destination_tree = _bound_operation(operation, stage_path, stage)
                try:
                    rc = runner(bound)
                finally:
                    if destination_tree is not None:
                        destination_tree.close()
                if rc == 126:
                    ended = clock()
                    _write_receipt(
                        stage, phase, run_id, started, ended, "PARTIAL",
                        receipt_name=receipt_name, attempt_key=attempt_key,
                        deadline_text=deadline_text,
                    )
                    return _finish(
                        root, phase, 3, "GATE_REFUSED", ended,
                        _receipt_path(base, stage_relative, receipt_name), rendered)
                if rc != 0:
                    ended = clock()
                    _write_receipt(
                        stage, phase, run_id, started, ended, "PARTIAL",
                        receipt_name=receipt_name, attempt_key=attempt_key,
                        deadline_text=deadline_text,
                    )
                    return _finish(
                        root, phase, 3, "PULL_REFUSED", ended,
                        _receipt_path(base, stage_relative, receipt_name), rendered)
                ended = clock()
                if ended >= deadline:
                    _write_receipt(
                        stage, phase, run_id, started, ended, "ABORTED",
                        receipt_name=receipt_name, attempt_key=attempt_key,
                        deadline_text=deadline_text,
                    )
                    return _finish(
                        root, phase, 5, "DEADLINE", ended,
                        _receipt_path(base, stage_relative, receipt_name), rendered)
            ended = clock()
            try:
                verified_files = verify.verify_tree(phase, stage)
            except verify.VerificationError as exc:
                reason = str(exc)
                _write_receipt(
                    stage, phase, run_id, started, ended, "PARTIAL",
                    receipt_name=receipt_name, attempt_key=attempt_key,
                    deadline_text=deadline_text,
                )
                code = 3 if reason == "APPLEDOUBLE_REFUSED" else 4
                return _finish(
                    root, phase, code, reason, ended,
                    _receipt_path(base, stage_relative, receipt_name), rendered)
            with root.tree(target_relative, create=True) as target:
                if not _move_without_overwrite(
                        stage, target, verified_files, phase,
                        receipt_name=receipt_name):
                    _write_receipt(
                        stage, phase, run_id, started, ended, "CONFLICT",
                        receipt_name=receipt_name, attempt_key=attempt_key,
                        deadline_text=deadline_text,
                    )
                    return _finish(
                        root, phase, 4, "CONFLICT", ended,
                        _receipt_path(base, stage_relative, receipt_name), rendered)
                if phase == "p2":
                    _p2_receipt(target)
                _write_receipt(
                    target, phase, run_id, started, ended, "COMPLETE",
                    receipt_name=receipt_name, attempt_key=attempt_key,
                    deadline_text=deadline_text,
                )
        return _finish(
            root, phase, 0, "COMPLETE", ended,
            _receipt_path(base, target_relative, receipt_name), rendered)
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(lock_fd)


def run_phase(phase: str, *, base: Path = DEFAULT_BASE, runner=_subprocess_runner,
              clock=lambda: dt.datetime.now(CST), free_bytes: int | None = None,
              run_id: str | None = None, check: bool = False,
              config: dict | None = None,
              config_path: Path | None = None) -> RunResult:
    if phase not in ("p1", "p2"):
        return RunResult(3, "INVALID_PHASE")
    base = Path(base)
    if check:
        run_id = run_id or "CHECK"
        stage_path = _stage(base, phase, run_id)
        plan = forms.build_plan(phase, stage_path)
        rendered = tuple(tuple(operation.argv) for operation in plan)
        return RunResult(0, "PLAN", plan=rendered)
    try:
        if phase == "p1":
            deadline, deadline_text, attempt_key, receipt_name = _p1_runtime(
                config, config_path)
        else:
            deadline, deadline_text, attempt_key, receipt_name = (
                P2_DEADLINE, None, None, RECEIPT)
    except ConfigRefused:
        attempted = clock()
        try:
            with Root(base) as root:
                return _finish(root, phase, 3, "CONFIG_REFUSED", attempted)
        except (UnsafePath, OSError):
            return RunResult(4, "UNSAFE_PATH")
    run_id = run_id or clock().strftime("%Y%m%dT%H%M%S%z")
    stage_path = _stage(base, phase, run_id, attempt_key)
    plan = forms.build_plan(phase, stage_path)
    rendered = tuple(tuple(operation.argv) for operation in plan)
    try:
        with Root(base) as root:
            try:
                return _run_phase(
                    phase,
                    base=base,
                    root=root,
                    runner=runner,
                    clock=clock,
                    free_bytes=free_bytes,
                    run_id=run_id,
                    rendered=rendered,
                    deadline=deadline,
                    receipt_name=receipt_name,
                    attempt_key=attempt_key,
                    deadline_text=deadline_text,
                )
            except Exception as exc:
                reason = "UNSAFE_PATH" if isinstance(exc, UnsafePath) else f"UNEXPECTED:{type(exc).__name__}"
                code = 4 if reason == "UNSAFE_PATH" else 3
                return _finish(root, phase, code, reason, clock(), plan=rendered)
    except (UnsafePath, OSError):
        return RunResult(4, "UNSAFE_PATH", plan=rendered)
