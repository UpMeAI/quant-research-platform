#!/usr/bin/env python3
"""Generate the append-only-ledger projection of the frozen master table."""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from zoneinfo import ZoneInfo


SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from mtl import config, coverage, disclosure, fed, ledgers, newrows, pins, registry, render, selfcheck, writer
from mtl.errors import MtlError


def _read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def _registry(path):
    try:
        return [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line]
    except FileNotFoundError:
        return []


def _pin_values():
    return {
        "frozen_rev": int(pins.FROZEN_REV),
        "frozen_json_sha256": pins.FROZEN_JSON_SHA256,
        "frozen_md_sha256": pins.FROZEN_MD_SHA256,
        "join_map_sha256": pins.JOIN_MAP_SHA256,
        "tstart_registry_sha256": pins.TSTART_REGISTRY_SHA256,
    }


def _ledger_lines(records):
    values = {}
    for name, rows in records.items():
        for row in rows:
            values[(name, row["_line_no"])] = {
                "result_id": row.get("result_id"), "line_sha256": row["_line_sha256"],
            }
    return values


def _ledger_facts(state):
    return [dict({"path": name}, **fact) for name, fact in sorted(state.get("ledgers", {}).items())]


def _latest_record_date(records, fallback):
    values = []
    for ledger_records in records.values():
        for record in ledger_records:
            for key in ("sealed_on", "locked_at", "registered_at", "created_at", "timestamp"):
                value = record.get(key)
                if isinstance(value, str) and value:
                    values.append(value[:10])
    return max(values) if values else fallback


def _append_registry(lines, new_rows, revision, qrp_commit):
    previous = lines[-1]["line_sha256"] if lines else registry.ZERO_SHA256
    output = list(lines)
    known = {line.get("row_id") for line in lines}
    for row in new_rows:
        if row["id"] in known:
            continue
        source = row["_registry_source"]
        join = newrows.registry_join(row["id"], source)
        line = registry.auto_line(row["id"], len(output) + 1, revision, row["market"], source,
                                  previous, qrp_commit, join=join)
        output.append(line)
        known.add(row["id"])
        previous = line["line_sha256"]
    return output


def _registry_bytes(lines):
    return b"".join((json.dumps(line, ensure_ascii=False, separators=(",", ":")) + "\n").encode() for line in lines)


