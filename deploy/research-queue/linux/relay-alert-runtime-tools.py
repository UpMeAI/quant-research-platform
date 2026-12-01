#!/usr/bin/env python3
"""Create-only #137 artifacts plus secret-silent Phase-2 transport gates."""
import argparse
import ctypes
import hashlib
import json
import os
import pathlib
import secrets
import shutil
import stat
import subprocess
import sys
import http.client
import ssl
import urllib.parse
from datetime import datetime, timezone, timedelta


MAX_STATE_BYTES = 8 * 1024 * 1024
MAX_STATE_FILES = 4096
MAX_FINAL_SNAPSHOT_AGE = timedelta(minutes=5)
FEISHU_KEYS = frozenset(("FEISHU_ALERT_WEBHOOK_URL", "FEISHU_ALERT_SIGN_SECRET"))


def _credential_document(path):
    parent, name = _parent_fd(path)
    try:
        raw = _read(parent, name, maximum=16384)
        row = os.stat(name, dir_fd=parent, follow_symlinks=False)
    finally:
        os.close(parent)
    if row.st_gid != os.getegid():
        raise ValueError("CREDENTIAL_OWNER_MODE_INVALID")
    values = {}
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("CREDENTIAL_FORMAT_INVALID") from exc
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise ValueError("CREDENTIAL_FORMAT_INVALID")
        key, value = line.split("=", 1)
        if key in values or not key or not value:
            raise ValueError("CREDENTIAL_FORMAT_INVALID")
        values[key] = value
    if set(values) != FEISHU_KEYS:
        raise ValueError("CREDENTIAL_KEYS_INVALID")
    return values


def credential_gate(path):
    _credential_document(path)
    return "CREDENTIALS_PRESENT"


def transport_health(path, timeout=10):
    """Reach the real webhook over verified TLS without posting a message."""
    values = _credential_document(path)
    parsed = urllib.parse.urlsplit(values["FEISHU_ALERT_WEBHOOK_URL"])
    if (parsed.scheme != "https" or parsed.hostname != "open.feishu.cn" or
            not parsed.path.startswith("/open-apis/bot/v2/hook/") or
            parsed.username is not None or parsed.password is not None):
        raise ValueError("TRANSPORT_URL_INVALID")
    try:
        port = parsed.port or 443
    except ValueError:
        # The message would echo part of the credential URL.
        raise ValueError("TRANSPORT_URL_INVALID") from None
    # Limit (Sonnet R5 P2-a): a HEAD proves only verified-TLS reachability.
    # Feishu answers 4xx to a body-less HEAD whether or not the bot token or
    # sign secret is valid, and no documented non-posting check distinguishes
    # them.  Credential validity is proven only by the runbook's readback of
    # the first natural delivery (delivery-readback).
    status = None
    try:
        connection = http.client.HTTPSConnection(
            parsed.hostname, port, timeout=timeout, context=ssl.create_default_context())
        try:
            target = parsed.path + (("?" + parsed.query) if parsed.query else "")
            connection.request("HEAD", target, headers={"User-Agent": "q137-health/1"})
            response = connection.getresponse()
            response.read(4096)
            status = response.status
        finally:
            connection.close()
    except http.client.HTTPException:
        # e.g. InvalidURL, whose message embeds the webhook path (token).
        raise ValueError("TRANSPORT_HTTP_ERROR") from None
    except (OSError, ValueError, UnicodeError):
        raise ValueError("TRANSPORT_UNREACHABLE") from None
    if status >= 500:
        raise ValueError("TRANSPORT_UNHEALTHY")
    return "TRANSPORT_REACHABLE_NO_INCIDENT"


MAX_DELIVERY_LOG_TAIL = 4 * 1024 * 1024


def _parse_time(value):
    if not isinstance(value, str):
        raise ValueError("DELIVERY_LOG_INVALID")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError("DELIVERY_LOG_INVALID") from None
    if parsed.tzinfo is None:
        raise ValueError("DELIVERY_LOG_INVALID")
    return parsed.astimezone(timezone.utc)


