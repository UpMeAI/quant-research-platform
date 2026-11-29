#!/bin/bash
# #122 Phase 1 / #137 Phase 2 Mac-side read-only producer.
#
#   q137-mac-snapshot.sh observe  OUT_FILE
#   q137-mac-snapshot.sh snapshot OUT_DIR rehearsal
#   q137-mac-snapshot.sh snapshot OUT_DIR final OBSERVATION_FILE
#   q137-mac-snapshot.sh push     BUNDLE_DIR|OBSERVATION_FILE
#   q137-mac-snapshot.sh push-status fast|all
#
# observe  runs `launchctl list` exactly once and writes a create-only 0600
#          Q137_MAC_SENDER_OBSERVATION_V1 file (the exact schema consumed by
#          relay-alert-runtime-tools.py sender-readback-create).
# snapshot copies the Mac alert agent's agent-state.json under the agent's own
#          flock into a create-only 0700 Q137_MAC_STATE_BUNDLE_V1 directory
#          with a SHA256SUMS manifest.  It refuses while an agent invocation is
#          in flight (launchctl PID or held agent.lock).  `final` additionally
#          requires zero loaded senders now and a fresh macSenders=0
#          observation, and refuses a state file written after that
#          observation.  The Linux receiver (q137-transport.py receive) turns a
#          verified final bundle into the Q137_FINAL_STATE_SNAPSHOT_V1 that
#          final-reconcile consumes; the transport receipt hash cannot exist
#          before transport, so the Mac never writes that wrapper itself.
# push     copies one bundle, or one observation file, into a new
#          create-only 0700 Linux inbox directory with 0600 files, then runs
#          the reviewed Linux receiver, which verifies every sha256 before
#          accepting.  Nothing on the Mac is changed; launchd is only read.
#
# push-status sends the Mac-only alert inputs the Linux alert rules cannot read
#          from the Mac: tun-probe-status.json and hk-mysql-backup-status.json
#          (`fast`), plus the newest CYCLE_READINGS_PROJECTION_*.json (`all`).
#          One Q137_MAC_STATUS_PUSH_V1 envelope (sha256 per member) goes to the
#          reviewed Linux receiver (`receive-status`) over stdin; the receiver
#          installs atomically and refuses older-than-mirror documents.  A
#          missing or unsafe source refuses the whole push (never a partial,
#          silently thinner one).  Nothing on the Mac is changed.  Run it from
#          launchd every 5 min (`fast`) and hourly (`all`); see
#          com.upmeai.q137-status-push-*.plist.template.
#
# Never reads, prints or hashes credentials.  bash 3.2 compatible; invoke as
# `/bin/bash q137-mac-snapshot.sh ...` from any shell (zsh included).
set -euo pipefail

LABEL=com.kaylame.coordinator.alert-agent
LAUNCHCTL=${Q137_LAUNCHCTL:-/bin/launchctl}
PYTHON=${Q137_PYTHON:-/usr/bin/python3}
SSH=${Q137_SSH:-/usr/bin/ssh}
STATE_DIR=${Q137_MAC_ALERT_STATE:-/Users/kaylame/KaylaProject/artifacts/coordinator/ops/alerts/state}
LINUX_TARGET=${Q137_LINUX_TARGET:-kayla@192.168.10.135}
LINUX_KEY=${Q137_LINUX_KEY:-$HOME/.ssh/id_ed25519_linux_research}
LINUX_INBOX=${Q137_LINUX_INBOX:-/home/kayla/.local/state/q137-inbox}
LINUX_RECEIVER=${Q137_LINUX_RECEIVER:-}
STATUS_SRC=${Q137_MAC_STATUS_DIR:-/Users/kaylame/KaylaProject/artifacts/coordinator/ops}
PROJECTION_SRC=${Q137_MAC_PROJECTION_DIR:-/Users/kaylame/KaylaProject/portfolio-desk/inbox/ASHARE_V6/ashare_v6}
LINUX_STATUS_MIRROR=${Q137_LINUX_STATUS_MIRROR:-}

