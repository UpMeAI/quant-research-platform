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
  step5-verdict SNAPSHOT RUN_DIR --engine-rc N --now ISO --rules RULES
                               Phase-1 Step-5 rule over one no-egress dry-run
                               engine pass (exit 0 PASS[_WITH_LINUX_FINDINGS],
                               1 FAIL, 4 STALE_INPUT); writes RUN_DIR/FINDINGS.json
  hk7a-build RAW OUT / verify-hk7a READBACK RAW
                               Q122_HK7A_READBACK_V1 producer helper / Step-3 gate
  receive-status [MIRROR]      (stdin: Q137_MAC_STATUS_PUSH_V1 envelope) verify
                               and atomically install the Mac-only alert inputs
                               (tun-probe, hk-mysql-backup, newest cycle-readings
                               projection) into the Linux mirror; never older
  status-fresh [--tun P --hk P --projection-dir D]
                               Phase-2 gate: all three inputs read fresh through
                               the exact paths the Linux alert rules resolve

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
import base64
import binascii
import pathlib
import re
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
    if not isinstance(bundle["agentStateMtime"], str):
        raise ValueError("BUNDLE_MTIME_INVALID")
    _parse_utc(bundle["agentStateMtime"], "BUNDLE_MTIME_INVALID")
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


def _load_shadow_snapshot(path):
    parent, name = TOOLS._parent_fd(path)
    try:
        doc = _json(_read_member(parent, name, MAX_STATE_BYTES), "SHADOW_SNAPSHOT")
    finally:
        os.close(parent)
    if (not isinstance(doc, dict) or set(doc) != {
            "schema", "capturedAt", "macSenderAbsent", "transportReceiptSha256", "agentState"} or
            doc["schema"] != "Q137_PHASE1_SHADOW_SNAPSHOT_V1" or doc["macSenderAbsent"] is not False or
            not _is_hex64(doc["transportReceiptSha256"])):
        raise ValueError("SHADOW_SNAPSHOT_INVALID")
    TOOLS._validate_agent_state(doc["agentState"])
    try:
        captured = datetime.fromisoformat(doc["capturedAt"].replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        raise ValueError("SHADOW_SNAPSHOT_TIME_INVALID") from None
    if captured.tzinfo is None:
        raise ValueError("SHADOW_SNAPSHOT_TIME_INVALID")
    return doc, captured.astimezone(timezone.utc)


class Step5Stale(Exception):
    pass


CST = timezone(timedelta(hours=8))


def _parse_utc(value, code):
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        raise ValueError(code) from None
    if parsed.tzinfo is None:
        raise ValueError(code)
    return parsed.astimezone(timezone.utc)


def _unreported(key, before, after_inc, after_history, before_history):
    """True when this pass did not report Mac-open incident KEY."""
    if key in after_inc:
        row = after_inc[key]
        return (row.get("absentRuns", 0) > before[key].get("absentRuns", 0) or
                (row.get("status") == "closing" and row.get("closeReason") == "NOT_REPORTED"))
    # Only a row of THIS instance (same firstSeenAt) that was not already in
    # the Mac history counts; an older recovered episode must not mask it.
    recovered = any(isinstance(h, dict) and h.get("key") == key and
                    h.get("firstSeenAt") == before[key]["firstSeenAt"] and
                    h not in before_history and
                    h.get("closeReason") not in (None, "NOT_REPORTED")
                    for h in after_history)
    return not recovered


def step5_verdict(snapshot, run_dir, engine_rc, now, rules_path):
    """Phase-1 Step-5 rule (R2 review answer (a)).

    FAIL (ValueError STEP5_FAIL:*): engine exit != 0; any row mode != dry-run;
    a re-key signature; a Mac firstSeenAt change; an ALERT/BATCH/new held alert
    for a key the Mac already sent; a RESEND before its cadence is due.
    Step5Stale: the shadow capture is older than 5 min at engine start.
    Otherwise returns the findings list (empty = PASS); each finding blocks
    Phase 2 until dispositioned.  New held entries are classified exactly like
    the message they defer (alert -> ALERT, recovery -> RECOVERY), so the
    verdict does not depend on quiet hours.
    """
    now = _parse_utc(now, "STEP5_NOW_INVALID")
    if engine_rc != 0:
        raise ValueError("STEP5_FAIL:ENGINE_EXIT_NONZERO")
    snap, captured = _load_shadow_snapshot(snapshot)
    if now - captured > MAX_AGE or captured > now + MAX_SKEW:
        raise Step5Stale("STEP5_STALE_INPUT")
    rules = _load_json_regular(rules_path)
    agent = rules["agent"]
    resend = agent["p1Resend"]
    dedupe = timedelta(hours=agent["p2DedupeHours"])
    before = snap["agentState"]
    mac = before["incidents"]
    mac_open = {k: r for k, r in mac.items() if r["status"] == "open"}
    mac_sent = {k for k, r in mac.items() if r.get("sentAt")}
    run = pathlib.Path(run_dir)
    after = _load_state(run / "agent-state.json")
    new = after["incidents"]
    rows = _message_rows(run / "messages.jsonl")
    if any(row.get("mode") != "dry-run" for row in rows):
        raise ValueError("STEP5_FAIL:LIVE_SEND_IN_DRY_RUN")
    for key in sorted(new):
        row = new[key]
        if key in mac or row.get("status") != "open":
            continue
        for mkey, mrow in mac_open.items():
            if ((mrow["rule"], mrow["source"]) == (row["rule"], row["source"]) and
                    _unreported(mkey, mac, new, after["history"], before["history"])):
                raise ValueError("STEP5_FAIL:DUPLICATE_INCIDENT_REKEYED:" + key)
    for key in sorted(mac):
        if key in new and new[key]["firstSeenAt"] != mac[key]["firstSeenAt"]:
            raise ValueError("STEP5_FAIL:MAC_INCIDENT_REOPENED:" + key)
    items = [(row.get("kind"), list(row["keys"])) for row in rows]
    for key in sorted(set(after["held"]) - set(before["held"])):
        entry = after["held"][key]
        kind = entry.get("kind") if isinstance(entry, dict) else None
        items.append(("RECOVERY" if kind == "recovery" else "ALERT", [key]))
    findings = []
    today = now.astimezone(CST).date().isoformat()
    for kind, keys in items:
        if kind == "DIGEST":
            findings.append(("DIGEST_DUE" if before.get("lastDigestDate") != today else "DIGEST_REPEAT",
                             kind, ""))
            continue
        for key in keys:
            if kind in ("ALERT", "BATCH"):
                if key in mac_sent:
                    raise ValueError("STEP5_FAIL:MAC_SENT_REALERT:" + key)
                findings.append(("LINUX_NEW" if key not in mac else "MAC_UNSENT_WOULD_SEND", kind, key))
            elif kind == "RESEND" and key in mac_sent:
                inc = mac[key]
                last = _parse_utc(inc.get("lastSentAt") or inc["sentAt"], "STEP5_LAST_SENT_INVALID")
                if inc["level"] == "P1":
                    gap = timedelta(minutes=resend["firstMinutes"] if inc["resendCount"] < resend["firstCount"]
                                    else resend["thenMinutes"])
                else:
                    gap = dedupe
                if last + gap - timedelta(seconds=20) > now:
                    raise ValueError("STEP5_FAIL:RESEND_BEFORE_DUE:" + key)
                findings.append(("DUE_RESEND", kind, key))
            elif kind == "RECOVERY" and key in mac_open:
                findings.append(("MAC_KEY_RECOVERY", kind, key))
            else:
                findings.append(("LINUX_NEW" if key not in mac else "OTHER", kind, key))
    return findings


def _load_json_regular(path, maximum=MAX_STATE_BYTES):
    parent, name = TOOLS._parent_fd(path)
    try:
        doc = _json(TOOLS._read(parent, name, maximum=maximum, require_0600=False), "RULES")
    finally:
        os.close(parent)
    if not isinstance(doc, dict) or not isinstance(doc.get("agent"), dict):
        raise ValueError("RULES_INVALID")
    return doc


def _message_rows(path):
    parent, name = TOOLS._parent_fd(path)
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
    return rows


HK7A_COMMAND = (
    "date -u +%Y-%m-%dT%H:%M:%SZ; p=$(readlink -f /opt/linux-gate/allowlist.current); "
    "stat -c '%n %a %U:%G' \"$p\"; sha256sum \"$p\"; "
    "jq -c '{version,mode,routes:[.routes[]|select(.id==\"R-17A-FACT-PACK-WRITE\" or "
    ".id==\"R-17B-QUEUE-OUTBOX-READ\" or .id==\"R-17-TS-SHADOW-S-STATUS\")|"
    "{id,enabled,sha256:.action.sha256}]}' \"$p\"")
HK7A_EXPECTED = {
    "schema": "Q122_HK7A_READBACK_V1",
    "host": "smartflow-vps",
    "command": HK7A_COMMAND,
    "allowlistCurrentTarget": "allowlist.phase1-rut1-ts-alert.v1.137-7a.json",
    "allowlistSha256": "fbc7ba4b9f3277972f018c1d7ff133cd1284a0d07ffbf35d8441e93d55a7d0d5",
    "mode": "enforce",
    "R17A": False,
    "R17B": False,
    "tsStatusVerbSha256": "22cac311bb4a51f21ca36a0b46e7f649a8d494376a096a28800e2c3fd052c3bc",
}


def hk7a_from_raw(raw):
    """Derive the readback document from the exact raw output of HK7A_COMMAND."""
    try:
        lines = raw.decode("utf-8").splitlines()
    except UnicodeDecodeError:
        raise ValueError("HK7A_RAW_INVALID") from None
    if len(lines) != 4:
        raise ValueError("HK7A_RAW_INVALID")
    observed = lines[0]
    _parse_utc(observed, "HK7A_RAW_INVALID")
    stat_parts = lines[1].split(" ")
    sum_parts = lines[2].split("  ")
    if (len(stat_parts) != 3 or stat_parts[1:] != ["444", "root:root"] or len(sum_parts) != 2 or
            sum_parts[1] != stat_parts[0] or not _is_hex64(sum_parts[0]) or
            not stat_parts[0].startswith("/opt/linux-gate/")):
        raise ValueError("HK7A_RAW_INVALID")
    doc = _json(lines[3].encode(), "HK7A_RAW")
    routes = {r.get("id"): r for r in doc.get("routes", []) if isinstance(r, dict)}
    if set(routes) != {"R-17A-FACT-PACK-WRITE", "R-17B-QUEUE-OUTBOX-READ", "R-17-TS-SHADOW-S-STATUS"}:
        raise ValueError("HK7A_RAW_INVALID")
    ts = routes["R-17-TS-SHADOW-S-STATUS"]
    if ts.get("enabled") is not True:
        raise ValueError("HK7A_TS_STATUS_NOT_ENABLED")
    return {"schema": "Q122_HK7A_READBACK_V1", "observedAt": observed, "host": "smartflow-vps",
            "command": HK7A_COMMAND,
            "allowlistCurrentTarget": os.path.basename(stat_parts[0]),
            "allowlistSha256": sum_parts[0], "mode": doc.get("mode"),
            "R17A": routes["R-17A-FACT-PACK-WRITE"].get("enabled"),
            "R17B": routes["R-17B-QUEUE-OUTBOX-READ"].get("enabled"),
            "tsStatusVerbSha256": ts.get("sha256"),
            "rawSha256": hashlib.sha256(raw).hexdigest()}


def hk7a_build(raw_path, out_path):
    parent, name = TOOLS._parent_fd(raw_path)
    try:
        raw = _read_member(parent, name, 65536)
    finally:
        os.close(parent)
    TOOLS.marker_create(out_path, hk7a_from_raw(raw))
    return "HK7A_READBACK_CREATED"


def verify_hk7a(path, raw_path, now=None):
    now = now or datetime.now(timezone.utc)
    parent, name = TOOLS._parent_fd(path)
    try:
        doc = _json(_read_member(parent, name, 65536), "HK7A_READBACK")
    finally:
        os.close(parent)
    parent, name = TOOLS._parent_fd(raw_path)
    try:
        raw = _read_member(parent, name, 65536)
    finally:
        os.close(parent)
    keys = set(HK7A_EXPECTED) | {"observedAt", "rawSha256"}
    if not isinstance(doc, dict) or set(doc) != keys:
        raise ValueError("Q122_HK_NOT_EXACT_7A:KEYS")
    for key, value in HK7A_EXPECTED.items():
        if doc[key] != value or type(doc[key]) is not type(value):
            raise ValueError("Q122_HK_NOT_EXACT_7A:" + key)
    if doc["rawSha256"] != hashlib.sha256(raw).hexdigest():
        raise ValueError("Q122_HK_NOT_EXACT_7A:rawSha256")
    if hk7a_from_raw(raw) != doc:
        raise ValueError("Q122_HK_NOT_EXACT_7A:RAW_MISMATCH")
    observed = _parse_utc(doc["observedAt"], "Q122_HK_NOT_EXACT_7A:observedAt")
    if not (now - timedelta(seconds=3600) <= observed <= now + timedelta(seconds=60)):
        raise ValueError("Q122_HK_NOT_EXACT_7A:observedAt")
    return "Q122_HK_EXACT_7A"


# ---- Mac-only alert inputs (Phase-2 prerequisite, findings 6 and 7) ----
STATUS_SCHEMA = "Q137_MAC_STATUS_PUSH_V1"
STATUS_SMALL = {"tun-probe-status.json": "tun-probe", "hk-mysql-backup-status.json": "hk-mysql-backup"}
MAX_SMALL = 64 * 1024
MAX_PROJECTION = 8 * 1024 * 1024
PROJECTION_NAME = re.compile(r"^CYCLE_READINGS_PROJECTION_[0-9]{4}-[0-9]{2}-[0-9]{2}\.json$")
PROJECTION_SUBDIR = "cycle-readings"
DEFAULT_MIRROR = os.path.expanduser("~/.local/state/q137-mac-status")
# The paths the alert rules resolve: tun-probe / hk-mysql-backup are relative to the
# root-owned release (rules.json sources.*.path); the successor rules map
# checks.cycleReadingsFreshness.rawProjectionDir to the Linux mirror (a Linux-only path).
RULE_TUN = "/opt/kayla-ops/current/tun-probe-status.json"
RULE_HK = "/opt/kayla-ops/current/hk-mysql-backup-status.json"
RULE_PROJECTION_DIR = "/home/kayla/.local/state/q137-mac-status/cycle-readings"
TUN_MAX_MINUTES = 20      # rules.json sources.tun-probe.staleMinutes
HK_MAX_HOURS = 27         # rules.json sources.hk-mysql-backup.maxAgeHours
PROJECTION_MAX_HOURS = 48


def _status_stamp(name, doc, now):
    """Return the producer timestamp of one status document (validated)."""
    if not isinstance(doc, dict):
        raise ValueError("STATUS_DOC_INVALID:" + name)
    if name == "tun-probe-status.json":
        field = "at"
        if not isinstance(doc.get("state"), str):
            raise ValueError("STATUS_DOC_INVALID:" + name)
    elif name == "hk-mysql-backup-status.json":
        field = "at"
        if not isinstance(doc.get("status"), str) or not isinstance(doc.get("day"), str):
            raise ValueError("STATUS_DOC_INVALID:" + name)
    else:
        field = "generatedAt"
        if doc.get("schemaVersion") != "CYCLE_READINGS_PROJECTION_V1" or not isinstance(doc.get("inputs"), list):
            raise ValueError("STATUS_DOC_INVALID:" + name)
    stamp = _parse_utc(doc.get(field), "STATUS_TIME_INVALID:" + name)
    if stamp > now + MAX_SKEW:
        raise ValueError("STATUS_TIME_INVALID:" + name)
    return stamp


def receive_status(raw, mirror=None, now=None):
    """Verify one Q137_MAC_STATUS_PUSH_V1 envelope, then install every file
    atomically (temp + rename).  Nothing is installed when any member is invalid;
    a document older than the one already mirrored is refused; identical bytes
    are a no-op."""
    now = now or datetime.now(timezone.utc)
    mirror = mirror or DEFAULT_MIRROR
    env = _json(raw, "STATUS_ENVELOPE")
    if (not isinstance(env, dict) or set(env) != {"schema", "pushedAt", "files"} or
            env["schema"] != STATUS_SCHEMA or not isinstance(env["files"], dict) or not env["files"]):
        raise ValueError("STATUS_ENVELOPE_INVALID")
    _time(env["pushedAt"], "STATUS_ENVELOPE", now)
    staged = []
    for name in sorted(env["files"]):
        item = env["files"][name]
        small = name in STATUS_SMALL
        if not (small or PROJECTION_NAME.match(name)):
            raise ValueError("STATUS_NAME_REFUSED:" + name)
        if not isinstance(item, dict) or set(item) != {"sha256", "b64"} or not _is_hex64(item["sha256"]):
            raise ValueError("STATUS_MEMBER_INVALID:" + name)
        try:
            body = base64.b64decode(item["b64"], validate=True)
        except (binascii.Error, TypeError, ValueError):
            raise ValueError("STATUS_MEMBER_INVALID:" + name) from None
        if len(body) > (MAX_SMALL if small else MAX_PROJECTION) or not body:
            raise ValueError("STATUS_MEMBER_SIZE:" + name)
        if hashlib.sha256(body).hexdigest() != item["sha256"]:
            raise ValueError("STATUS_SHA_MISMATCH:" + name)
        stamp = _status_stamp(name, _json(body, "STATUS_MEMBER"), now)
        staged.append((name, body, stamp))
    root = pathlib.Path(mirror)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
    try:
        root_fd = os.open(root, flags)
    except OSError:
        raise ValueError("STATUS_MIRROR_INVALID") from None
    results = []
    try:
        row = os.fstat(root_fd)
        if row.st_uid != os.geteuid() or stat.S_IMODE(row.st_mode) & 0o022:
            raise ValueError("STATUS_MIRROR_OWNER_MODE_INVALID")
        plan = []
        for name, body, stamp in staged:
            sub = root_fd
            if name not in STATUS_SMALL:
                try:
                    os.mkdir(PROJECTION_SUBDIR, 0o700, dir_fd=root_fd)
                except FileExistsError:
                    pass
                sub = os.open(PROJECTION_SUBDIR, flags, dir_fd=root_fd)
            try:
                current = _read_existing(sub, name)
                if current is not None:
                    if current == body:
                        plan.append((name, None, sub != root_fd))
                        continue
                    try:
                        old = _status_stamp(name, _json(current, "STATUS_MIRROR"), now)
                    except ValueError:
                        old = None  # an unreadable mirror member is replaced, never trusted
                    if old is not None and stamp < old:
                        raise ValueError("STATUS_OLDER_THAN_MIRROR:" + name)
                plan.append((name, body, sub != root_fd))
            finally:
                if sub != root_fd:
                    os.close(sub)
        for name, body, nested in plan:
            if body is None:
                results.append(name + "=UNCHANGED")
                continue
            sub = os.open(PROJECTION_SUBDIR, flags, dir_fd=root_fd) if nested else root_fd
            tmp = ".q137-status-" + secrets.token_hex(8)
            try:
                TOOLS._create(sub, tmp, body)
                os.rename(tmp, name, src_dir_fd=sub, dst_dir_fd=sub)
                os.fsync(sub)
            finally:
                if nested:
                    os.close(sub)
            results.append(name + "=INSTALLED")
    finally:
        os.close(root_fd)
    return "STATUS_RECEIVED " + " ".join(results)


def _read_existing(dir_fd, name):
    """Bytes of an existing mirror member, None when absent; a symlink, odd
    mode or foreign owner is refused (the mirror is ours alone)."""
    try:
        return TOOLS._read(dir_fd, name, maximum=MAX_PROJECTION)
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        raise ValueError("STATUS_MIRROR_MEMBER_INVALID:" + name) from None


def _read_status_file(path):
    """Read through the path the alert rules use (a symlink is expected here)."""
    try:
        with open(path, "rb") as fh:
            raw = fh.read(MAX_PROJECTION + 1)
    except OSError:
        raise ValueError("STATUS_UNREADABLE:" + str(path)) from None
    if len(raw) > MAX_PROJECTION:
        raise ValueError("STATUS_OVERSIZE:" + str(path))
    return raw


def status_fresh(tun=RULE_TUN, hk=RULE_HK, projection_dir=RULE_PROJECTION_DIR, now=None):
    """Phase-2 gate: tun-probe <= 20 min, hk-mysql-backup <= 27 h, and a newest
    cycle-readings projection <= 48 h carrying a USDCNH_FXCM input, each read
    exactly as the Linux alert rules read it.  Raises STATUS_NOT_FRESH:*."""
    now = now or datetime.now(timezone.utc)
    out = []
    for name, path, limit in (("tun-probe-status.json", tun, timedelta(minutes=TUN_MAX_MINUTES)),
                              ("hk-mysql-backup-status.json", hk, timedelta(hours=HK_MAX_HOURS))):
        stamp = _status_stamp(name, _json(_read_status_file(path), "STATUS_FILE"), now)
        age = now - stamp
        if age > limit:
            raise ValueError("STATUS_NOT_FRESH:%s:age_s=%d:limit_s=%d" % (STATUS_SMALL[name], age.total_seconds(), limit.total_seconds()))
        out.append("%s=age_s:%d" % (STATUS_SMALL[name], max(0, age.total_seconds())))
    newest = None
    try:
        names = sorted(n for n in os.listdir(projection_dir) if PROJECTION_NAME.match(n))
    except OSError:
        raise ValueError("STATUS_NOT_FRESH:cycle-readings:DIR_UNREADABLE") from None
    for name in names:
        doc = _json(_read_status_file(os.path.join(projection_dir, name)), "STATUS_FILE")
        stamp = _status_stamp(name, doc, now)
        if newest is None or stamp > newest[0]:
            newest = (stamp, doc)
    if newest is None:
        raise ValueError("STATUS_NOT_FRESH:cycle-readings:RAW_PROJECTION_MISSING")
    if now - newest[0] > timedelta(hours=PROJECTION_MAX_HOURS):
        raise ValueError("STATUS_NOT_FRESH:cycle-readings:age_s=%d" % (now - newest[0]).total_seconds())
    if not any(isinstance(i, dict) and i.get("seriesId") == "USDCNH_FXCM" for i in newest[1]["inputs"]):
        raise ValueError("STATUS_NOT_FRESH:cycle-readings:USDCNH_INPUT_MISSING")
    out.append("cycle-readings=age_s:%d" % max(0, (now - newest[0]).total_seconds()))
    return "STATUS_FRESH " + " ".join(out)


def main(argv=None):
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    rec = sub.add_parser("receive")
    rec.add_argument("entry")
    obs = sub.add_parser("verify-observation")
    obs.add_argument("path"); obs.add_argument("--expect", type=int, required=True)
    shadow = sub.add_parser("shadow-reconcile")
    shadow.add_argument("source"); shadow.add_argument("dest")
    verdict = sub.add_parser("step5-verdict")
    verdict.add_argument("snapshot"); verdict.add_argument("run_dir")
    verdict.add_argument("--engine-rc", type=int, required=True)
    verdict.add_argument("--now", required=True); verdict.add_argument("--rules", required=True)
    hkb = sub.add_parser("hk7a-build")
    hkb.add_argument("raw"); hkb.add_argument("out")
    hkv = sub.add_parser("verify-hk7a")
    hkv.add_argument("path"); hkv.add_argument("raw")
    rs = sub.add_parser("receive-status")
    rs.add_argument("mirror", nargs="?", default=None)
    sf = sub.add_parser("status-fresh")
    sf.add_argument("--tun", default=RULE_TUN)
    sf.add_argument("--hk", default=RULE_HK)
    sf.add_argument("--projection-dir", default=RULE_PROJECTION_DIR)
    args = parser.parse_args(argv)
    try:
        if args.command == "receive":
            result = receive(args.entry)
        elif args.command == "verify-observation":
            result = verify_observation(args.path, args.expect)
        elif args.command == "step5-verdict":
            try:
                findings = step5_verdict(args.snapshot, args.run_dir, args.engine_rc,
                                         args.now, args.rules)
            except Step5Stale as exc:
                print(str(exc), file=sys.stderr)
                return 4
            doc = [{"class": c, "kind": k, "key": key} for c, k, key in findings]
            TOOLS.marker_create(str(pathlib.Path(args.run_dir) / "FINDINGS.json"),
                                {"schema": "Q122_STEP5_FINDINGS_V1", "findings": doc})
            for row in doc:
                print("FINDING %s %s %s" % (row["class"], row["kind"], row["key"]))
            result = "PASS_WITH_LINUX_FINDINGS:%d" % len(doc) if doc else "PASS"
        elif args.command == "hk7a-build":
            result = hk7a_build(args.raw, args.out)
        elif args.command == "verify-hk7a":
            result = verify_hk7a(args.path, args.raw)
        elif args.command == "receive-status":
            result = receive_status(sys.stdin.buffer.read(14 * 1024 * 1024 + 1)[:14 * 1024 * 1024], args.mirror)
        elif args.command == "status-fresh":
            result = status_fresh(args.tun, args.hk, args.projection_dir)
        else:
            result = shadow_reconcile(args.source, args.dest)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(type(exc).__name__ + ":" + str(exc), file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