def delivery_readback(state_dir, since):
    """Classify the first real (mode=live) send attempt at or after SINCE.

    Reads only the canonical agent's messages.jsonl tail; never prints the
    message text, error text, or any credential.  Returns FIRST_LIVE_DELIVERY_OK,
    NO_LIVE_DELIVERY_YET, or raises FIRST_LIVE_DELIVERY_FAILED.
    """
    since_at = _parse_time(since)
    parent, name = _parent_fd(pathlib.Path(state_dir) / "messages.jsonl")
    try:
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0),
                         dir_fd=parent)
        except FileNotFoundError:
            return "NO_LIVE_DELIVERY_YET"
    finally:
        os.close(parent)
    try:
        row = os.fstat(fd)
        if not stat.S_ISREG(row.st_mode) or row.st_uid != os.geteuid():
            raise ValueError("DELIVERY_LOG_METADATA_INVALID")
        start = max(0, row.st_size - MAX_DELIVERY_LOG_TAIL)
        os.lseek(fd, start, os.SEEK_SET)
        chunks, remaining = [], row.st_size - start
        while remaining > 0:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk); remaining -= len(chunk)
    finally:
        os.close(fd)
    lines = b"".join(chunks).split(b"\n")
    if start:
        lines = lines[1:]  # drop the partial first line of a tail read
    attempts = []
    for line in lines:
        if not line.strip():
            continue
        try:
            doc = json.loads(line)
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ValueError("DELIVERY_LOG_INVALID") from None
        if not isinstance(doc, dict):
            raise ValueError("DELIVERY_LOG_INVALID")
        at = _parse_time(doc.get("at"))
        if at >= since_at and doc.get("mode") == "live":
            attempts.append((at, doc.get("ok") is True))
    if not attempts:
        return "NO_LIVE_DELIVERY_YET"
    if not min(attempts, key=lambda item: item[0])[1]:
        raise ValueError("FIRST_LIVE_DELIVERY_FAILED")
    return "FIRST_LIVE_DELIVERY_OK"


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


def _rename_exchange(parent, first, second):
    """Atomically exchange two entries in one Linux directory."""
    libc = ctypes.CDLL(None, use_errno=True)
    renameat2 = getattr(libc, "renameat2", None)
    if renameat2 is None:
        raise OSError("RENAME_EXCHANGE_UNAVAILABLE")
    renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p,
                          ctypes.c_uint]
    renameat2.restype = ctypes.c_int
    if renameat2(parent, os.fsencode(first), parent, os.fsencode(second), 2) != 0:
        errno = ctypes.get_errno()
        raise OSError(errno, os.strerror(errno), second)


def _bounded_regular_tree(root):
    root = pathlib.Path(root)
    if root.is_symlink() or not root.is_dir():
        raise ValueError("LIVE_STATE_TREE_INVALID")
    count = total = 0
    for path in root.rglob("*"):
        if path.is_symlink() or (not path.is_dir() and not path.is_file()):
            raise ValueError("LIVE_STATE_ENTRY_INVALID")
        if path.is_file():
            count += 1
            total += path.stat().st_size
            if count > MAX_STATE_FILES or total > MAX_STATE_BYTES:
                raise ValueError("LIVE_STATE_OVERSIZE")


def _load_final_snapshot(source):
    """Read and shape-check a Q137_FINAL_STATE_SNAPSHOT_V1 wrapper (no age check)."""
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
    return wrapper


def _reconciled_state_bytes(wrapper):
    """Exact agent-state.json bytes final-reconcile publishes from a snapshot."""
    return (json.dumps(wrapper["agentState"], sort_keys=True, separators=(",", ":")) + "\n").encode()