die() { echo "Q137_MAC_REFUSED:$1" >&2; exit 1; }

sha256_stream() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d' ' -f1
  else sha256sum | cut -d' ' -f1; fi
}
sha256_file() { sha256_stream <"$1"; }

safe_path() {
  case "$1" in
    /*) ;;
    *) die PATH_NOT_ABSOLUTE ;;
  esac
  case "$1" in
    *[!A-Za-z0-9._/-]*|*/../*|*/..|*//*) die PATH_UNSAFE ;;
  esac
}

# Capture `launchctl list` once into FILE; errexit aborts on launchctl failure
# instead of silently counting zero.
launchctl_capture() {
  "$LAUNCHCTL" list </dev/null >"$1"
}

# Count loaded sender rows (exact label) in a captured listing.
sender_count() {
  awk -F'\t' -v label="$LABEL" '$3 == label { n++ } END { print n + 0 }' "$1"
}

# 1 when any loaded sender row carries a numeric PID (a run is in flight).
sender_in_flight() {
  awk -F'\t' -v label="$LABEL" '$3 == label && $1 ~ /^[0-9]+$/ { n++ } END { print (n > 0) ? 1 : 0 }' "$1"
}

new_private_tmp() {
  local dir
  dir=$(mktemp -d "${TMPDIR:-/tmp}/q137-mac.XXXXXXXX")
  chmod 0700 "$dir"
  printf '%s\n' "$dir"
}

cmd_observe() {
  local out=${1:?OBSERVE_OUT_REQUIRED} listing count digest observed
  safe_path "$out"
  test ! -e "$out" && test ! -L "$out" || die OBSERVATION_EXISTS
  WORK=$(new_private_tmp)
  trap 'rm -rf -- "$WORK"' EXIT
  listing=$WORK/launchctl-list.out
  launchctl_capture "$listing"
  count=$(sender_count "$listing")
  digest=$(sha256_file "$listing")
  observed=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  (
    umask 077
    set -C
    printf '{"macSenders":%s,"observedAt":"%s","schema":"Q137_MAC_SENDER_OBSERVATION_V1","stdoutSha256":"%s"}\n' \
      "$count" "$observed" "$digest" >"$out"
  )
  chmod 0600 "$out"
  echo "Q137_MAC_OBSERVED macSenders=$count"
}

cmd_snapshot() {
  local out=${1:?SNAPSHOT_OUT_REQUIRED} phase=${2:?SNAPSHOT_PHASE_REQUIRED} observation=${3:-}
  local listing count inflight digest obs_sha=-
  safe_path "$out"
  case "$phase" in
    rehearsal) test -z "$observation" || die REHEARSAL_TAKES_NO_OBSERVATION ;;
    final) test -n "$observation" || die FINAL_REQUIRES_OBSERVATION; safe_path "$observation" ;;
    *) die SNAPSHOT_PHASE_INVALID ;;
  esac
  test ! -e "$out" && test ! -L "$out" || die BUNDLE_EXISTS
  WORK=$(new_private_tmp)
  trap 'rm -rf -- "$WORK"' EXIT
  listing=$WORK/launchctl-list.out
  launchctl_capture "$listing"
  count=$(sender_count "$listing")
  inflight=$(sender_in_flight "$listing")
  digest=$(sha256_file "$listing")
  test "$inflight" = 0 || die AGENT_IN_FLIGHT
  if test "$phase" = final; then
    test "$count" = 0 || die MAC_SENDER_STILL_LOADED
    test -f "$observation" && test ! -L "$observation" || die OBSERVATION_MISSING
    obs_sha=$(sha256_file "$observation")
  fi
  mkdir -m 0700 -- "$out" || die BUNDLE_EXISTS
  "$PYTHON" -I - "$STATE_DIR" "$out" "$phase" "$count" "$digest" "$obs_sha" "$observation" <<'Q137_SNAPSHOT_PY'
