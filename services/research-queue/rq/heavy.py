"""Fail-closed supervisor primitives for HEAVY_RUN_SPEC_V1.

The module deliberately keeps every external operation injectable.  Tests use
only filesystem fixtures; production commands are reached only by ``run``.
"""
import dataclasses
import datetime as dt
import hashlib
import json
import os
import pathlib
import posixpath
import re
import subprocess
import time

from . import core, guard, runtime

GIB = 2 ** 30
FLOOR_GIB = 150
RESUME_MARGIN_GIB = 10
GUARD_CLEAR = dt.timedelta(minutes=60)
DRIVER_EXITS = frozenset((0, 3, 4, 64, 65, 66, 75))
GATE_INTERVAL_S = 60
GATE_FRESH_S = 180
# FREEZE_1 §4.2 step 6: the supervisor watches the running driver every 30 s.
WATCH_INTERVAL_S = 30
# The driver wait is finite (review 2250acd1 F1; plan-coord ruling on #245 (1): v1 values, revisit from measured
# run times; a timeout writes a ledger row and a P1 alert, never a silent kill).  72 h covers a cooperative driver that runs through a
# Fri 21:30 -> Mon 06:30 free span; past it the supervisor touches PAUSE, waits the stop lead, then kills.
DRIVER_TIMEOUT_S = 72 * 3600
DRIVER_STOP_GRACE_S = 1800
RO_ENV = "PGOPTIONS=-c default_transaction_read_only=on"
RO_PROBE_NETWORK = "container:a6r-postgres"
# plan-coord ruling on #245 (3): probe containers are kept (never removed); more than this many exited -> alert.
RO_PROBE_KEEP_ALERT_N = 50
HEAVY_ALERTS_FILE = "heavy-alerts.jsonl"
EVIDENCE_FILES = (
    "preflight.json", "ro-probe.json", "containers.json", "cleanup.json", "secret-scan.json",
    "floor.jsonl", "gates.jsonl", "driver-result.json",
)
MUTATION_INVARIANTS = {
    "BINARY_GIB", "UNKNOWN_IS_FALSE", "V2_GATES", "MISSING_INVALID", "COOPERATIVE_NOT_FROZEN",
    "CLEAN_STRAYS", "DB_PROBE_REQUIRED", "COMPARATOR_SHA", "YIELD_NOT_T1", "LEDGER_HASH_CHAIN",
}
FORBIDDEN_ROOTS = ("/srv/v6-prod", "/srv/research-lane2")
PRECONDITIONS = frozenset(("FILE_SHA", "JSON_FIELD_EQ", "JSON_TIME_AFTER", "TASK_COMPLETE", "NOT_BEFORE"))
COMMON_ROWS = frozenset(("H01", "H02", "H03", "H04", "H05", "H06", "H07", "H08"))
Q0_ROWS = frozenset(("Q01", "Q02"))
LAB_ROWS = frozenset(("L01", "L02", "L03", "L04"))


class HeavyRefused(Exception):
    def __init__(self, code, detail=None):
        super().__init__(code if detail is None else "%s:%s" % (code, detail))
        self.code = code
        self.detail = detail


@dataclasses.dataclass(frozen=True)
class DriverOutcome:
    result: str
    queue_state: str
    code: str
    count_t1: bool = False


class FakeServices:
    """Small deterministic pin service used by acceptance tests."""
    def __init__(self, image_digest=None):
        self._image_digest = image_digest
        self.driver_calls = []

    def image_digest(self, _name):
        return self._image_digest