def final_reconcile(source, dest):
    wrapper = _load_final_snapshot(source)
    try:
        captured = datetime.fromisoformat(wrapper["capturedAt"].replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        raise ValueError("FINAL_SNAPSHOT_TIME_INVALID")
    now = datetime.now(timezone.utc)
    if captured.tzinfo is None or captured.astimezone(timezone.utc) > now + timedelta(minutes=1):
        raise ValueError("FINAL_SNAPSHOT_TIME_INVALID")
    if captured.astimezone(timezone.utc) < now - MAX_FINAL_SNAPSHOT_AGE:
        raise ValueError("FINAL_SNAPSHOT_STALE")
    _validate_agent_state(wrapper["agentState"])
    raw = _reconciled_state_bytes(wrapper)
    # DEST is the complete state directory used by both successor agents.  A
    # sibling is populated and fsynced first, then published with Linux
    # RENAME_NOREPLACE so the agent can observe either no directory or the
    # complete reconciled state, never an empty/partial directory.
    dest_path = pathlib.Path(dest)
    replacing_live_tree = dest_path.exists()
    if replacing_live_tree:
        _bounded_regular_tree(dest_path)
        if (dest_path / ".q137-final-reconcile").exists():
            raise ValueError("FINAL_RECONCILE_ALREADY_PUBLISHED")
    dest_parent, dest_name = _parent_fd(dest, create=True)
    tmp = ".q137-state-" + secrets.token_hex(12)
    archive = dest_name + ".pre-q137-" + wrapper["transportReceiptSha256"][:16]
    exchanged = False
    try:
        if replacing_live_tree:
            try:
                os.stat(archive, dir_fd=dest_parent, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise ValueError("RECONCILE_ARCHIVE_EXISTS")
            shutil.copytree(dest_path, dest_path.parent / tmp, symlinks=False)
        else:
            os.mkdir(tmp, 0o700, dir_fd=dest_parent)
        tmp_fd = os.open(tmp, os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0),
                         dir_fd=dest_parent)
        try:
            try:
                os.unlink("agent-state.json", dir_fd=tmp_fd)
            except FileNotFoundError:
                pass
            _create(tmp_fd, "agent-state.json", raw)
            _create(tmp_fd, ".q137-final-reconcile",
                    (wrapper["transportReceiptSha256"] + "\n").encode())
            os.fsync(tmp_fd)
        finally:
            os.close(tmp_fd)
        if replacing_live_tree:
            _rename_exchange(dest_parent, tmp, dest_name)
            exchanged = True
            try:
                _rename_noreplace(dest_parent, tmp, archive)
            except Exception:
                _rename_exchange(dest_parent, tmp, dest_name)
                exchanged = False
                raise
            exchanged = False
        else:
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
        if exchanged:
            _rename_exchange(dest_parent, tmp, dest_name)
        os.close(dest_parent)
    return "PUBLISHED" if replacing_live_tree else "CREATED"


def _parse_mountinfo(text):
    points = set()
    for line in text.splitlines():
        fields = line.split(" ")
        if len(fields) < 10 or "-" not in fields[6:]:
            raise ValueError("MOUNTINFO_INVALID")
        point = fields[4]
        out, index = [], 0
        while index < len(point):
            if (point[index] == "\\" and index + 3 < len(point) and
                    all(ch in "01234567" for ch in point[index + 1:index + 4])):
                out.append(chr(int(point[index + 1:index + 4], 8))); index += 4
            else:
                out.append(point[index]); index += 1
        points.add("".join(out))
    if not points:
        raise ValueError("MOUNTINFO_INVALID")
    return points


def _mount_points():
    with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as handle:
        return _parse_mountinfo(handle.read())


def _refuse_mount_point(parent_fd, name):
    """Fail closed if NAME under PARENT_FD is a mount point (e.g. a bind-mounted
    ReadWritePaths= entry): RENAME_EXCHANGE on it would return EBUSY or swap a
    sandbox mount."""
    row = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
    path = os.path.join(os.readlink(f"/proc/self/fd/{parent_fd}"), name)
    if row.st_dev != os.fstat(parent_fd).st_dev or path in _mount_points():
        raise ValueError("NO_EGRESS_STATE_MOUNT_POINT")


def prepare_no_egress_state(source, dest):
    """Refresh a private agent state tree without ever writing the live tree."""
    source = pathlib.Path(source)
    dest = pathlib.Path(dest)
    if not source.is_absolute() or not dest.is_absolute() or source == dest:
        raise ValueError("NO_EGRESS_STATE_PATH_INVALID")
    source_parent, source_name = _parent_fd(source)
    dest_parent, dest_name = _parent_fd(dest, create=True)
    tmp = ".q137-no-egress-" + secrets.token_hex(12)

    def copy_tree(src_fd, dst_fd, budget):
        for name in sorted(os.listdir(src_fd)):
            row = os.stat(name, dir_fd=src_fd, follow_symlinks=False)
            mode = stat.S_IMODE(row.st_mode)
            if stat.S_ISDIR(row.st_mode):
                os.mkdir(name, mode & 0o700 or 0o700, dir_fd=dst_fd)
                child_src = os.open(name, os.O_RDONLY | os.O_DIRECTORY |
                                    getattr(os, "O_NOFOLLOW", 0), dir_fd=src_fd)
                child_dst = os.open(name, os.O_RDONLY | os.O_DIRECTORY |
                                    getattr(os, "O_NOFOLLOW", 0), dir_fd=dst_fd)
                try:
                    copy_tree(child_src, child_dst, budget)
                    os.fsync(child_dst)
                finally:
                    os.close(child_src); os.close(child_dst)
            elif stat.S_ISREG(row.st_mode):
                budget[0] += 1; budget[1] += row.st_size
                if budget[0] > MAX_STATE_FILES or budget[1] > MAX_STATE_BYTES:
                    raise ValueError("NO_EGRESS_STATE_OVERSIZE")
                src = os.open(name, os.O_RDONLY | os.O_NONBLOCK |
                              getattr(os, "O_NOFOLLOW", 0), dir_fd=src_fd)
                out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                              getattr(os, "O_NOFOLLOW", 0), mode & 0o700 or 0o600,
                              dir_fd=dst_fd)
                try:
                    if not stat.S_ISREG(os.fstat(src).st_mode):
                        raise ValueError("NO_EGRESS_STATE_ENTRY_INVALID")
                    remaining = row.st_size
                    while remaining:
                        chunk = os.read(src, min(65536, remaining))
                        if not chunk:
                            raise ValueError("NO_EGRESS_STATE_SHORT_READ")
                        view = memoryview(chunk)
                        while view:
                            view = view[os.write(out, view):]
                        remaining -= len(chunk)
                    os.fsync(out)
                finally:
                    os.close(src); os.close(out)
            else:
                raise ValueError("NO_EGRESS_STATE_ENTRY_INVALID")

    def remove_tree(parent_fd, name):
        tree = os.open(name, os.O_RDONLY | os.O_DIRECTORY |
                       getattr(os, "O_NOFOLLOW", 0), dir_fd=parent_fd)
        try:
            for child in os.listdir(tree):
                row = os.stat(child, dir_fd=tree, follow_symlinks=False)
                if stat.S_ISDIR(row.st_mode):
                    remove_tree(tree, child)
                elif stat.S_ISREG(row.st_mode):
                    os.unlink(child, dir_fd=tree)
                else:
                    raise ValueError("NO_EGRESS_STATE_ENTRY_INVALID")
        finally:
            os.close(tree)
        os.rmdir(name, dir_fd=parent_fd)

    source_fd = None
    try:
        if os.path.lexists(os.path.join(f"/proc/self/fd/{dest_parent}", dest_name)):
            _refuse_mount_point(dest_parent, dest_name)
        source_fd = os.open(source_name, os.O_RDONLY | os.O_DIRECTORY |
                            getattr(os, "O_NOFOLLOW", 0), dir_fd=source_parent)
        os.mkdir(tmp, 0o700, dir_fd=dest_parent)
        tmp_fd = os.open(tmp, os.O_RDONLY | os.O_DIRECTORY |
                         getattr(os, "O_NOFOLLOW", 0), dir_fd=dest_parent)
        try:
            copy_tree(source_fd, tmp_fd, [0, 0])
            os.fsync(tmp_fd)
        finally:
            os.close(tmp_fd)
        try:
            row = os.stat(dest_name, dir_fd=dest_parent, follow_symlinks=False)
        except FileNotFoundError:
            _rename_noreplace(dest_parent, tmp, dest_name)
            tmp = None
        else:
            if not stat.S_ISDIR(row.st_mode):
                raise ValueError("NO_EGRESS_STATE_PATH_INVALID")
            _refuse_mount_point(dest_parent, dest_name)
            _rename_exchange(dest_parent, tmp, dest_name)
            remove_tree(dest_parent, tmp)
            tmp = None
        os.fsync(dest_parent)
    finally:
        if source_fd is not None:
            os.close(source_fd)
        os.close(source_parent)
        if tmp is not None:
            try:
                remove_tree(dest_parent, tmp)
            except FileNotFoundError:
                pass
        os.close(dest_parent)
    return "PREPARED"


