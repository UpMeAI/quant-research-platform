#!/usr/bin/env python3
"""Create-only #137 runtime artifacts; no credential or network access."""
import argparse
import ctypes
import hashlib
import json
import os
import pathlib
import secrets
import stat
import sys
from datetime import datetime, timezone, timedelta


MAX_STATE_BYTES = 8 * 1024 * 1024


def empty_agent_state():
    return {"schema": "ALERT_AGENT_STATE_V1", "incidents": {}, "held": {},
            "history": [], "lastAlertAt": {}, "knownFailures": {}, "runs": 0,
            "sourceAt": {}}


def _parent_fd(path, create=False):
    path = pathlib.Path(path)
    if not path.is_absolute():
        raise ValueError("PATH_NOT_ABSOLUTE")
    flags = getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open("/", flags)
    try:
        for part in path.parts[1:-1]:
            try:
                child = os.open(part, flags, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, 0o700, dir_fd=fd)
                child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        parent = os.open(".", os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)
        os.close(fd)
        return parent, path.name
    except Exception:
        os.close(fd)
        raise


def _read(parent, name, maximum=MAX_STATE_BYTES, require_0600=True):
    flags = os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(name, flags, dir_fd=parent)
    try:
        row = os.fstat(fd)
        if not stat.S_ISREG(row.st_mode) or row.st_size > maximum:
            raise ValueError("SOURCE_METADATA_INVALID")
        if require_0600 and (stat.S_IMODE(row.st_mode) != 0o600 or row.st_uid != os.geteuid()):
            raise ValueError("SOURCE_OWNER_MODE_INVALID")
        raw = os.read(fd, maximum + 1)
        if len(raw) > maximum:
            raise ValueError("SOURCE_OVERSIZE")
        return raw
    finally:
        os.close(fd)


def _validate_agent_state(doc):
    required = {"schema": str, "incidents": dict, "held": dict, "history": list,
                "lastAlertAt": dict, "knownFailures": dict, "runs": int, "sourceAt": dict}
    if (not isinstance(doc, dict) or doc.get("schema") != "ALERT_AGENT_STATE_V1" or
            any(not isinstance(doc.get(key), kind) for key, kind in required.items()) or
            isinstance(doc.get("runs"), bool)):
        raise ValueError("AGENT_STATE_INVALID")
    incident_required = {
        "key", "rule", "level", "source", "firstSeenAt", "firstObsAt", "lastObsAt",
        "streak", "confirmedAt", "sentAt", "lastSentAt", "resendCount", "status",
        "absentRuns", "notes",
    }
    for key, incident in doc["incidents"].items():
        if (not isinstance(key, str) or not isinstance(incident, dict) or
                incident.get("key") != key or not incident_required.issubset(incident) or
                incident.get("status") not in ("open", "closing")):
            raise ValueError("AGENT_INCIDENT_INVALID")


def _create(parent, name, raw):
    try:
        os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        raise ValueError("DEST_ALREADY_EXISTS")
    tmp = ".q137-create-" + secrets.token_hex(12)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(tmp, flags, 0o600, dir_fd=parent)
    try:
        view = memoryview(raw)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
    try:
        os.link(tmp, name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        os.fsync(parent)
    finally:
        try:
            os.unlink(tmp, dir_fd=parent)
        except FileNotFoundError:
            pass


def _rename_noreplace(parent, source, dest):
    """Publish within one directory without replacing a concurrent target."""
    libc = ctypes.CDLL(None, use_errno=True)
    renameat2 = getattr(libc, "renameat2", None)
    if renameat2 is None:
        raise OSError("RENAME_NOREPLACE_UNAVAILABLE")
    renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p,
                          ctypes.c_uint]
    renameat2.restype = ctypes.c_int
    if renameat2(parent, os.fsencode(source), parent, os.fsencode(dest), 1) != 0:
        errno = ctypes.get_errno()
        raise OSError(errno, os.strerror(errno), dest)