import fcntl, hashlib, json, os, stat, sys
from datetime import datetime, timezone, timedelta
state_dir, out, phase, count, listing_sha, obs_sha, observation = sys.argv[1:8]
MAX = 8 * 1024 * 1024
def refuse(code):
    print("Q137_MAC_REFUSED:" + code, file=sys.stderr); sys.exit(1)
def no_dupes(pairs):
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("DUPLICATE_KEY")
    return dict(pairs)
def read_regular(dir_fd, name, maximum):
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=dir_fd)
    try:
        row = os.fstat(fd)
        if not stat.S_ISREG(row.st_mode) or row.st_size > maximum:
            refuse("SOURCE_METADATA_INVALID")
        raw = b""
        while len(raw) <= maximum:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            raw += chunk
        if len(raw) > maximum:
            refuse("SOURCE_OVERSIZE")
        return raw, row
    finally:
        os.close(fd)
def create(dir_fd, name, raw):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
    try:
        view = memoryview(raw)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
try:
    src = os.open(state_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
except OSError:
    refuse("STATE_DIR_INVALID")
dst = os.open(out, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
obs_doc = None
if phase == "final":
    obs_dir, obs_name = os.path.split(observation)
    ofd = os.open(obs_dir, os.O_RDONLY | os.O_DIRECTORY)
    try:
        obs_raw, obs_row = read_regular(ofd, obs_name, 4096)
    finally:
        os.close(ofd)
    if stat.S_IMODE(obs_row.st_mode) != 0o600 or obs_row.st_uid != os.geteuid():
        refuse("OBSERVATION_OWNER_MODE_INVALID")
    if hashlib.sha256(obs_raw).hexdigest() != obs_sha:
        refuse("OBSERVATION_CHANGED")
    try:
        obs_doc = json.loads(obs_raw, object_pairs_hook=no_dupes)
        observed = datetime.fromisoformat(obs_doc["observedAt"].replace("Z", "+00:00"))
    except (ValueError, KeyError, TypeError, AttributeError):
        refuse("OBSERVATION_INVALID")
    now = datetime.now(timezone.utc)
    if (set(obs_doc) != {"schema", "observedAt", "macSenders", "stdoutSha256"} or
            obs_doc["schema"] != "Q137_MAC_SENDER_OBSERVATION_V1" or
            obs_doc["macSenders"] != 0 or isinstance(obs_doc["macSenders"], bool)):
        refuse("OBSERVATION_NOT_ZERO_SENDERS")
    if observed.tzinfo is None or observed < now - timedelta(minutes=5) or observed > now + timedelta(minutes=1):
        refuse("OBSERVATION_STALE")
# Hold the agent's own lock (non-blocking) for the whole copy: a held lock
# means an invocation is in flight.  The lock file is opened read-only and is
# never created or truncated here.
try:
    lock = os.open("agent.lock", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=src)
except FileNotFoundError:
    lock = None
if lock is not None:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        refuse("AGENT_IN_FLIGHT")
try:
    raw, row = read_regular(src, "agent-state.json", MAX)
finally:
    if lock is not None:
        os.close(lock)
if stat.S_IMODE(row.st_mode) & 0o077 or row.st_uid != os.geteuid():
    refuse("STATE_OWNER_MODE_INVALID")
try:
    doc = json.loads(raw, object_pairs_hook=no_dupes)
except ValueError:
    refuse("AGENT_STATE_INVALID")
if (not isinstance(doc, dict) or doc.get("schema") != "ALERT_AGENT_STATE_V1" or
        not isinstance(doc.get("incidents"), dict)):
    refuse("AGENT_STATE_INVALID")
if obs_doc is not None:
    observed = datetime.fromisoformat(obs_doc["observedAt"].replace("Z", "+00:00"))
    if int(row.st_mtime) > observed.timestamp():
        refuse("MAC_STATE_CHANGED_AFTER_BOOTOUT")
captured = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
create(dst, "agent-state.json", raw)
files = {"agent-state.json": raw}
if obs_doc is not None:
    create(dst, "mac-sender-observation.json", obs_raw)
    files["mac-sender-observation.json"] = obs_raw
bundle = {
    "schema": "Q137_MAC_STATE_BUNDLE_V1",
    "phase": "PHASE2_FINAL" if phase == "final" else "PHASE1_REHEARSAL",
    "capturedAt": captured,
    "agentStateSha256": hashlib.sha256(raw).hexdigest(),
    "agentStateMtime": iso(row.st_mtime),
    "launchctlStdoutSha256": listing_sha,
    "macSendersLoaded": int(count),
    "macBootoutReadbackSha256": hashlib.sha256(obs_raw).hexdigest() if obs_doc is not None else None,
}
bundle_raw = (json.dumps(bundle, sort_keys=True, separators=(",", ":")) + "\n").encode()
create(dst, "bundle.json", bundle_raw)
files["bundle.json"] = bundle_raw
sums = "".join(hashlib.sha256(files[name]).hexdigest() + "  " + name + "\n" for name in sorted(files))
create(dst, "SHA256SUMS", sums.encode())
os.fsync(dst)
print("Q137_MAC_SNAPSHOT_CREATED phase=" + bundle["phase"] + " incidents=" + str(len(doc["incidents"])))
Q137_SNAPSHOT_PY
}

verify_local_sums() {
  local bundle=$1 line sum name
  while IFS= read -r line; do
    sum=${line%%  *}; name=${line#*  }
    case "$name" in agent-state.json|bundle.json|mac-sender-observation.json) ;; *) die BUNDLE_ENTRY_INVALID ;; esac
    test -f "$bundle/$name" && test ! -L "$bundle/$name" || die BUNDLE_ENTRY_INVALID
    test "$(sha256_file "$bundle/$name")" = "$sum" || die BUNDLE_SHA_MISMATCH
  done <"$bundle/SHA256SUMS"
}