class DefaultServices:
    def image_digest(self, name):
        r = subprocess.run(["docker", "image", "inspect", "--format", "{{.Id}}", name], capture_output=True, text=True, timeout=30)
        return r.stdout.strip() if r.returncode == 0 else None

    def available_bytes(self, path):
        return os.statvfs(path).f_bavail * os.statvfs(path).f_frsize

    def start_driver(self, argv, env, cwd):
        return subprocess.Popen(argv, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL)

    def poll_driver(self, proc):
        return proc.poll()

    def kill_driver(self, proc):
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=30)

    def inspect_containers(self, prefix):
        """Every running container with this task's prefix, with its network mode and environment."""
        out = []
        for name in self.list_containers(prefix):
            r = subprocess.run(["docker", "inspect", "--type", "container", name], capture_output=True, text=True, timeout=30)
            if r.returncode != 0:
                raise OSError("docker inspect failed: " + name)
            doc = (json.loads(r.stdout) or [{}])[0]
            out.append({
                "name": name,
                "network": (doc.get("HostConfig") or {}).get("NetworkMode"),
                "env": (doc.get("Config") or {}).get("Env") or [],
            })
        return out

    def ro_probe(self, spec, prefix, attempt):
        """FREEZE_1 §4.2 step 4: one-shot container, same pinned image and DB network, read-only PGOPTIONS.

        The probe program is the spec's pinned ``db.probe.argv`` (the run's own connection code inside the
        pinned image); it prints one JSON report line.  No pinned argv -> no report -> INVALID_RO_PROBE.
        (The argv source is under re-ruling by plan-coord; ops-coord 12-02 HOLD keeps it here for now.)
        The container is kept for evidence (never removed) and labelled with its attempt id.
        """
        argv = ((spec.get("db") or {}).get("probe") or {}).get("argv")
        image = ((spec.get("pins") or {}).get("image") or {}).get("digest")
        if not isinstance(argv, list) or not argv or not all(isinstance(x, str) for x in argv) or not image:
            return None
        attempt_id = "%s/%s" % (os.environ.get("RQ_TASK_ID", ""), pathlib.Path(attempt).name)
        name = "%sro-probe-%s" % (prefix, pathlib.Path(attempt).name)
        r = subprocess.run(
            ["docker", "run", "--name", name, "--label", "rq.ro-probe=1", "--label", "rq.attempt-id=" + attempt_id,
             "--network", RO_PROBE_NETWORK, "-e", RO_ENV, image] + argv,
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=300,
        )
        lines = r.stdout.strip().splitlines()
        if r.returncode != 0 or not lines:
            return None
        return json.loads(lines[-1])

    def count_exited_probe_containers(self):
        r = subprocess.run(
            ["docker", "ps", "-a", "-q", "--filter", "label=rq.ro-probe=1", "--filter", "status=exited"],
            capture_output=True, text=True, timeout=30,
        )
        if r.returncode != 0:
            raise OSError("docker ps -a failed")
        return len(r.stdout.split())

    def now_epoch(self):
        return time.time()

    def sleep(self, seconds):
        time.sleep(seconds)

    def start_gate_writer(self, path, interval_s):
        return subprocess.Popen(
            ["q0-host-gates.sh", str(path), str(interval_s)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    def gate_writer_alive(self, writer):
        return writer is not None and writer.poll() is None

    def stop_gate_writer(self, writer):
        if writer is None or writer.poll() is not None:
            return
        writer.terminate()
        try:
            writer.wait(timeout=10)
        except subprocess.TimeoutExpired:
            writer.kill()
            writer.wait(timeout=10)

    def list_containers(self, prefix):
        result = subprocess.run(
            ["docker", "ps", "--format", "{{.Names}}", "--filter", "name=^" + prefix],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if result.returncode != 0:
            raise OSError("docker ps failed")
        return [name for name in result.stdout.splitlines() if name.startswith(prefix)]

    def stop_container(self, name):
        result = subprocess.run(["docker", "stop", name], capture_output=True, text=True, timeout=30)
        if result.returncode != 0:
            raise OSError("docker stop failed: " + name)


def _sha(path):
    h = hashlib.sha256()
    with pathlib.Path(path).open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _json(path):
    try:
        return json.loads(pathlib.Path(path).read_text())
    except (OSError, ValueError, TypeError):
        return None


def _field(doc, dotted):
    cur = doc
    for part in str(dotted).split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None, False
        cur = cur[part]
    return cur, True


def _walk_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from _walk_strings(v)
    elif isinstance(value, list):
        for v in value:
            yield from _walk_strings(v)


def validate_spec(value):
    """Return closed refusal codes; an empty list means structurally usable."""
    if not isinstance(value, dict) or value.get("schema") != "HEAVY_RUN_SPEC_V1":
        return ["INVALID_PIN_SPEC"]
    required = ("pins", "preconditions", "db", "run_dirs", "acceptance", "budget")
    if any(k not in value for k in required):
        return ["INVALID_PIN_SPEC"]
    pins = value.get("pins") or {}
    if any(k not in pins for k in ("run_plan", "input_manifest", "code_tree", "image", "template", "driver")):
        return ["INVALID_PIN_SPEC"]
    if not isinstance(value.get("preconditions"), list) or not isinstance(value.get("run_dirs"), dict):
        return ["INVALID_PIN_SPEC"]
    if any(not isinstance(p, dict) or p.get("kind") not in PRECONDITIONS for p in value["preconditions"]):
        return ["INVALID_PIN_SPEC"]
    for s in _walk_strings(value):
        if s.startswith("/") and ".." in s.split("/"):
            return ["PATH_FORBIDDEN"]  # F4: no parent segments in any spec path
        n = "/" + posixpath.normpath(s).lstrip("/") if s.startswith("/") else s
        if any(n == p or n.startswith(p + "/") for p in FORBIDDEN_ROOTS):
            return ["PATH_FORBIDDEN"]
    if not value["run_dirs"] or any(not _plain_run_dir_name(v) for v in value["run_dirs"].values()):
        return ["INVALID_PIN_SPEC"]
    db = value.get("db")
    if isinstance(db, str):
        mode = db
    elif isinstance(db, dict):
        mode = db.get("mode")
    else:
        mode = None
    if mode not in ("NONE", "READ_ONLY"):
        return ["INVALID_PIN_SPEC"]
    template_id = ((pins.get("template") or {}).get("template_id"))
    rows = set((value.get("acceptance") or {}).get("rows") or [])
    required_rows = COMMON_ROWS | (LAB_ROWS if template_id == "T-HEAVY-LAB-E2E-V1-LINUX" else Q0_ROWS)
    if not required_rows <= rows:
        return ["INVALID_PIN_SPEC"]
    if template_id == "T-HEAVY-Q0-LANE-V1-LINUX" and not rows.intersection(("Q03", "Q04", "Q05")):
        return ["INVALID_PIN_SPEC"]
    if not re.fullmatch(r"[0-9a-f]{64}", str((pins.get("template") or {}).get("template_sha256") or "")):
        return ["INVALID_PIN_SPEC"]
    return []


def load_spec(cfg, spec_sha256, run_driver=None):
    """Read the canonical inbox path and verify its bytes before parsing."""
    if not re.fullmatch(r"[0-9a-f]{64}", str(spec_sha256 or "")):
        raise HeavyRefused("INVALID_PIN_SPEC")
    path = pathlib.Path(cfg.inbox_dir) / "heavy-specs" / (spec_sha256 + ".json")
    try:
        raw = path.read_bytes()
    except OSError:
        raise HeavyRefused("INVALID_PIN_SPEC")
    if hashlib.sha256(raw).hexdigest() != spec_sha256:
        raise HeavyRefused("INVALID_PIN_SPEC")
    try:
        value = json.loads(raw)
    except ValueError:
        raise HeavyRefused("INVALID_PIN_SPEC")
    errs = validate_spec(value)
    if errs:
        raise HeavyRefused(errs[0])
    return value, path


def _pin_file(entry, sha_key="sha256"):
    try:
        p = pathlib.Path(entry["path"])
        return p.is_file() and not p.is_symlink() and _sha(p) == entry[sha_key]
    except (KeyError, OSError, TypeError):
        return False


def check_pins(spec, services=None):
    services = services or DefaultServices()
    pins = spec.get("pins") or {}
    bad = []
    if not _pin_file(pins.get("run_plan") or {}):
        bad.append({"pin": "run_plan", "code": "INVALID_PIN_RUN_PLAN"})
    if not _pin_file(pins.get("input_manifest") or {}):
        bad.append({"pin": "input_manifest", "code": "INVALID_PIN_INPUT_MANIFEST"})
    tree = pins.get("code_tree") or {}
    tar_ok = _pin_file({"path": tree.get("path"), "sha256": tree.get("tar_sha256")})
    man_ok = _pin_file({"path": tree.get("manifest_path"), "sha256": tree.get("manifest_sha256")})
    if not (tar_ok and man_ok):
        bad.append({"pin": "code_tree", "code": "INVALID_PIN_CODE_TREE"})
    image = pins.get("image") or {}
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", str(image.get("digest") or "")) or services.image_digest(image.get("name")) != image.get("digest"):
        bad.append({"pin": "image", "code": "INVALID_PIN_IMAGE"})
    driver = pins.get("driver") or {}
    if not _pin_file(driver):
        bad.append({"pin": "driver", "code": "INVALID_PIN_DRIVER"})
    return bad


def validate_comparators(spec):
    for comp in ((spec.get("pins") or {}).get("driver") or {}).get("comparators") or []:
        if not _pin_file(comp):
            return "INVALID_PIN_COMPARATOR"
    return None


def check_preconditions(spec, conn, now):
    rows = []
    for p in spec.get("preconditions") or []:
        kind = p.get("kind")
        ok = False
        detail = {}
        try:
            if kind == "FILE_SHA":
                ok = _pin_file(p)
                detail["sha256"] = _sha(p["path"]) if pathlib.Path(p["path"]).is_file() else None
            elif kind == "JSON_FIELD_EQ":
                doc = _json(p.get("path"))
                got, present = _field(doc, p.get("field"))
                ok = present and got == p.get("value")
                detail["got"] = got if present else None
            elif kind == "JSON_TIME_AFTER":
                av, ap = _field(_json(p.get("path")), p.get("field"))
                bv, bp = _field(_json(p.get("other_path")), p.get("other_field"))
                ok = ap and bp and core.parse_iso(av) > core.parse_iso(bv)
            elif kind == "TASK_COMPLETE":
                row = conn.execute("select state from task where task_id=?", (p.get("task_id"),)).fetchone() if conn is not None else None
                ok = bool(row and row[0] == "COMPLETE")
            elif kind == "NOT_BEFORE":
                ok = now >= core.parse_iso(p.get("at"))
        except (OSError, ValueError, TypeError, KeyError):
            ok = False
        rows.append({"kind": kind, "pass": bool(ok), "detail": detail})
    return all(x["pass"] for x in rows), rows


def floor_allows(available_bytes, floor_gib=FLOOR_GIB, peak_bytes=0):
    return isinstance(available_bytes, int) and available_bytes >= int(floor_gib) * GIB + int(peak_bytes or 0)


def guard_resume_ready(now, last_trip, available_bytes, floor_gib=FLOOR_GIB):
    return now - last_trip >= GUARD_CLEAR and available_bytes >= (int(floor_gib) + RESUME_MARGIN_GIB) * GIB


def guard_terminal(stops):
    return "STOPPED_BY_GUARD_REPEATED" if int(stops) >= 3 else "GUARD_DISK_FLOOR"


def t1_terminal(attempts, budget):
    return "T1_BUDGET_EXHAUSTED" if int(attempts) > int(budget) else "T1_INTERRUPTED"


def _w23_probe_ok(report):
    """W23_RO_PROBE_V1 (V6 scripts/research/q0-snapshot/ro-probe.js, sha 0532e4c4; plan-coord re-ruling on #245):
    pass=true, every pool pass=true and transactionReadOnly "on", and every pool's write attempt REFUSED with 25006
    (ro-probe.js makes that write itself, per pool, in a rolled-back transaction).
    A W23 report without write evidence is not proof."""
    pools = report.get("pools")
    if report.get("pass") is not True or not isinstance(pools, list) or not pools:
        return False
    for pool in pools:
        if not isinstance(pool, dict) or pool.get("transactionReadOnly") != "on" or pool.get("pass") is not True:
            return False
        write = pool.get("writeAttempt")
        if not isinstance(write, dict) or write.get("result") != "REFUSED" or write.get("sqlstate") != "25006":
            return False
    return True


def validate_db_probe(report, db):
    mode = db if isinstance(db, str) else (db or {}).get("mode")
    if mode == "NONE":
        return None
    if not isinstance(report, dict):
        return "DB_NOT_READ_ONLY"
    if report.get("probe") == "W23_RO_PROBE_V1":
        return None if _w23_probe_ok(report) else "DB_NOT_READ_ONLY"
    source = report.get("source")
    if source == "WAIVED":
        waiver = (db or {}).get("waiver") if isinstance(db, dict) else None
        if isinstance(waiver, dict) and waiver.get("reason") and re.fullmatch(r"[0-9a-f]{64}", str(waiver.get("pinRecordSha256") or "")):
            return None
        return "DB_NOT_READ_ONLY"
    if source not in ("ROLE_DEFAULT", "OPTIONS"):
        return "DB_NOT_READ_ONLY"
    if report.get("transactionReadOnly") is not True or report.get("writeAttemptSqlstate") != "25006" or not report.get("role"):
        return "DB_NOT_READ_ONLY"
    return None


def _waiver_pinned(db):
    waiver = db.get("waiver") if isinstance(db, dict) else None
    return isinstance(waiver, dict) and bool(waiver.get("reason")) and bool(re.fullmatch(r"[0-9a-f]{64}", str(waiver.get("pinRecordSha256") or "")))


def supervisor_ro_probe(spec, services, prefix, attempt):
    """FREEZE_1 §4.2 step 4, before the gate writer and the driver.  Returns (status, report, error_code, probed)."""
    db = spec.get("db")
    mode = db if isinstance(db, str) else (db or {}).get("mode")
    if mode == "NONE":
        return "NOT_APPLICABLE", None, None, False
    if mode == "READ_ONLY" and _waiver_pinned(db):
        # NOTE_2: the pinned waiver record is the only exception to the probe.
        return "WAIVED", {"source": "WAIVED", "waiver": db["waiver"]}, None, False
    if mode != "READ_ONLY":
        return "FAIL", None, "INVALID_RO_PROBE", False
    try:
        report = services.ro_probe(spec, prefix, attempt)
    except (OSError, subprocess.SubprocessError, ValueError):
        report = None
    # Three checks: default_transaction_read_only = on, transaction_read_only = on, the write fails 25006.
    # A W23_RO_PROBE_V1 report carries its checks per pool (validate_db_probe).
    w23 = isinstance(report, dict) and report.get("probe") == "W23_RO_PROBE_V1"
    if (validate_db_probe(report, db) is not None or report.get("source") == "WAIVED"
            or (not w23 and report.get("defaultTransactionReadOnly") != "on")):
        return "FAIL", report, "INVALID_RO_PROBE", True
    return "PASS", report, None, True


def heavy_alert(cfg, code, priority, task, attempt, **detail):
    """Append one supervisor alert row; status.py surfaces every (code, task) in it.  Never silent."""
    _append_jsonl(pathlib.Path(cfg.state_dir) / HEAVY_ALERTS_FILE, {
        "code": code, "priority": priority, "task": task, "attempt": pathlib.Path(attempt).name,
        "at": core.iso(core.now_cst()), "detail": detail,
    })


def validate_containers(containers, prefix, writer, stop_exact):
    bad = []
    writer_name = (writer or {}).get("container") if isinstance(writer, dict) else None
    for item in containers or []:
        name = item.get("name")
        if not isinstance(name, str) or not name.startswith(prefix) or name == writer_name:
            continue
        if item.get("network") == "container:a6r-postgres":
            env = item.get("env") or []
            if not any(x == "PGOPTIONS=-c default_transaction_read_only=on" for x in env):
                stop_exact(name)
                bad.append(name)
    return bad


def cleanup_strays(names, prefix, stop_exact):
    for name in names or []:
        if isinstance(name, str) and name.startswith(prefix):
            stop_exact(name)


def gates_ready(path, now_epoch, writer_alive):
    try:
        age = now_epoch - pathlib.Path(path).stat().st_mtime
        return bool(writer_alive) and 0 <= age < 180
    except OSError:
        return False


def gates_cleanup_ok(writer_alive):
    return not writer_alive


def wait_for_fresh_gate(services, path, writer, timeout_s=GATE_FRESH_S):
    """Wait for this attempt's writer to make its gate fresh; a dead writer fails immediately."""
    deadline = services.now_epoch() + timeout_s
    while True:
        now_epoch = services.now_epoch()
        alive = services.gate_writer_alive(writer)
        if gates_ready(path, now_epoch, alive):
            return True
        if not alive or now_epoch >= deadline:
            return False
        services.sleep(min(1, max(0, deadline - now_epoch)))


def _append_jsonl(path, value):
    p = pathlib.Path(path)
    with p.open("a") as handle:
        handle.write(core.canonical(value) + "\n")
        handle.flush()
        os.fsync(handle.fileno())


def _ledger_stage(path, stage, **detail):
    entry = {"actor": "rq-heavy", "at": core.iso(core.now_cst()), "stage": stage}
    if detail:
        entry["detail"] = detail
    return append_ledger(path, entry)


def seal_evidence(attempt_dir, names=EVIDENCE_FILES):
    """Seal exactly the declared attempt evidence and write SHA256SUMS last."""
    root = pathlib.Path(attempt_dir)
    manifest = root / "SHA256SUMS"
    if manifest.exists():
        raise HeavyRefused("INVALID_EVIDENCE_ALREADY_SEALED")
    rows = []
    for name in sorted(names):
        path = root / name
        if not path.is_file() or path.is_symlink():
            raise HeavyRefused("INVALID_EVIDENCE_MISSING", name)
        path.chmod(0o444)
        rows.append("%s  %s" % (_sha(path), name))
    tmp = root / ".SHA256SUMS.tmp"
    with tmp.open("x") as handle:
        handle.write("\n".join(rows) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    tmp.chmod(0o444)
    os.replace(tmp, manifest)
    return manifest


def _container_names(items, prefix):
    names = []
    for item in items or []:
        name = item.get("name") if isinstance(item, dict) else item
        if isinstance(name, str) and name.startswith(prefix):
            names.append(name)
    return sorted(set(names))


def _write_terminal_evidence(attempt, services, prefix, writer, watch):
    """Stop owned children, record cleanup, preserve the driver result, and seal evidence.

    ``ro-probe.json`` was already written by the pre-driver probe; ``watch`` is the in-run watch record.
    """
    services.stop_gate_writer(writer)
    _append_jsonl(attempt / "gates.jsonl", {"stage": "STOPPED", "writer_alive": services.gate_writer_alive(writer)})
    observed = services.list_containers(prefix)
    stray = _container_names(observed, prefix)
    for name in stray:
        services.stop_container(name)
    remaining = _container_names(services.list_containers(prefix), prefix)
    _write_json(attempt / "containers.json", {
        "schema": "HEAVY_CONTAINERS_V1", "observed": observed,
        "watchViolations": watch["violations"], "watchErrors": watch["errors"],
    })
    _write_json(attempt / "cleanup.json", {
        "schema": "HEAVY_CLEANUP_V1",
        "gateWriterAlive": services.gate_writer_alive(writer),
        "strayContainersStopped": stray,
        "remainingContainers": remaining,
    })
    hits = guard.scan_secrets([attempt])
    _write_json(attempt / "secret-scan.json", {"schema": "HEAVY_SECRET_SCAN_V1", "hits": hits, "status": "PASS" if not hits else "FAIL"})
    driver_path = attempt / "driver-result.json"
    if not driver_path.is_file() or driver_path.is_symlink():
        raise HeavyRefused("INVALID_DRIVER_RESULT")
    manifest = seal_evidence(attempt)
    return {"manifest": manifest, "stray": stray, "remaining": remaining, "secret_hits": hits}


def classify_driver_result(result):
    if not isinstance(result, dict):
        return DriverOutcome("INVALID", "BLOCKED_DETERMINISTIC", "INVALID_DRIVER_RESULT")
    code, reason = result.get("exit"), str(result.get("reason") or "")
    if code == 0:
        return DriverOutcome("DONE", "EVIDENCE_WRITTEN", "HEAVY_EVIDENCE")
    if code == 3:
        return DriverOutcome("STOPPED_BY_GUARD", "WAITING_EXTERNAL", "GUARD_DISK_FLOOR")
    if code == 4:
        return DriverOutcome("WAITING", "WAITING_EXTERNAL", "GUARD_DISK_FLOOR")
    if code == 75:
        if reason.startswith("QUOTA"):
            return DriverOutcome("WAITING", "WAITING_QUOTA", "QUOTA")
        for name in ("WINDOW_YIELD", "DATA_NOT_READY", "GUARD_BRAKE", "TRL_RECEIPT"):
            if reason.startswith(name):
                return DriverOutcome("WAITING", "WAITING_EXTERNAL", name)
        return DriverOutcome("INVALID", "BLOCKED_DETERMINISTIC", "INVALID_DRIVER_REASON")
    if code == 65 and reason.split(":", 1)[0] == "RUN_DIR_EXISTS":
        return DriverOutcome("INVALID", "BLOCKED_DETERMINISTIC", "INVALID_RUN_DIR_REUSED")
    if code in (64, 65, 66):
        return DriverOutcome("INVALID", "BLOCKED_DETERMINISTIC", "INVALID_" + (reason.split(":", 1)[0] or "DRIVER_REFUSAL"))
    return DriverOutcome("INVALID", "BLOCKED_DETERMINISTIC", "INVALID_DRIVER_EXIT")


def _plain_run_dir_name(value):
    return (isinstance(value, str) and bool(value) and value not in (".", "..")
            and "/" not in value and "\\" not in value)


def resolve_run_dirs(spec, task_dir, *, require_exists):
    """Derive absolute lane paths after the driver; never store them in the spec."""
    root = pathlib.Path(task_dir)
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        raise HeavyRefused("INVALID_RUN_DIR")
    resolved = {}
    for role, raw in (spec.get("run_dirs") or {}).items():
        if not _plain_run_dir_name(raw):
            raise HeavyRefused("INVALID_PIN_SPEC")
        lane = root / raw
        if lane.is_symlink():
            raise HeavyRefused("INVALID_RUN_DIR_NAME")
        if require_exists and not lane.is_dir():
            raise HeavyRefused("INVALID_RUN_DIR_REUSED")
        resolved[role] = lane
    return resolved


def prepare_run_dirs(spec, task_dir, task_id, resume=False):
    """Prepare only the task marker. HEAVY_DRIVER_V1 owns every lane child."""
    root = pathlib.Path(task_dir)
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        return "INVALID_RUN_DIR_REUSED"
    if not (spec.get("run_dirs") or {}) or any(
            not _plain_run_dir_name(raw) for raw in (spec.get("run_dirs") or {}).values()):
        return "INVALID_PIN_SPEC"
    mark = root / "RQ_TASK.json"
    if mark.exists() or mark.is_symlink():
        if mark.is_symlink() or _json(mark) != {"task_id": task_id}:
            return "INVALID_RUN_DIR_REUSED"
    elif resume:
        return "INVALID_RUN_DIR_REUSED"
    else:
        try:
            with mark.open("x") as handle:
                handle.write(core.canonical({"task_id": task_id}))
                handle.flush()
                os.fsync(handle.fileno())
            mark.chmod(0o444)
        except FileExistsError:
            return "INVALID_RUN_DIR_REUSED"
    return None


def append_ledger(path, entry):
    path = pathlib.Path(path)
    prev = core.GENESIS
    seq = 1
    if path.exists() and path.stat().st_size:
        lines = path.read_text().splitlines()
        last = json.loads(lines[-1])
        prev, seq = last["hash"], int(last["seq"]) + 1
    body = dict(entry)
    body.update(seq=seq, prev_hash=prev)
    body["hash"] = core.sha256_hex(core.canonical([seq, entry, prev]))
    with path.open("a") as f:
        f.write(core.canonical(body) + "\n")
        f.flush()
        os.fsync(f.fileno())
    path.chmod(0o644)
    return body


def verify_ledger(path):
    prev = core.GENESIS
    try:
        for expected, line in enumerate(pathlib.Path(path).read_text().splitlines(), 1):
            row = json.loads(line)
            entry = {k: v for k, v in row.items() if k not in ("seq", "prev_hash", "hash")}
            want = core.sha256_hex(core.canonical([expected, entry, prev]))
            if row.get("seq") != expected or row.get("prev_hash") != prev or row.get("hash") != want:
                return False, expected
            prev = row["hash"]
    except (OSError, ValueError, TypeError):
        return False, 1
    return True, None


def _write_json(path, value, mode=0o444):
    path = pathlib.Path(path)
    path.write_text(core.canonical(value))
    path.chmod(mode)


def write_error(attempt_dir, error_class, code):
    p = pathlib.Path(attempt_dir) / "error.json"
    p.write_text(core.canonical({"class": error_class, "code": code}))
    return p


def run(cfg, spec_sha256, *, conn=None, resume=False, dry=False, services=None, now=None):
    """Execute a single supervised heavy attempt; returns the supervisor exit code.

    This path is intentionally conservative: every unimplemented or unverifiable
    production fact becomes a structured refusal, never a guessed success.
    """
    services = services or DefaultServices()
    now = now or core.now_cst()
    attempt = pathlib.Path(os.environ.get("RQ_ATTEMPT_DIR", ""))
    if not attempt.is_dir():
        raise HeavyRefused("INVALID_ATTEMPT_DIR")
    task_dir = pathlib.Path(os.environ.get("RQ_RUN_DIR", ""))
    if not task_dir.is_dir() or attempt.parent != task_dir:
        raise HeavyRefused("INVALID_RUN_DIR")
    resume_fact = runtime.has_prior_driver_result(attempt)
    resume_env = os.environ.get("RQ_RESUME")
    if resume_env not in ("0", "1") or (resume_env == "1") != resume_fact or bool(resume) != resume_fact:
        write_error(attempt, "D", "INVALID_RESUME_FACT")
        return 65
    ledger = task_dir / "RUN_LEDGER.jsonl"
    spec, spec_path = load_spec(cfg, spec_sha256)
    if cfg.blackouts_path:
        try:
            from . import pause
            pause.load_blackouts(cfg.blackouts_path)
        except pause.BlackoutsUnusable:
            write_error(attempt, "E", "BLACKOUTS_FILE_UNUSABLE")
            return 75
    preflight = {"schema": "HEAVY_PREFLIGHT_V1", "spec_sha256": spec_sha256, "pins": [], "preconditions": []}
    bad = check_pins(spec, services)
    comp = validate_comparators(spec)
    if comp:
        bad.append({"pin": "comparator", "code": comp})
    preflight["pins"] = bad
    ok, checks = check_preconditions(spec, conn, now)
    preflight["preconditions"] = checks
    _write_json(attempt / "preflight.json", preflight)
    _ledger_stage(ledger, "PREFLIGHT", pins_ok=not bad, preconditions_ok=ok, spec_sha256=spec_sha256)
    if bad:
        write_error(attempt, "D", bad[0]["code"])
        return 65
    if not ok:
        write_error(attempt, "E", "HEAVY_PRECONDITION")
        return 75
    available = services.available_bytes(cfg.lane1_path)
    peak = int((spec.get("budget") or {}).get("peak_bytes") or 0)
    (attempt / "floor.jsonl").write_text(core.canonical({"at": core.iso(now), "available_bytes": available, "floor_gib": FLOOR_GIB, "peak_bytes": peak}) + "\n")
    _ledger_stage(ledger, "FLOOR", available_bytes=available, floor_gib=FLOOR_GIB, peak_bytes=peak)
    if not floor_allows(available, FLOOR_GIB, peak):
        write_error(attempt, "E", "GUARD_DISK_FLOOR")
        return 4
    err = prepare_run_dirs(spec, task_dir, os.environ.get("RQ_TASK_ID", ""), resume=resume)
    if err:
        write_error(attempt, "D", err)
        return 65
    gates_file = os.environ.get("RQ_GATES_FILE")
    prefix = os.environ.get("RQ_CONTAINER_PREFIX")
    if not gates_file or not prefix:
        write_error(attempt, "D", "INVALID_GATE_ENV")
        return 65
    if pathlib.Path(gates_file).exists() or pathlib.Path(gates_file).is_symlink():
        write_error(attempt, "D", "INVALID_GATE_FILE_REUSED")
        return 65
    # plan-coord ruling on #245 (4): a live run without RQ_PAUSE_FILE fails closed; --dry only records it.
    notes = []
    if not os.environ.get("RQ_PAUSE_FILE"):
        if not dry:
            write_error(attempt, "D", "INVALID_PAUSE_ENV")
            return 65
        notes.append("NO_PAUSE_FILE")
    task_id = os.environ.get("RQ_TASK_ID", "")
    # F2: the read-only probe is the supervisor's and runs before the gate writer and the driver.
    probe_status, probe_report, probe_error, probed = supervisor_ro_probe(spec, services, prefix, attempt)
    _write_json(attempt / "ro-probe.json", {"schema": "HEAVY_RO_PROBE_V1", "status": probe_status, "report": probe_report})
    if probe_status != "NOT_APPLICABLE":
        _ledger_stage(ledger, "RO_PROBE", status=probe_status)
    if probed:
        # Ruling (3): probe containers are kept; too many exited ones (or an unknown count) raise an alert.
        try:
            kept = services.count_exited_probe_containers()
        except (OSError, subprocess.SubprocessError, ValueError):
            kept = None
        if not isinstance(kept, int) or kept > RO_PROBE_KEEP_ALERT_N:
            heavy_alert(cfg, "RQ_RO_PROBE_CONTAINERS", "P2", task_id, attempt, exited=kept, limit=RO_PROBE_KEEP_ALERT_N)
    if probe_error:
        write_error(attempt, "D", probe_error)
        return 65
    writer = None
    try:
        writer = services.start_gate_writer(gates_file, GATE_INTERVAL_S)
    except (OSError, subprocess.SubprocessError):
        write_error(attempt, "D", "INVALID_GATE_WRITER")
        return 65
    _append_jsonl(attempt / "gates.jsonl", {"stage": "STARTED", "interval_s": GATE_INTERVAL_S})
    _ledger_stage(ledger, "GATE_WRITER_STARTED", interval_s=GATE_INTERVAL_S)
    if not wait_for_fresh_gate(services, gates_file, writer):
        services.stop_gate_writer(writer)
        _append_jsonl(attempt / "gates.jsonl", {"stage": "STOPPED", "writer_alive": services.gate_writer_alive(writer)})
        write_error(attempt, "D", "INVALID_GATE_STALE")
        return 65
    _append_jsonl(attempt / "gates.jsonl", {"stage": "FRESH", "max_age_s": GATE_FRESH_S})
    _ledger_stage(ledger, "GATE_FRESH", max_age_s=GATE_FRESH_S)
    if dry:
        services.stop_gate_writer(writer)
        _append_jsonl(attempt / "gates.jsonl", {"stage": "STOPPED", "writer_alive": services.gate_writer_alive(writer)})
        _write_json(attempt / "result.json", {"schema": "HEAVY_DRY_RUN_V1", "status": "DRY_RUN_OK", "notes": notes})
        return 0
    driver = ((spec.get("pins") or {}).get("driver") or {}).get("path")
    env = {k: v for k, v in os.environ.items() if k in (
        "RQ_TASK_ID", "RQ_ATTEMPT_DIR", "RQ_RUN_DIR", "RQ_PAUSE_FILE", "RQ_GATES_FILE", "RQ_CONTAINER_PREFIX",
        "RQ_RESUME", "DOCKER_HOST", "LC_ALL", "LANG")}
    work = attempt / "work"
    work.mkdir(exist_ok=True)
    try:
        handle = services.start_driver([driver], env, work)
    except (OSError, subprocess.SubprocessError):
        services.stop_gate_writer(writer)
        _append_jsonl(attempt / "gates.jsonl", {"stage": "STOPPED", "writer_alive": services.gate_writer_alive(writer)})
        write_error(attempt, "D", "INVALID_DRIVER_LAUNCH")
        return 66
    rc, watch = watch_driver(attempt, ledger, services, cfg, prefix, handle)
    if rc is None:
        services.stop_gate_writer(writer)
        _append_jsonl(attempt / "gates.jsonl", {"stage": "STOPPED", "writer_alive": services.gate_writer_alive(writer)})
        try:
            cleanup_strays(services.list_containers(prefix), prefix, services.stop_container)
        except (OSError, subprocess.SubprocessError):
            pass
        write_error(attempt, "D", "INVALID_DRIVER_TIMEOUT")
        return 66
    _ledger_stage(ledger, "DRIVER_EXIT", exit=rc)
    result = _json(attempt / "driver-result.json")
    if not isinstance(result, dict) or result.get("exit") != rc or rc not in DRIVER_EXITS:
        services.stop_gate_writer(writer)
        _append_jsonl(attempt / "gates.jsonl", {"stage": "STOPPED", "writer_alive": services.gate_writer_alive(writer)})
        write_error(attempt, "D", "INVALID_DRIVER_RESULT")
        return 66
    outcome = classify_driver_result(result)
    _write_json(attempt / "result.json", {"schema": "HEAVY_SUPERVISOR_RESULT_V1", "outcome": dataclasses.asdict(outcome), "driver": result})
    terminal = _write_terminal_evidence(attempt, services, prefix, writer, watch)
    _ledger_stage(ledger, "TERMINAL_EVIDENCE", manifest_sha256=_sha(terminal["manifest"]), stray=terminal["stray"], remaining=terminal["remaining"])
    if terminal["stray"] or terminal["remaining"]:
        write_error(attempt, "D", "INVALID_STRAY_CONTAINER")
        return 65
    if watch["violations"]:
        write_error(attempt, "D", "INVALID_RW_DB_CONTAINER")
        return 65
    return rc


def _touch_pause(pause_file):
    if not pause_file:
        return False
    pathlib.Path(pause_file).touch(exist_ok=True)
    return True


def watch_driver(attempt, ledger, services, cfg, prefix, handle):
    """FREEZE_1 §4.2 step 6: wait for the driver with a finite timeout, watching every WATCH_INTERVAL_S.

    Disk below the floor (or unreadable) -> touch PAUSE, never kill.  A task-prefixed DB container without
    the read-only PGOPTIONS -> docker stop by exact name, recorded as a violation (INVALID after exit).
    Past DRIVER_TIMEOUT_S -> touch PAUSE; past the stop grace -> kill.  Returns (exit code or None, watch).
    """
    watch = {"violations": [], "errors": [], "floor_tripped": False, "timed_out": False}
    pause_file = os.environ.get("RQ_PAUSE_FILE")
    task_id = os.environ.get("RQ_TASK_ID", "")
    start = services.now_epoch()
    while True:
        rc = services.poll_driver(handle)
        if rc is not None:
            return rc, watch
        elapsed = services.now_epoch() - start
        if elapsed >= DRIVER_TIMEOUT_S:
            if not watch["timed_out"]:
                watch["timed_out"] = True
                _touch_pause(pause_file)
                _ledger_stage(ledger, "DRIVER_TIMEOUT", elapsed_s=int(elapsed), timeout_s=DRIVER_TIMEOUT_S)
                heavy_alert(cfg, "RQ_HEAVY_DRIVER_TIMEOUT", "P1", task_id, attempt, stage="TIMEOUT",
                            elapsed_s=int(elapsed), timeout_s=DRIVER_TIMEOUT_S)
            if elapsed >= DRIVER_TIMEOUT_S + DRIVER_STOP_GRACE_S:
                services.kill_driver(handle)
                _ledger_stage(ledger, "DRIVER_KILLED", elapsed_s=int(elapsed))
                heavy_alert(cfg, "RQ_HEAVY_DRIVER_TIMEOUT", "P1", task_id, attempt, stage="KILLED",
                            elapsed_s=int(elapsed), grace_s=DRIVER_STOP_GRACE_S)
                return None, watch
        try:
            available = services.available_bytes(cfg.lane1_path)
        except OSError:
            available = None
        below = not floor_allows(available, FLOOR_GIB)
        _append_jsonl(attempt / "floor.jsonl", {
            "stage": "WATCH", "at_epoch": services.now_epoch(), "available_bytes": available,
            "floor_gib": FLOOR_GIB, "below_floor": below,
        })
        if below:
            if not _touch_pause(pause_file):
                watch["errors"].append("NO_PAUSE_FILE")
            if not watch["floor_tripped"]:
                watch["floor_tripped"] = True
                _ledger_stage(ledger, "FLOOR_TRIP", available_bytes=available, floor_gib=FLOOR_GIB)
        stopped = []

        def stop_exact(name):
            stopped.append(name)
            services.stop_container(name)
        try:
            validate_containers(services.inspect_containers(prefix), prefix, None, stop_exact)
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            watch["errors"].append(str(exc)[:200])
        new = [name for name in stopped if name not in watch["violations"]]
        if new:
            watch["violations"].extend(new)
            _ledger_stage(ledger, "CONTAINER_VIOLATION", stopped=new)
        services.sleep(WATCH_INTERVAL_S)