def run(args):
    cfg = config.load(args.config)
    root = Path(cfg["root"])
    frozen_dir = Path(cfg["frozen_dir"])
    pin_values = _pin_values()
    raw_json = (frozen_dir / f"FROZEN_REV{pins.FROZEN_REV}.json").read_bytes()
    raw_md = (frozen_dir / f"FROZEN_REV{pins.FROZEN_REV}.md").read_bytes()
    render.frozen_only(raw_json, raw_md, pin_values)
    if args.frozen_only:
        now = datetime.now(ZoneInfo("Asia/Shanghai")).isoformat()
        status = {"schema": "MASTER_TABLE_RUN_STATUS_V1", "ran_at": now,
                  "evaluatedOn": args.evaluated_on, "result": "NO_CHANGE",
                  "code": "FROZEN_ONLY", "rev": int(pins.FROZEN_REV), "inputs": []}
        writer.publish(root, int(pins.FROZEN_REV), raw_json, raw_md, status,
                       {"rev": int(pins.FROZEN_REV), "digest": None, "ledgers": {}})
        return 0
    frozen = json.loads(raw_json)
    live_json_path = root / "live" / f"{writer.BASE}.json"
    live_md_path = root / "live" / f"{writer.BASE}.md"
    if live_json_path.exists():
        render.verify_live_frozen(frozen, json.loads(live_json_path.read_text(encoding="utf-8")),
                                  int(pins.FROZEN_REV))
    if live_md_path.exists():
        render.verify_frozen_md(live_md_path.read_bytes(), raw_md, int(pins.FROZEN_REV))
    joins = json.loads((frozen_dir / "JOIN_MAP_V1.json").read_text(encoding="utf-8"))
    state = _read_json(root / "state" / "last_run.json", {}) or {}
    rows = _registry(root / "state" / "ROW_REGISTRY_V1.jsonl")
    if not rows:
        raise MtlError("ROW_REGISTRY_NOT_SEEDED", 3)
    records, ledger_state = ledgers.read(cfg, state)
    registry.verify(rows, _ledger_lines(records), int(pins.FROZEN_REV))
    evaluated_on = args.evaluated_on or datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
    projections, new_rows, unjoined = fed.build(frozen, joins, records, rows, evaluated_on)
    last_rev = int(state.get("rev") or pins.FROZEN_REV)
    candidate_rev = last_rev + 1
    next_registry = _append_registry(rows, new_rows, candidate_rev, cfg.get("qrp_commit", "UNKNOWN"))
    disclosures = disclosure.for_rows(projections, new_rows, records,
                                      cfg.get("post_round_root") or disclosure.DEFAULT_ROOT)
    review_coverage = None
    review = cfg.get("review_coverage")
    if review:
        row_ids = [row["id"] for row in frozen["items"]] + [row["id"] for row in new_rows]
        review_coverage = coverage.build(review["week_file"], review["map_file"], row_ids)
    candidate = render.build(frozen, raw_md, projections, new_rows, unjoined,
                             _ledger_facts(ledger_state), pin_values, evaluated_on,
                             candidate_rev, next_registry,
                             as_of=_latest_record_date(records, frozen.get("asOf")),
                             disclosures=disclosures, review_coverage=review_coverage)
    previous_digest = state.get("digest")
    digest = candidate.document["ledgerOverlay"]["digest"]
    result = "NO_CHANGE" if previous_digest == digest else "NEW_REV"
    effective_rev = last_rev if result == "NO_CHANGE" else candidate_rev
    now = datetime.now(ZoneInfo("Asia/Shanghai")).isoformat()
    status = {"schema": "MASTER_TABLE_RUN_STATUS_V1", "ran_at": now,
              "evaluatedOn": evaluated_on, "result": result, "code": "OK",
              "rev": effective_rev, "inputs": candidate.document["ledgerOverlay"]["ledgers"]}
    if result == "NO_CHANGE":
        writer.write_status(root, status)
        return 0
    selfcheck.check(candidate.document, candidate.md_bytes,
                    [row["id"] for row in frozen["items"]],
                    [line["row_id"] for line in next_registry],
                    frozen_md=raw_md, frozen_rev=int(pins.FROZEN_REV))
    registry_path = root / "state" / "ROW_REGISTRY_V1.jsonl"
    registry_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=registry_path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(_registry_bytes(next_registry)); stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(registry_path)
    finally:
        if temporary is not None:
            try:
                temporary.unlink()
            except FileNotFoundError:
                pass
    state_dir = os.open(registry_path.parent, os.O_RDONLY)
    try:
        os.fsync(state_dir)
    finally:
        os.close(state_dir)
    last_run = dict(ledger_state, rev=candidate_rev, digest=digest)
    writer.publish(root, candidate_rev, candidate.json_bytes, candidate.md_bytes, status, last_run)
    return 0


def _record_failure(args, code):
    try:
        cfg = config.load(args.config)
        writer.write_status(cfg["root"], {
            "schema": "MASTER_TABLE_RUN_STATUS_V1",
            "ran_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(),
            "evaluatedOn": args.evaluated_on,
            "result": "FAILED", "code": code, "rev": None, "inputs": [],
        })
    except Exception:
        pass
    print(code, file=sys.stderr)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    parser.add_argument("--evaluated-on")
    parser.add_argument("--frozen-only", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args(argv)
    if args.evaluated_on:
        try:
            datetime.strptime(args.evaluated_on, "%Y-%m-%d")
        except ValueError:
            parser.error("--evaluated-on must be YYYY-MM-DD")
    try:
        if args.check:
            with tempfile.TemporaryDirectory() as td:
                raw = config.load(args.config)
                scratch_root = Path(td) / "root"
                real_root = Path(raw["root"])
                if real_root.exists():
                    shutil.copytree(real_root, scratch_root)
                else:
                    scratch_root.mkdir()
                raw["root"] = str(scratch_root)
                raw["allowed_roots"] = list(raw.get("allowed_roots", [])) + [str(scratch_root)]
                config_path = Path(td) / "config.json"
                config_path.write_text(json.dumps(raw), encoding="utf-8")
                args.config = str(config_path)
                return run(args)
        cfg = config.load(args.config)
        with writer.locked(cfg["root"]):
            return run(args)
    except MtlError as exc:
        _record_failure(args, exc.code)
        return exc.exit_code
    except Exception as exc:
        _record_failure(args, f"UNEXPECTED:{type(exc).__name__}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
