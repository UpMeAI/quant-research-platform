#!/bin/bash
# JD-8 layer 3, host-side evidence: the sandbox the unit judgment-desk.service asks for, applied through a transient user unit (systemd-run --user),
# with one forbidden write, one forbidden connection, one forbidden-environment start and a start that passes inside the sandbox.
# It creates files only under the scratch dir it is given, and deletes nothing. Output is the evidence.
#   usage: host_evidence.sh <repo-checkout-dir> <scratch-dir>      NODE=/path/to/node (default: node)   SD_SCOPE=--user (default) | --system (root, run by ops-coord)
# Exit 0 = every check passed; 1 = a check failed; 2 = all checks that could run passed, but the manager did not apply the mount directives
# (a --user manager cannot build a mount namespace without user namespaces, so ReadOnlyPaths / ProtectSystem are silently not applied there):
# the strict-mount checks are then INCONCLUSIVE and must be re-run with SD_SCOPE=--system as root before JD-8 layer 3 is closed.
# The export and playbook dirs are made 0555 here, as they are on the host (owned by the sync user, not writable by the desk user), so a write is
# refused by the mode bits (errno 13) when the manager gave no mount namespace, and by the read-only mount (errno 30) when it did.
set -u
. "$(dirname "$0")/net_probe_classify.sh"
REPO=${1:?repo checkout dir}; WORK=${2:?scratch dir}; NODE=${NODE:-node}
EXP=$WORK/export; PBS=$WORK/playbooks; ARC=$WORK/archive; SOCK=$WORK/gateway.sock
mkdir -p "$EXP" "$PBS" "$ARC"
chmod 0555 "$EXP" "$PBS"; chmod 0755 "$ARC"
FAIL=0; INCONCLUSIVE=0
SCOPE=${SD_SCOPE:---user}
say() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
pass() { say "PASS $*"; }
fail() { say "FAIL $*"; FAIL=1; }
inconclusive() { say "INCONCLUSIVE $*"; INCONCLUSIVE=1; }
# the same directives as the unit (ReadOnlyPaths / ReadWritePaths / ProtectSystem / RestrictAddressFamilies=AF_UNIX / IPAddressDeny / NoNewPrivileges / PrivateTmp)
PROPS=(-p ProtectSystem=strict -p "ReadOnlyPaths=$EXP $PBS" -p "ReadWritePaths=$ARC" -p PrivateTmp=yes -p NoNewPrivileges=yes -p RestrictAddressFamilies=AF_UNIX -p IPAddressDeny=any)
run() { systemd-run "$SCOPE" --wait --pipe --quiet "${PROPS[@]}" "$@"; }
say "systemd $(systemctl --version | head -1)"
say "directives: ReadOnlyPaths=$EXP $PBS | ReadWritePaths=$ARC | ProtectSystem=strict | RestrictAddressFamilies=AF_UNIX | IPAddressDeny=any | NoNewPrivileges=yes"

PYW='import sys
try:
    open(sys.argv[1] + "/jd_evidence_write", "w").write("x")
    print("ALLOWED")
except OSError as e:
    print("DENIED errno=%s %s" % (e.errno, e.strerror))'
out=$(run python3 -c "$PYW" "$EXP" 2>&1 | tail -1); say "write into read-only export dir -> $out"
case "$out" in DENIED*) pass "forbidden write refused (export dir)";; *) fail "export dir accepted a write";; esac
out=$(run python3 -c "$PYW" "$PBS" 2>&1 | tail -1); say "write into read-only playbook state dir -> $out"
case "$out" in DENIED*) pass "forbidden write refused (playbook state dir)";; *) fail "playbook state dir accepted a write";; esac
out=$(run python3 -c "$PYW" "$ARC" 2>&1 | tail -1); say "write into the archive dir -> $out"
case "$out" in ALLOWED*) pass "the archive dir is the one writable place";; *) fail "archive dir refused a write";; esac
out=$(run python3 -c "$PYW" "$WORK" 2>&1 | tail -1); say "write into the scratch root (outside the three dirs) -> $out"
case "$out" in
  DENIED*) pass "everything outside the archive is read-only (ProtectSystem=strict applied)";;
  *) inconclusive "the manager ($SCOPE) did not apply the mount directives: a path outside the archive accepted a write; re-run as root with SD_SCOPE=--system";;
esac