def marker_create(path, doc):
    raw = (json.dumps(doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
    parent, name = _parent_fd(path, create=True)
    try:
        _create(parent, name, raw)
    finally:
        os.close(parent)
    return "CREATED"


def runner_ready_create(path, release, config):
    """Create the one Phase-1 READY in the exact schema consumed by guards."""
    release = pathlib.Path(release)
    config = pathlib.Path(config)
    if (not release.is_absolute() or not config.is_absolute() or
            not release.is_dir() or not config.is_dir() or
            release.is_symlink() or config.is_symlink()):
        raise ValueError("RUNNER_READY_INPUT_INVALID")
    return marker_create(path, {"schema": "KAYLA_ALERT_RUNNER_READY_V1",
                                "release": str(release), "config": str(config)})


def _load_json(path, maximum=65536):
    parent, name = _parent_fd(path)
    try:
        doc = json.loads(_read(parent, name, maximum=maximum))
    finally:
        os.close(parent)
    if not isinstance(doc, dict):
        raise ValueError("DOCUMENT_INVALID")
    return doc


def pointer_state_create(path, release_link, config_link):
    targets = {}
    for key, value in (("release", release_link), ("config", config_link)):
        link = pathlib.Path(value)
        if not link.is_absolute() or not link.is_symlink():
            raise ValueError("CURRENT_POINTER_NOT_SYMLINK:" + key)
        target_text = os.readlink(link)
        target = pathlib.Path(os.path.realpath(link, strict=True))
        if (not target_text or "\x00" in target_text or not target.is_absolute() or
                not target.is_dir()):
            raise ValueError("CURRENT_POINTER_TARGET_INVALID:" + key)
        targets[key + "Link"] = str(link)
        targets[key + "Target"] = target_text
        targets[key + "Resolved"] = str(target)
    return marker_create(path, {"schema": "Q137_POINTER_STATE_V1", **targets})


def pointer_target(path, key):
    doc = _load_json(path)
    required = {"schema", "releaseLink", "releaseTarget", "releaseResolved",
                "configLink", "configTarget", "configResolved"}
    if set(doc) != required or doc["schema"] != "Q137_POINTER_STATE_V1" or key not in ("release", "config"):
        raise ValueError("POINTER_STATE_INVALID")
    target = doc[key + "Target"]
    if not isinstance(target, str) or not target or "\x00" in target:
        raise ValueError("POINTER_TARGET_INVALID")
    link = pathlib.Path(doc[key + "Link"])
    resolved = pathlib.Path(doc[key + "Resolved"])
    candidate = pathlib.Path(target) if pathlib.Path(target).is_absolute() else link.parent / target
    if (not link.is_absolute() or not resolved.is_absolute() or
            pathlib.Path(os.path.realpath(candidate, strict=True)) != resolved or
            not resolved.is_dir()):
        raise ValueError("POINTER_TARGET_INVALID")
    return target


def sender_readback_create(path, mac_observation, timer_unit):
    if not timer_unit.endswith(".timer") or "/" in timer_unit:
        raise ValueError("SENDER_READBACK_INPUT_INVALID")
    mac = _load_json(mac_observation)
    if (set(mac) != {"schema", "observedAt", "macSenders", "stdoutSha256"} or
            mac.get("schema") != "Q137_MAC_SENDER_OBSERVATION_V1" or
            mac.get("macSenders") != 0 or
            not isinstance(mac.get("stdoutSha256"), str) or
            len(mac["stdoutSha256"]) != 64 or
            any(ch not in "0123456789abcdef" for ch in mac["stdoutSha256"])):
        raise ValueError("MAC_SENDER_OBSERVATION_INVALID")
    try:
        observed = datetime.fromisoformat(mac["observedAt"].replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        raise ValueError("MAC_SENDER_OBSERVATION_TIME_INVALID")
    now = datetime.now(timezone.utc)
    if (observed.tzinfo is None or observed.astimezone(timezone.utc) < now - timedelta(minutes=5) or
            observed.astimezone(timezone.utc) > now + timedelta(minutes=1)):
        raise ValueError("MAC_SENDER_OBSERVATION_TIME_INVALID")
    states = []
    for verb in ("is-enabled", "is-active"):
        result = subprocess.run(
            ["/usr/bin/systemctl", "--user", verb, timer_unit],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, timeout=15, check=False)
        states.append((result.returncode, result.stdout.strip()))
    if states[0] not in ((0, "enabled"), (0, "enabled-runtime")) or states[1] != (0, "active"):
        raise ValueError("LINUX_SENDER_READBACK_INVALID")
    return marker_create(path, {"schema": "Q137_SENDER_READBACK_V1", "macSenders": 0,
                                "linuxSenders": 1, "agentTimerEnabled": True})


def _validate_readback(path):
    readback = _load_json(path)
    if readback != {"schema": "Q137_SENDER_READBACK_V1", "macSenders": 0,
                    "linuxSenders": 1, "agentTimerEnabled": True}:
        raise ValueError("SENDER_READBACK_INVALID")
    return readback


def _authority_document(mode, final_state, readback):
    _validate_readback(readback)
    return {"schema": "Q137_SENDER_AUTHORITY_V1", "macSenders": 0,
            "linuxSenders": 1, "agentTimerEnabled": True, "mode": mode,
            "finalStateSha256": sha256_file(final_state),
            "senderReadbackSha256": sha256_file(readback)}


def _handoff_lineage_ok(final_state, handoff_snapshot, handoff_sha):
    """The live agent rewrites agent-state.json every cycle (runs, lastRunAt, ...), so a
    whole-file sha taken at handoff cannot match at promotion time.  Instead prove that
    the live state still descends from the handoff: the handoff snapshot reproduces the
    recorded sha byte for byte, the state directory still carries the create-only
    final-reconcile marker of that same snapshot (not wiped, not re-reconciled), and
    the current file is still a valid agent state."""
    wrapper = _load_final_snapshot(handoff_snapshot)
    _validate_agent_state(wrapper["agentState"])
    if hashlib.sha256(_reconciled_state_bytes(wrapper)).hexdigest() != handoff_sha:
        return False
    parent, name = _parent_fd(final_state)
    try:
        marker = _read(parent, ".q137-final-reconcile", maximum=4096)
        current = json.loads(_read(parent, name, require_0600=False))
    except (OSError, ValueError):
        return False
    finally:
        os.close(parent)
    if marker != (wrapper["transportReceiptSha256"] + "\n").encode():
        return False
    try:
        _validate_agent_state(current)
    except ValueError:
        return False
    return True


def authority_promote(path, final_state, readback, release_marker, live_config, suffix,
                      handoff_snapshot=None):
    old = _load_json(path)
    if old.get("schema") != "Q137_SENDER_AUTHORITY_V1" or old.get("mode") != "NO_EGRESS":
        raise ValueError("NO_EGRESS_AUTHORITY_REQUIRED")
    release = _load_json(release_marker)
    if (release.get("schema") != "Q137_RELEASE_READY_V1" or
            release.get("liveConfigSha256") != sha256_file(live_config)):
        raise ValueError("LIVE_CONFIG_NOT_MANIFEST_BOUND")
    new = _authority_document("LIVE", final_state, readback)
    if new["finalStateSha256"] != old.get("finalStateSha256"):
        if handoff_snapshot is None or not _handoff_lineage_ok(
                final_state, handoff_snapshot, old.get("finalStateSha256")):
            raise ValueError("FINAL_STATE_CHANGED")
        # The LIVE authority keeps the handoff identity, not a per-cycle file hash.
        new["finalStateSha256"] = old["finalStateSha256"]
    if not suffix or any(ch not in "0123456789abcdef" for ch in suffix):
        raise ValueError("PROMOTION_SUFFIX_INVALID")
    parent, name = _parent_fd(path)
    raw = (json.dumps(new, sort_keys=True, separators=(",", ":")) + "\n").encode()
    archive = name + ".retired-" + suffix
    tmp = ".q137-promote-" + secrets.token_hex(12)
    try:
        try:
            os.stat(archive, dir_fd=parent, follow_symlinks=False)
            raise ValueError("RETIRE_TARGET_EXISTS")
        except FileNotFoundError:
            pass
        os.link(name, archive, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                     0o600, dir_fd=parent)
        try:
            os.write(fd, raw); os.fsync(fd)
        finally:
            os.close(fd)
        os.rename(tmp, name, src_dir_fd=parent, dst_dir_fd=parent)
        os.fsync(parent)
    finally:
        try:
            os.unlink(tmp, dir_fd=parent)
        except FileNotFoundError:
            pass
        os.close(parent)
    return "PROMOTED"


def authority_rollback(path, suffix):
    """Restore the archived NO_EGRESS authority after a failed LIVE cutover."""
    parent, name = _parent_fd(path)
    archive = name + ".retired-" + suffix
    failed = name + ".failed-live-" + suffix
    try:
        current = json.loads(_read(parent, name))
        previous = json.loads(_read(parent, archive))
        if (current.get("schema") != "Q137_SENDER_AUTHORITY_V1" or
                current.get("mode") != "LIVE" or
                previous.get("schema") != "Q137_SENDER_AUTHORITY_V1" or
                previous.get("mode") != "NO_EGRESS"):
            raise ValueError("AUTHORITY_ROLLBACK_STATE_INVALID")
        try:
            os.stat(failed, dir_fd=parent, follow_symlinks=False)
            raise ValueError("FAILED_LIVE_ARCHIVE_EXISTS")
        except FileNotFoundError:
            pass
        os.link(name, failed, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        os.rename(archive, name, src_dir_fd=parent, dst_dir_fd=parent)
        os.fsync(parent)
    finally:
        os.close(parent)
    return "ROLLED_BACK"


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
    private = sub.add_parser("prepare-no-egress-state")
    private.add_argument("source"); private.add_argument("dest")
    credentials = sub.add_parser("credential-gate")
    credentials.add_argument("path")
    transport = sub.add_parser("transport-health")
    transport.add_argument("path")
    delivery = sub.add_parser("delivery-readback")
    delivery.add_argument("state_dir"); delivery.add_argument("since")
    rel = sub.add_parser("release-marker-create")
    rel.add_argument("path"); rel.add_argument("manifest"); rel.add_argument("dry_config")
    rel.add_argument("live_config"); rel.add_argument("env")
    ready = sub.add_parser("runner-ready-create")
    ready.add_argument("path"); ready.add_argument("release"); ready.add_argument("config")
    auth = sub.add_parser("sender-authority-create")
    auth.add_argument("path"); auth.add_argument("final_state"); auth.add_argument("readback")
    auth.add_argument("--mode", choices=("NO_EGRESS",), required=True)
    readback = sub.add_parser("sender-readback-create")
    readback.add_argument("path"); readback.add_argument("mac_observation")
    readback.add_argument("--agent-timer", required=True)
    promote = sub.add_parser("sender-authority-promote")
    promote.add_argument("path"); promote.add_argument("final_state"); promote.add_argument("readback")
    promote.add_argument("release_marker"); promote.add_argument("live_config")
    promote.add_argument("--suffix", required=True)
    promote.add_argument("--handoff-snapshot")
    rollback = sub.add_parser("sender-authority-rollback")
    rollback.add_argument("path"); rollback.add_argument("--suffix", required=True)
    pointers = sub.add_parser("pointer-state-create")
    pointers.add_argument("path"); pointers.add_argument("release_link"); pointers.add_argument("config_link")
    pointer = sub.add_parser("pointer-target")
    pointer.add_argument("path"); pointer.add_argument("key", choices=("release", "config"))
    retire = sub.add_parser("marker-retire")
    retire.add_argument("path"); retire.add_argument("suffix")
    args = parser.parse_args(argv)
    try:
        if args.command == "final-reconcile":
            result = final_reconcile(args.source, args.dest)
        elif args.command == "prepare-no-egress-state":
            result = prepare_no_egress_state(args.source, args.dest)
        elif args.command == "credential-gate":
            result = credential_gate(args.path)
        elif args.command == "transport-health":
            result = transport_health(args.path)
        elif args.command == "delivery-readback":
            result = delivery_readback(args.state_dir, args.since)
            if result == "NO_LIVE_DELIVERY_YET":
                print(result)
                return 3
        elif args.command == "release-marker-create":
            result = marker_create(args.path, {
                "schema": "Q137_RELEASE_READY_V1", "manifestSha256": sha256_file(args.manifest),
                "dryRunConfigSha256": sha256_file(args.dry_config),
                "liveConfigSha256": sha256_file(args.live_config),
                "envSha256": sha256_file(args.env),
            })
        elif args.command == "runner-ready-create":
            result = runner_ready_create(args.path, args.release, args.config)
        elif args.command == "sender-authority-create":
            result = marker_create(args.path, _authority_document(
                args.mode, args.final_state, args.readback))
        elif args.command == "sender-readback-create":
            result = sender_readback_create(args.path, args.mac_observation, args.agent_timer)
        elif args.command == "sender-authority-promote":
            result = authority_promote(args.path, args.final_state, args.readback,
                                       args.release_marker, args.live_config, args.suffix,
                                       args.handoff_snapshot)
        elif args.command == "sender-authority-rollback":
            if not args.suffix or any(ch not in "0123456789abcdef" for ch in args.suffix):
                raise ValueError("ROLLBACK_SUFFIX_INVALID")
            result = authority_rollback(args.path, args.suffix)
        elif args.command == "pointer-state-create":
            result = pointer_state_create(args.path, args.release_link, args.config_link)
        elif args.command == "pointer-target":
            print(pointer_target(args.path, args.key))
            return 0
        else:
            if not args.suffix or any(ch not in "0123456789abcdef" for ch in args.suffix):
                raise ValueError("RETIRE_SUFFIX_INVALID")
            result = marker_retire(args.path, args.suffix)
    except http.client.HTTPException:
        # Never echo the message: InvalidURL embeds the credential URL.
        print("HTTPException:Q137_HTTP_ERROR", file=sys.stderr)
        return 1
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(type(exc).__name__ + ":" + str(exc), file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