def final_reconcile(source, dest):
    parent, name = _parent_fd(source)
    try:
        wrapper = json.loads(_read(parent, name))
    finally:
        os.close(parent)
    if (not isinstance(wrapper, dict) or set(wrapper) != {
            "schema", "capturedAt", "macSenderAbsent", "capturedAfterBootout",
            "macBootoutReadbackSha256", "transportReceiptSha256", "agentState"} or
            wrapper["schema"] != "Q137_FINAL_STATE_SNAPSHOT_V1" or
            wrapper["macSenderAbsent"] is not True or wrapper["capturedAfterBootout"] is not True or
            any(not isinstance(wrapper[key], str) or len(wrapper[key]) != 64 or
                any(ch not in "0123456789abcdef" for ch in wrapper[key])
                for key in ("macBootoutReadbackSha256", "transportReceiptSha256"))):
        raise ValueError("FINAL_SNAPSHOT_INVALID")
    try:
        captured = datetime.fromisoformat(wrapper["capturedAt"].replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        raise ValueError("FINAL_SNAPSHOT_TIME_INVALID")
    if captured.tzinfo is None or captured.astimezone(timezone.utc) > datetime.now(timezone.utc) + timedelta(minutes=5):
        raise ValueError("FINAL_SNAPSHOT_TIME_INVALID")
    _validate_agent_state(wrapper["agentState"])
    raw = (json.dumps(wrapper["agentState"], sort_keys=True, separators=(",", ":")) + "\n").encode()
    # DEST is the complete state directory used by both successor agents.  A
    # sibling is populated and fsynced first, then published with Linux
    # RENAME_NOREPLACE so the agent can observe either no directory or the
    # complete reconciled state, never an empty/partial directory.
    dest_parent, dest_name = _parent_fd(dest, create=True)
    tmp = ".q137-state-" + secrets.token_hex(12)
    try:
        try:
            os.stat(dest_name, dir_fd=dest_parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError("DEST_ALREADY_EXISTS")
        os.mkdir(tmp, 0o700, dir_fd=dest_parent)
        tmp_fd = os.open(tmp, os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0),
                         dir_fd=dest_parent)
        try:
            _create(tmp_fd, "agent-state.json", raw)
            os.fsync(tmp_fd)
        finally:
            os.close(tmp_fd)
        _rename_noreplace(dest_parent, tmp, dest_name)
        os.fsync(dest_parent)
        tmp = None
    finally:
        if tmp is not None:
            try:
                tmp_fd = os.open(tmp, os.O_RDONLY | os.O_DIRECTORY, dir_fd=dest_parent)
                try:
                    try:
                        os.unlink("agent-state.json", dir_fd=tmp_fd)
                    except FileNotFoundError:
                        pass
                finally:
                    os.close(tmp_fd)
                os.rmdir(tmp, dir_fd=dest_parent)
            except FileNotFoundError:
                pass
        os.close(dest_parent)
    return "CREATED"


def marker_create(path, doc):
    raw = (json.dumps(doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
    parent, name = _parent_fd(path, create=True)
    try:
        _create(parent, name, raw)
    finally:
        os.close(parent)
    return "CREATED"


def marker_retire(path, suffix):
    parent, name = _parent_fd(path)
    try:
        _read(parent, name, maximum=65536)
        target = name + ".retired-" + suffix
        try:
            os.stat(target, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError("RETIRE_TARGET_EXISTS")
        os.link(name, target, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        os.fsync(parent)
        os.unlink(name, dir_fd=parent)
        os.fsync(parent)
    finally:
        os.close(parent)
    return "RETIRED"


def sha256_file(path):
    parent, name = _parent_fd(path)
    try:
        return hashlib.sha256(_read(parent, name, require_0600=False)).hexdigest()
    finally:
        os.close(parent)


def main(argv=None):
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    rec = sub.add_parser("final-reconcile")
    rec.add_argument("source"); rec.add_argument("dest")
    rel = sub.add_parser("release-marker-create")
    rel.add_argument("path"); rel.add_argument("manifest"); rel.add_argument("config"); rel.add_argument("env")
    auth = sub.add_parser("sender-authority-create")
    auth.add_argument("path"); auth.add_argument("final_state"); auth.add_argument("readback")
    auth.add_argument("--mode", choices=("NO_EGRESS", "LIVE"), required=True)
    retire = sub.add_parser("marker-retire")
    retire.add_argument("path"); retire.add_argument("suffix")
    args = parser.parse_args(argv)
    try:
        if args.command == "final-reconcile":
            result = final_reconcile(args.source, args.dest)
        elif args.command == "release-marker-create":
            result = marker_create(args.path, {
                "schema": "Q137_RELEASE_READY_V1", "manifestSha256": sha256_file(args.manifest),
                "configSha256": sha256_file(args.config), "envSha256": sha256_file(args.env),
            })
        elif args.command == "sender-authority-create":
            parent, name = _parent_fd(args.readback)
            try:
                readback = json.loads(_read(parent, name))
            finally:
                os.close(parent)
            if readback != {"schema": "Q137_SENDER_READBACK_V1", "macSenders": 0,
                            "linuxSenders": 1, "agentTimerEnabled": True}:
                raise ValueError("SENDER_READBACK_INVALID")
            result = marker_create(args.path, {
                "schema": "Q137_SENDER_AUTHORITY_V1", "macSenders": 0,
                "linuxSenders": 1, "agentTimerEnabled": True, "mode": args.mode,
                "finalStateSha256": sha256_file(args.final_state),
                "senderReadbackSha256": sha256_file(args.readback),
            })
        else:
            if not args.suffix or any(ch not in "0123456789abcdef" for ch in args.suffix):
                raise ValueError("RETIRE_SUFFIX_INVALID")
            result = marker_retire(args.path, args.suffix)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(type(exc).__name__ + ":" + str(exc), file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