cmd_push() {
  local source=${1:?PUSH_SOURCE_REQUIRED} name dest file
  safe_path "$source"
  test -n "$LINUX_RECEIVER" || die RECEIVER_REQUIRED
  safe_path "$LINUX_RECEIVER"; safe_path "$LINUX_INBOX"
  case "$LINUX_TARGET" in *[!A-Za-z0-9._@-]*) die TARGET_UNSAFE ;; esac
  name=${source##*/}
  name=${name%.json}
  case "$name" in ''|.*|*[!A-Za-z0-9._-]*) die SOURCE_NAME_UNSAFE ;; esac
  if test -d "$source" && test ! -L "$source"; then
    test -f "$source/SHA256SUMS" && test ! -L "$source/SHA256SUMS" || die BUNDLE_MISSING
    verify_local_sums "$source"
  elif test -f "$source" && test ! -L "$source"; then
    :
  else
    die SOURCE_MISSING
  fi
  dest=$LINUX_INBOX/$name
  # Options precede the destination; -n detaches stdin for non-streaming calls.
  linux_n() { "$SSH" -n -o BatchMode=yes -o IdentitiesOnly=yes -i "$LINUX_KEY" "$LINUX_TARGET" "$1"; }
  linux_in() { "$SSH" -o BatchMode=yes -o IdentitiesOnly=yes -i "$LINUX_KEY" "$LINUX_TARGET" "$1"; }
  # Create-only: plain mkdir fails when the inbox entry already exists.
  linux_n "umask 077 && mkdir -p -m 0700 -- '$LINUX_INBOX' && mkdir -m 0700 -- '$dest'" ||
    die REMOTE_INBOX_EXISTS_OR_UNWRITABLE
  if test -d "$source"; then
    for file in "$source"/*; do
      file=${file##*/}
      case "$file" in agent-state.json|bundle.json|mac-sender-observation.json|SHA256SUMS) ;; *) die BUNDLE_ENTRY_INVALID ;; esac
      linux_in "umask 077 && set -C && cat > '$dest/$file'" <"$source/$file" || die REMOTE_WRITE_REFUSED
    done
  else
    linux_in "umask 077 && set -C && cat > '$dest/OBSERVATION.json'" <"$source" || die REMOTE_WRITE_REFUSED
  fi
  linux_n "python3 -I '$LINUX_RECEIVER' receive '$dest'" || die REMOTE_RECEIVE_REFUSED
  echo "Q137_MAC_PUSHED $dest"
}