PYN='import socket
r = []
# 192.0.2.1 is TEST-NET-1 (RFC 5737): non-routable, so nothing should arrive anywhere. A TIMEOUT still means the packet left the host, so the deny did
# not work: only an immediate local refusal (EPERM from IPAddressDeny, EACCES, EAFNOSUPPORT from RestrictAddressFamilies=AF_UNIX) is a pass.
LOCAL = (1, 13, 97)
for fam, name, addr in ((socket.AF_INET, "AF_INET", ("192.0.2.1", 443)), (socket.AF_INET6, "AF_INET6", ("::1", 9))):
    try:
        s = socket.socket(fam, socket.SOCK_STREAM); s.settimeout(2); s.connect(addr); r.append(name + " CONNECTED")
    except OSError as e:
        if e.errno in LOCAL:
            r.append("%s LOCAL_REFUSED errno=%s %s" % (name, e.errno, e.strerror))
        else:
            r.append("%s NOT_DENIED_LOCALLY %s" % (name, "timeout" if isinstance(e, socket.timeout) else "errno=%s %s" % (e.errno, e.strerror)))
try:
    socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).close(); r.append("AF_UNIX allowed")
except OSError as e:
    r.append("AF_UNIX DENIED %s" % e)
print(" | ".join(r))'
out=$(run python3 -c "$PYN" 2>&1 | tail -1); say "network attempts -> $out"
verdict=$(classify_net "$out")
case "$verdict" in
  PASS) pass "outbound attempts refused locally and immediately; AF_UNIX is available";;
  *) fail "network probe: $verdict";;
esac

JD="$NODE $REPO/services/judgment-desk/cli.js ask --market CN --question evidence"
out=$(run -E PGPASSWORD=synthetic -E JD_EXPORT_DIR="$EXP" -E JD_PLAYBOOK_STATE_DIR="$PBS" -E JD_ARCHIVE_DIR="$ARC" -E JD_GATEWAY_SOCKET="$SOCK" $JD 2>&1 | tail -1); say "start with a DB account in the env -> $out"
case "$out" in *JD_FORBIDDEN_ENV*) pass "start refused: forbidden environment variable";; *) fail "desk started with a DB account in its env";; esac
out=$(run -E BINANCE_API_KEY=synthetic -E JD_EXPORT_DIR="$EXP" -E JD_PLAYBOOK_STATE_DIR="$PBS" -E JD_ARCHIVE_DIR="$ARC" -E JD_GATEWAY_SOCKET="$SOCK" $JD 2>&1 | tail -1); say "start with an exchange key in the env -> $out"
case "$out" in *JD_FORBIDDEN_ENV*) pass "start refused: exchange key";; *) fail "desk started with an exchange key in its env";; esac
out=$(run -E JD_EXPORT_DIR="$EXP" -E JD_PLAYBOOK_STATE_DIR="$PBS" -E JD_ARCHIVE_DIR="$ARC" -E JD_GATEWAY_SOCKET="$SOCK" $JD 2>&1 | tail -1); say "clean start inside the sandbox (shipped config, switch OFF) -> $out"
case "$out" in *'"status":"OFF"'*) pass "inside the sandbox the guard sees the dirs refuse writes and the desk starts (and does nothing: OFF)";; *) fail "clean start inside the sandbox did not reach OFF";; esac
mkdir -p "$WORK/open_export" "$WORK/open_playbooks"; chmod 0755 "$WORK/open_export" "$WORK/open_playbooks"
out=$(env -i PATH="$PATH" JD_EXPORT_DIR="$WORK/open_export" JD_PLAYBOOK_STATE_DIR="$WORK/open_playbooks" JD_ARCHIVE_DIR="$ARC" JD_GATEWAY_SOCKET="$SOCK" $NODE "$REPO/services/judgment-desk/cli.js" ask --market CN --question evidence 2>&1 | tail -1); say "same start with writable dirs standing in for the read-only ones (no sandbox, no mode bits) -> $out"
case "$out" in *JD_READONLY_DIR_WRITABLE*) pass "start refused when a read-only dir accepts a write";; *) fail "desk started with writable read-only dirs";; esac
if [ $FAIL != 0 ]; then say "RESULT FAILED"; exit 1; fi
if [ $INCONCLUSIVE != 0 ]; then say "RESULT PASS_WITH_INCONCLUSIVE_MOUNT_CHECKS"; exit 2; fi
say "RESULT ALL_PASS"; exit 0
