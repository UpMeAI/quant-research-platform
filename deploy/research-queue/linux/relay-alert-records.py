#!/usr/bin/env python3
"""Bounded descriptor-safe JSONL records for #137 self-audit evidence."""
import json
import os
import pathlib
import secrets
import stat


MAX_RECORDS = 512
MAX_BYTES = 1024 * 1024


def _parent_fd(path):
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


def _read(parent, name):
    flags = os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(name, flags, dir_fd=parent)
    except FileNotFoundError:
        return []
    try:
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode) or meta.st_size > MAX_BYTES:
            raise ValueError("RECORD_FILE_INVALID")
        raw = os.read(fd, MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError("RECORD_FILE_OVERSIZE")
    finally:
        os.close(fd)
    rows = []
    for line in raw.splitlines():
        row = json.loads(line)
        if not isinstance(row, dict) or not isinstance(row.get("observationId"), str):
            raise ValueError("RECORD_SCHEMA_INVALID")
        rows.append(row)
    return rows


def append_bounded(path, row):
    if not isinstance(row, dict) or not isinstance(row.get("observationId"), str):
        raise ValueError("OBSERVATION_ID_REQUIRED")
    parent, name = _parent_fd(path)
    try:
        rows = _read(parent, name)
        if any(old["observationId"] == row["observationId"] for old in rows):
            return "DUPLICATE"
        rows.append(row)
        rows = rows[-MAX_RECORDS:]
        while rows:
            raw = b"".join((json.dumps(item, sort_keys=True, separators=(",", ":")) + "\n").encode()
                           for item in rows)
            if len(raw) <= MAX_BYTES:
                break
            rows.pop(0)
        if not rows:
            raise ValueError("RECORD_TOO_LARGE")
        tmp = ".q137-records-" + secrets.token_hex(12)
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
            os.rename(tmp, name, src_dir_fd=parent, dst_dir_fd=parent)
            os.fsync(parent)
        finally:
            try:
                os.unlink(tmp, dir_fd=parent)
            except FileNotFoundError:
                pass
        return "APPENDED"
    finally:
        os.close(parent)