cmd_push_status() {
  local mode=${1:?PUSH_STATUS_MODE_REQUIRED} envelope
  case "$mode" in fast|all) ;; *) die USAGE ;; esac
  test -n "$LINUX_RECEIVER" || die RECEIVER_REQUIRED
  safe_path "$LINUX_RECEIVER"; safe_path "$STATUS_SRC"; safe_path "$PROJECTION_SRC"
  if test -n "$LINUX_STATUS_MIRROR"; then safe_path "$LINUX_STATUS_MIRROR"; fi
  case "$LINUX_TARGET" in *[!A-Za-z0-9._@-]*) die TARGET_UNSAFE ;; esac
  WORK=$(new_private_tmp)
  trap 'rm -rf -- "$WORK"' EXIT
  envelope=$WORK/envelope.json
  "$PYTHON" -I - "$STATUS_SRC" "$PROJECTION_SRC" "$mode" "$envelope" <<'Q137_STATUS_PY'
import base64, hashlib, json, os, re, stat, sys
from datetime import datetime, timezone
src, proj, mode, out = sys.argv[1:5]
SMALL = ("tun-probe-status.json", "hk-mysql-backup-status.json")
NAME = re.compile(r"^CYCLE_READINGS_PROJECTION_[0-9]{4}-[0-9]{2}-[0-9]{2}\.json$")
def refuse(code):
    print("Q137_MAC_REFUSED:" + code, file=sys.stderr); sys.exit(1)
def read_regular(directory, name, maximum):
    try:
        dfd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=dfd)
    except OSError:
        refuse("STATUS_SOURCE_MISSING:" + name)
    try:
        row = os.fstat(fd)
        if not stat.S_ISREG(row.st_mode) or row.st_size > maximum or row.st_size == 0:
            refuse("STATUS_SOURCE_INVALID:" + name)
        raw = os.read(fd, maximum + 1)
        if len(raw) > maximum:
            refuse("STATUS_SOURCE_OVERSIZE:" + name)
        return raw
    finally:
        os.close(fd); os.close(dfd)
files = {}
for name in SMALL:
    files[name] = read_regular(src, name, 64 * 1024)
if mode == "all":
    try:
        names = sorted(n for n in os.listdir(proj) if NAME.match(n))
    except OSError:
        refuse("PROJECTION_DIR_UNREADABLE")
    if not names:
        refuse("PROJECTION_MISSING")
    files[names[-1]] = read_regular(proj, names[-1], 8 * 1024 * 1024)
env = {"schema": "Q137_MAC_STATUS_PUSH_V1",
       "pushedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
       "files": {n: {"sha256": hashlib.sha256(b).hexdigest(), "b64": base64.b64encode(b).decode("ascii")}
                 for n, b in files.items()}}
fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, "w") as fh:
    json.dump(env, fh, sort_keys=True, separators=(",", ":"))
Q137_STATUS_PY
  linux_in() { "$SSH" -o BatchMode=yes -o IdentitiesOnly=yes -i "$LINUX_KEY" "$LINUX_TARGET" "$1"; }
  linux_in "python3 -I '$LINUX_RECEIVER' receive-status $LINUX_STATUS_MIRROR" <"$envelope" ||
    die REMOTE_STATUS_REFUSED
  echo "Q137_MAC_STATUS_PUSHED mode=$mode"
}

main() {
  local command=${1:-}
  test $# -ge 1 && shift
  case "$command" in
    observe) test $# -eq 1 || die USAGE; cmd_observe "$@" ;;
    snapshot) test $# -eq 2 || test $# -eq 3 || die USAGE; cmd_snapshot "$@" ;;
    push) test $# -eq 1 || die USAGE; cmd_push "$@" ;;
    push-status) test $# -eq 1 || die USAGE; cmd_push_status "$@" ;;
    *) die USAGE ;;
  esac
}

main "$@"
