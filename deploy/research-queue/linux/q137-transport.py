#!/usr/bin/env python3
"""Linux receiver for the reviewed #122/#137 Mac->Linux state and sender channel.

  receive INBOX_ENTRY          verify one pushed bundle or observation and write
                               a create-only receipt (plus, for a bundle, the
                               derived snapshot document)
  verify-observation FILE --expect N
                               re-check a received observation for Phase 1
  shadow-reconcile SNAPSHOT DEST
                               Phase-1 rehearsal: publish the Mac agent state
                               create-only into a NEW Linux shadow directory
  dedupe-check BEFORE_STATE RUN_DIR
                               prove one no-egress dry-run engine pass over the
                               reconciled state re-keys, re-opens and sends nothing

A PHASE2_FINAL bundle yields FINAL_STATE_SNAPSHOT.json in the exact
Q137_FINAL_STATE_SNAPSHOT_V1 schema consumed by relay-alert-runtime-tools.py
final-reconcile; its transportReceiptSha256 is the sha256 of the RECEIPT.json
written here.  A PHASE1_REHEARSAL bundle never claims macSenderAbsent and
yields only PHASE1_SHADOW_SNAPSHOT.json, which final-reconcile refuses.

Never reads credential files.  Every inbox entry must be a 0700 directory of
0600 regular files owned by this user; symlinks, extra or duplicate entries,
sha mismatches, duplicate JSON keys and stale documents are refused.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import pathlib
import secrets
import stat
import sys
from datetime import datetime, timezone, timedelta


HERE = pathlib.Path(__file__).resolve().parent
MAX_AGE = timedelta(minutes=5)
MAX_SKEW = timedelta(minutes=1)
MAX_STATE_BYTES = 8 * 1024 * 1024
HEX = frozenset("0123456789abcdef")
BUNDLE_REHEARSAL = frozenset(("agent-state.json", "bundle.json", "SHA256SUMS"))
BUNDLE_FINAL = BUNDLE_REHEARSAL | {"mac-sender-observation.json"}
OBSERVATION_ONLY = frozenset(("OBSERVATION.json",))
OUTPUTS = frozenset(("RECEIPT.json", "FINAL_STATE_SNAPSHOT.json", "PHASE1_SHADOW_SNAPSHOT.json"))
OBSERVATION_KEYS = frozenset(("schema", "observedAt", "macSenders", "stdoutSha256"))
BUNDLE_KEYS = frozenset(("schema", "phase", "capturedAt", "agentStateSha256", "agentStateMtime",
                         "launchctlStdoutSha256", "macSendersLoaded", "macBootoutReadbackSha256"))


def _tools():
    """The canonical create/validate/publish helpers (no duplicate logic)."""
    spec = importlib.util.spec_from_file_location(
        "q137_runtime_tools_for_transport", HERE / "relay-alert-runtime-tools.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TOOLS = _tools()


def _no_duplicates(pairs):
    keys = [key for key, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("DUPLICATE_JSON_KEY")
    return dict(pairs)


def _json(raw, code):
    try:
        return json.loads(raw, object_pairs_hook=_no_duplicates)
    except ValueError as exc:
        if str(exc) == "DUPLICATE_JSON_KEY":
            raise ValueError(code + "_DUPLICATE_KEY") from None
        raise ValueError(code + "_INVALID") from None


def _is_hex64(value):
    return isinstance(value, str) and len(value) == 64 and set(value) <= HEX


def _time(value, code, now):
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        raise ValueError(code + "_TIME_INVALID") from None
    if parsed.tzinfo is None or parsed.astimezone(timezone.utc) > now + MAX_SKEW:
        raise ValueError(code + "_TIME_INVALID")
    if parsed.astimezone(timezone.utc) < now - MAX_AGE:
        raise ValueError(code + "_STALE")
    return parsed.astimezone(timezone.utc)


def _open_entry(path):
    path = pathlib.Path(path)
    parent, name = TOOLS._parent_fd(path)
    try:
        try:
            fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0),
                         dir_fd=parent)
        except OSError:
            raise ValueError("INBOX_ENTRY_INVALID") from None
    finally:
        os.close(parent)
    row = os.fstat(fd)
    if (not stat.S_ISDIR(row.st_mode) or stat.S_IMODE(row.st_mode) != 0o700 or
            row.st_uid != os.geteuid()):
        os.close(fd)
        raise ValueError("INBOX_ENTRY_OWNER_MODE_INVALID")
    return fd


def _read_member(dir_fd, name, maximum):
    try:
        return TOOLS._read(dir_fd, name, maximum=maximum)
    except OSError:
        # O_NOFOLLOW refuses a symlink with ELOOP.
        raise ValueError("INBOX_MEMBER_INVALID:" + name) from None
    except ValueError as exc:
        raise ValueError(str(exc) + ":" + name) from None


def validate_observation(raw, now=None):
    now = now or datetime.now(timezone.utc)
    doc = _json(raw, "OBSERVATION")
    if (not isinstance(doc, dict) or set(doc) != OBSERVATION_KEYS or
            doc["schema"] != "Q137_MAC_SENDER_OBSERVATION_V1" or
            not isinstance(doc["macSenders"], int) or isinstance(doc["macSenders"], bool) or
            doc["macSenders"] < 0 or not _is_hex64(doc["stdoutSha256"])):
        raise ValueError("OBSERVATION_INVALID")
    _time(doc["observedAt"], "OBSERVATION", now)
    return doc


def _receive_observation(fd, now):
    raw = _read_member(fd, "OBSERVATION.json", 4096)
    doc = validate_observation(raw, now)
    receipt = {"schema": "Q137_TRANSPORT_RECEIPT_V1", "kind": "MAC_SENDER_OBSERVATION",
               "receivedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
               "files": {"OBSERVATION.json": hashlib.sha256(raw).hexdigest()}}
    TOOLS._create(fd, "RECEIPT.json", _dump(receipt))
    return "RECEIVED_OBSERVATION macSenders=%d" % doc["macSenders"]


def _dump(doc):
    return (json.dumps(doc, sort_keys=True, separators=(",", ":")) + "\n").encode()


def _receive_bundle(fd, names, now):
    sums_raw = _read_member(fd, "SHA256SUMS", 4096)
    try:
        sums_text = sums_raw.decode("ascii")
    except UnicodeDecodeError:
        raise ValueError("BUNDLE_SUMS_INVALID") from None
    listed = {}
    for line in sums_text.splitlines():
        digest, sep, name = line.partition("  ")
        if not sep or not _is_hex64(digest) or name in listed or name not in BUNDLE_FINAL:
            raise ValueError("BUNDLE_SUMS_INVALID")
        listed[name] = digest
    if set(listed) | {"SHA256SUMS"} != names:
        raise ValueError("BUNDLE_SUMS_SET_MISMATCH")
    raws = {}
    for name, digest in listed.items():
        raws[name] = _read_member(fd, name, MAX_STATE_BYTES)
        if hashlib.sha256(raws[name]).hexdigest() != digest:
            raise ValueError("BUNDLE_SHA_MISMATCH:" + name)
    bundle = _json(raws["bundle.json"], "BUNDLE")
    if (not isinstance(bundle, dict) or set(bundle) != BUNDLE_KEYS or
            bundle["schema"] != "Q137_MAC_STATE_BUNDLE_V1" or
            bundle["phase"] not in ("PHASE1_REHEARSAL", "PHASE2_FINAL") or
            bundle["agentStateSha256"] != listed["agent-state.json"] or
            not _is_hex64(bundle["launchctlStdoutSha256"]) or
            not isinstance(bundle["macSendersLoaded"], int) or
            isinstance(bundle["macSendersLoaded"], bool)):
        raise ValueError("BUNDLE_INVALID")
    captured = _time(bundle["capturedAt"], "BUNDLE", now)
    state = _json(raws["agent-state.json"], "AGENT_STATE")
    TOOLS._validate_agent_state(state)
    final = bundle["phase"] == "PHASE2_FINAL"
    if final:
        if names != BUNDLE_FINAL or bundle["macSendersLoaded"] != 0:
            raise ValueError("FINAL_BUNDLE_SENDER_NOT_ZERO")
        observation = validate_observation(raws["mac-sender-observation.json"], now)
        if observation["macSenders"] != 0:
            raise ValueError("FINAL_BUNDLE_SENDER_NOT_ZERO")
        if bundle["macBootoutReadbackSha256"] != listed["mac-sender-observation.json"]:
            raise ValueError("FINAL_BUNDLE_READBACK_MISMATCH")
        observed = datetime.fromisoformat(observation["observedAt"].replace("Z", "+00:00"))
        mtime = datetime.fromisoformat(bundle["agentStateMtime"].replace("Z", "+00:00"))
        if int(mtime.timestamp()) > observed.timestamp() or captured < observed:
            raise ValueError("MAC_STATE_CHANGED_AFTER_BOOTOUT")
    elif names != BUNDLE_REHEARSAL or bundle["macBootoutReadbackSha256"] is not None:
        raise ValueError("BUNDLE_INVALID")
    receipt = {"schema": "Q137_TRANSPORT_RECEIPT_V1", "kind": bundle["phase"],
               "receivedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
               "files": {name: listed[name] for name in sorted(listed)},
               "sumsSha256": hashlib.sha256(sums_raw).hexdigest()}
    receipt_raw = _dump(receipt)
    TOOLS._create(fd, "RECEIPT.json", receipt_raw)
    receipt_sha = hashlib.sha256(receipt_raw).hexdigest()
    if final:
        snapshot = {"schema": "Q137_FINAL_STATE_SNAPSHOT_V1", "capturedAt": bundle["capturedAt"],
                    "macSenderAbsent": True, "capturedAfterBootout": True,
                    "macBootoutReadbackSha256": bundle["macBootoutReadbackSha256"],
                    "transportReceiptSha256": receipt_sha, "agentState": state}
        TOOLS._create(fd, "FINAL_STATE_SNAPSHOT.json", _dump(snapshot))
    else:
        snapshot = {"schema": "Q137_PHASE1_SHADOW_SNAPSHOT_V1", "capturedAt": bundle["capturedAt"],
                    "macSenderAbsent": False, "transportReceiptSha256": receipt_sha,
                    "agentState": state}
        TOOLS._create(fd, "PHASE1_SHADOW_SNAPSHOT.json", _dump(snapshot))
    os.fsync(fd)
    return "RECEIVED_%s incidents=%d" % (bundle["phase"], len(state["incidents"]))


def receive(entry, now=None):
    now = now or datetime.now(timezone.utc)
    fd = _open_entry(entry)
    try:
        names = set(os.listdir(fd))
        if names & OUTPUTS:
            raise ValueError("INBOX_ALREADY_RECEIVED")
        for name in names:
            row = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(row.st_mode):
                raise ValueError("INBOX_MEMBER_INVALID:" + name)
        if names == OBSERVATION_ONLY:
            return _receive_observation(fd, now)
        if names in (BUNDLE_REHEARSAL, BUNDLE_FINAL):
            return _receive_bundle(fd, names, now)
        raise ValueError("INBOX_ENTRY_SET_INVALID")
    finally:
        os.close(fd)


def verify_observation(path, expect, now=None):
    parent, name = TOOLS._parent_fd(path)
    try:
        raw = _read_member(parent, name, 4096)
    finally:
        os.close(parent)
    doc = validate_observation(raw, now)
    if doc["macSenders"] != expect:
        raise ValueError("MAC_SENDER_COUNT_UNEXPECTED")
    return "OBSERVATION_OK macSenders=%d" % doc["macSenders"]


def shadow_reconcile(source, dest, now=None):
    """Create a NEW shadow state directory; a replay is refused, never merged."""
    now = now or datetime.now(timezone.utc)
    parent, name = TOOLS._parent_fd(source)
    try:
        doc = _json(_read_member(parent, name, MAX_STATE_BYTES), "SHADOW_SNAPSHOT")
    finally:
        os.close(parent)
    if (not isinstance(doc, dict) or set(doc) != {
            "schema", "capturedAt", "macSenderAbsent", "transportReceiptSha256", "agentState"} or
            doc["schema"] != "Q137_PHASE1_SHADOW_SNAPSHOT_V1" or doc["macSenderAbsent"] is not False or
            not _is_hex64(doc["transportReceiptSha256"])):
        raise ValueError("SHADOW_SNAPSHOT_INVALID")
    _time(doc["capturedAt"], "SHADOW_SNAPSHOT", now)
    TOOLS._validate_agent_state(doc["agentState"])
    dest_parent, dest_name = TOOLS._parent_fd(dest, create=True)
    tmp = ".q122-shadow-" + secrets.token_hex(12)
    try:
        try:
            os.stat(dest_name, dir_fd=dest_parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError("SHADOW_ALREADY_RECONCILED")
        os.mkdir(tmp, 0o700, dir_fd=dest_parent)
        tmp_fd = os.open(tmp, os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0),
                         dir_fd=dest_parent)
        try:
            TOOLS._create(tmp_fd, "agent-state.json", _dump(doc["agentState"]))
            TOOLS._create(tmp_fd, ".q122-phase1-shadow",
                          (doc["transportReceiptSha256"] + "\n").encode())
            os.fsync(tmp_fd)
        finally:
            os.close(tmp_fd)
        TOOLS._rename_noreplace(dest_parent, tmp, dest_name)
        tmp = None
        os.fsync(dest_parent)
    finally:
        if tmp is not None:
            for leftover in ("agent-state.json", ".q122-phase1-shadow"):
                try:
                    os.unlink(os.path.join(tmp, leftover), dir_fd=dest_parent)
                except FileNotFoundError:
                    pass
            try:
                os.rmdir(tmp, dir_fd=dest_parent)
            except FileNotFoundError:
                pass
        os.close(dest_parent)
    incidents = doc["agentState"]["incidents"]
    open_n = sum(1 for row in incidents.values() if row["status"] == "open")
    return "SHADOW_CREATED incidents=%d open=%d" % (len(incidents), open_n)


def _load_state(path):
    parent, name = TOOLS._parent_fd(path)
    try:
        doc = _json(_read_member(parent, name, MAX_STATE_BYTES), "AGENT_STATE")
    finally:
        os.close(parent)
    TOOLS._validate_agent_state(doc)
    return doc


def dedupe_check(before, run_dir):
    """Compare Mac state BEFORE with one no-egress dry-run engine pass in RUN_DIR.

    Refuses when an open Mac incident is re-keyed (a new open key with the same
    rule and source), re-opened (firstSeenAt changed), or when the pass wrote
    any message at all: live, a re-send of a Mac key, or any other dry-run send.
    """
    old = _load_state(before)["incidents"]
    run = pathlib.Path(run_dir)
    new = _load_state(run / "agent-state.json")["incidents"]
    mac_open = {key: row for key, row in old.items() if row["status"] == "open"}
    identity = {(row["rule"], row["source"]) for row in mac_open.values()}
    for key in sorted(new):
        row = new[key]
        if key not in old and row["status"] == "open" and (row["rule"], row["source"]) in identity:
            raise ValueError("DUPLICATE_INCIDENT_REKEYED:" + key)
    for key in sorted(mac_open):
        if key in new and new[key]["firstSeenAt"] != mac_open[key]["firstSeenAt"]:
            raise ValueError("MAC_INCIDENT_REOPENED:" + key)
    parent, name = TOOLS._parent_fd(run / "messages.jsonl")
    try:
        try:
            raw = TOOLS._read(parent, name, maximum=MAX_STATE_BYTES, require_0600=False)
        except FileNotFoundError:
            raw = b""
    finally:
        os.close(parent)
    rows = []
    for line in raw.splitlines():
        if line.strip():
            row = _json(line, "MESSAGE")
            if not isinstance(row, dict) or not isinstance(row.get("keys"), list):
                raise ValueError("MESSAGE_INVALID")
            rows.append(row)
    for row in rows:
        if row.get("mode") != "dry-run":
            raise ValueError("LIVE_SEND_IN_DRY_RUN")
    for row in rows:
        if set(row["keys"]) & set(mac_open):
            raise ValueError("MAC_INCIDENT_WOULD_RESEND")
    if rows:
        raise ValueError("DRY_RUN_WOULD_SEND:%d" % len(rows))
    after_open = sum(1 for row in new.values() if row["status"] == "open")
    return "NO_DUPLICATE macOpen=%d afterOpen=%d messages=0" % (len(mac_open), after_open)


def main(argv=None):
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    rec = sub.add_parser("receive")
    rec.add_argument("entry")
    obs = sub.add_parser("verify-observation")
    obs.add_argument("path"); obs.add_argument("--expect", type=int, required=True)
    shadow = sub.add_parser("shadow-reconcile")
    shadow.add_argument("source"); shadow.add_argument("dest")
    dedupe = sub.add_parser("dedupe-check")
    dedupe.add_argument("before"); dedupe.add_argument("run_dir")
    args = parser.parse_args(argv)
    try:
        if args.command == "receive":
            result = receive(args.entry)
        elif args.command == "verify-observation":
            result = verify_observation(args.path, args.expect)
        elif args.command == "dedupe-check":
            result = dedupe_check(args.before, args.run_dir)
        else:
            result = shadow_reconcile(args.source, args.dest)
    except (OSError, ValueError) as exc:
        print(type(exc).__name__ + ":" + str(exc), file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
