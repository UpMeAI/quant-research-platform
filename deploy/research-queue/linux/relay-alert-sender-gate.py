#!/usr/bin/env python3
"""q137 sender gate for the canonical Linux alert agent (q137-authority-enforce).

Installed by the 12-08 Linux release only, as the ExecStart of the drop-in
kayla-alert-agent.service.d/q137-authority.conf (release path
systemd/kayla-alert-agent.service.d/q137-authority.conf).

Rule (plan-coord, relay-README.ERRATUM_1.md):
- q137_guard.validated_context() passes (valid create-only release marker and
  SENDER_AUTHORITY, zero Mac / one Linux sender, the agent timer enabled and
  active, and config/current == the config of the authority's mode with all
  content pins): exec the canonical agent exactly as the base unit would
  (`python3 -I $ALERTS_HOME/agent.py run`). NO_EGRESS therefore still sends in
  the dry config; LIVE sends in the live config.
- Otherwise (authority mismatch or invalid): send exactly ONE fixed P1 notice,
  Q137_AUTHORITY_MISMATCH, per episode, nothing else, and exit 78 so the unit is
  failed (the user manager shows degraded), never silently stopped. The agent
  does not run, so heartbeat.json ages and the stale rules keep their meaning.
- Episode bookkeeping: after the notice is delivered (ok) a create-only 0600
  marker <ALERTS_STATE>/q137-authority-mismatch.json suppresses further sends.
  A failed delivery leaves no marker, so the next run tries again (still one
  delivered notice). When the guard passes again the marker is fsync'd and,
  after an existence check, renamed in the same directory to
  q137-authority-mismatch.resolved-<UTC>.json (-1..-9 suffix if that name is
  taken; never replaced, never deleted) and the agent runs normally; a later
  mismatch is a new episode. Output files: relay-README.ERRATUM_1.md,
  "Gate output files".
No secret is read except through the agent's own feishu.load_alert_config, and
nothing secret is printed or logged.
"""
import errno
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
from datetime import datetime, timezone


HERE = pathlib.Path(__file__).resolve().parent
REFUSED_EXIT = 78
NOTICE_KEY = "q137/authority-mismatch"
MARKER = "q137-authority-mismatch.json"
RESOLVED_PREFIX = "q137-authority-mismatch.resolved-"
RESOLVED_SLOTS = 10
URL_KEY, SECRET_KEY = "FEISHU_ALERT_WEBHOOK_URL", "FEISHU_ALERT_SIGN_SECRET"
DEFAULT_ORDER = ("direct", "proxy", "en0")


def _load_guard():
    path = HERE / "q137_guard.py"
    if not path.exists():
        path = HERE / "relay-alert-guard.py"
    spec = importlib.util.spec_from_file_location("q137_guard_gate", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check(guard=None):
    """(True, None) when the canonical agent may egress, else (False, code)."""
    guard = guard or _load_guard()
    try:
        guard.validated_context()
        return True, None
    except ValueError as exc:
        return False, getattr(exc, "q137_step", "environment") + ":" + str(exc)
    except (OSError, json.JSONDecodeError, subprocess.SubprocessError, KeyError) as exc:
        return False, getattr(exc, "q137_step", "environment") + ":" + type(exc).__name__


def notice_text(code):
    return ("【P1】Q137_AUTHORITY_MISMATCH Linux 告警发送方的 q137 授权与当前配置不符（" + code +
            "），已停止 Linux 全部告警发送，本次故障只发这一条。处理：systemctl --user status "
            "kayla-alert-agent.service；按 relay-README.ERRATUM_1.md 核对 SENDER_AUTHORITY 与 config/current。")


def _now():
    return datetime.now(timezone.utc).replace(microsecond=0)


def _append_row(state, row):
    with open(state / "messages.jsonl", "a", encoding="utf-8") as stream:
        stream.write(json.dumps(row, ensure_ascii=False) + "\n")


def handle_mismatch(code, state, send, mode, now=None):
    """One delivered notice per episode; returns the outcome name."""
    now = now or _now()
    state = pathlib.Path(state)
    marker = state / MARKER
    if marker.exists():
        return "ALREADY_NOTIFIED"
    text = notice_text(code)
    if mode != "live":
        result = {"ok": True, "transport": "dry-run"}
    else:
        try:
            result = send(text)
        except Exception as exc:  # never let a transport bug hide the refusal
            result = {"ok": False, "error": type(exc).__name__}
    _append_row(state, {"at": now.isoformat().replace("+00:00", "Z"),
                        "mode": "live" if mode == "live" else "dry-run",
                        "kind": "AUTHORITY", "level": "P1", "keys": [NOTICE_KEY],
                        "ok": result.get("ok") is True, "transport": result.get("transport"),
                        "error": result.get("error"), "text": text})
    if mode != "live":
        return "DRY_RUN"
    if result.get("ok") is not True:
        return "NOTICE_FAILED"
    raw = (json.dumps({"schema": "Q137_AUTHORITY_MISMATCH_V1", "code": code,
                       "sentAt": now.isoformat().replace("+00:00", "Z")},
                      sort_keys=True, separators=(",", ":")) + "\n").encode()
    fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        os.write(fd, raw)
        os.fsync(fd)
    finally:
        os.close(fd)
    return "NOTIFIED"


def _fsync_path(path, flags):
    fd = os.open(path, flags)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def handle_recovery(state, now=None):
    """Close the episode: rename the marker onto the gate's own resolved-<UTC> file.

    No delete of any kind (AGENT_NO_DELETE_RULE_20261201.md addition 1): the
    marker is fsync'd, an existence check picks a resolved name no file holds,
    and os.rename moves the marker there inside the same directory. The only
    name a rename can land on is the gate's own output file
    q137-authority-mismatch.resolved-<UTC>[-N].json (relay-README.ERRATUM_1.md,
    "Gate output files"); an existing file of that name is never replaced.
    """
    now = now or _now()
    state = pathlib.Path(state)
    marker = state / MARKER
    if not marker.exists():
        return "CLEAN"
    _fsync_path(marker, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    stem = RESOLVED_PREFIX + now.strftime("%Y%m%dT%H%M%SZ")
    for n in range(RESOLVED_SLOTS):
        target = state / (stem + ("" if n == 0 else "-%d" % n) + ".json")
        if os.path.lexists(target):  # existence check: never rename over another file
            continue
        os.rename(marker, target)    # same directory, the gate's own output file
        _fsync_path(state, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        return "RECOVERED"
    raise FileExistsError(errno.EEXIST, "Q137_RESOLVED_NAMES_TAKEN", str(state / (stem + ".json")))


def _read_mode(home):
    try:
        return "live" if (pathlib.Path(home) / "MODE").read_text(encoding="utf-8").strip() == "live" else "dry-run"
    except OSError:
        return "dry-run"


def _feishu_sender(home):
    spec = importlib.util.spec_from_file_location("q137_gate_feishu", pathlib.Path(home) / "feishu.py")
    feishu = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(feishu)
    configured = os.environ.get("ALERTS_TRANSPORT_ORDER")
    order = tuple(x for x in configured.split(",") if x) if configured else DEFAULT_ORDER

    def send(text):
        try:
            url, secret = feishu.load_alert_config(os.environ.get("ALERTS_FEISHU_ENV", ""), URL_KEY, SECRET_KEY)
        except feishu.FeishuConfigError:
            return {"ok": False, "error": "FEISHU_CONFIG"}
        return feishu.send_text(text, url, secret, order=order)
    return send


def main(argv=None, execv=os.execv, send=None, guard=None):
    argv = list(sys.argv[1:] if argv is None else argv) or ["run"]
    home = pathlib.Path(os.environ["ALERTS_HOME"])
    state = pathlib.Path(os.environ["ALERTS_STATE"])
    ok, code = check(guard)
    if ok:
        handle_recovery(state)
        execv(sys.executable, [sys.executable, "-I", str(home / "agent.py")] + argv)
        return 0  # only reached when execv is a test double
    state.mkdir(parents=True, exist_ok=True)
    outcome = handle_mismatch(code, state, send or _feishu_sender(home), _read_mode(home))
    print("Q137_AUTHORITY_MISMATCH:" + code + ":" + outcome, file=sys.stderr)
    return REFUSED_EXIT


if __name__ == "__main__":
    sys.exit(main())
