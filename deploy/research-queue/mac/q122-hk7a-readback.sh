#!/bin/bash
# #122 Phase-1 Step-3 gate producer (run by ops-coord on the Mac).
#
#   q122-hk7a-readback.sh OUT_DIR [LINUX_DEST_DIR]
#
# Runs ONE read-only `ssh -n smartflow-vps` (readlink/stat/sha256sum/jq of the
# HK gate allowlist; no write, no route exercised), stores the exact raw
# output as OUT_DIR/HK7A_READBACK.raw and derives the create-only 0600
# Q122_HK7A_READBACK_V1 document OUT_DIR/HK7A_READBACK.json from it with the
# reviewed q137-transport.py.  With LINUX_DEST_DIR, both files are copied
# create-only (0700 dir, 0600 files) to that new directory on the Linux host;
# Step 3 runs `verify-hk7a` there.  bash 3.2 compatible.
set -euo pipefail

SSH=${Q137_SSH:-/usr/bin/ssh}
PYTHON=${Q137_PYTHON:-/usr/bin/python3}
HK_HOST=${Q122_HK_HOST:-smartflow-vps}
LINUX_TARGET=${Q137_LINUX_TARGET:-kayla@192.168.10.135}
LINUX_KEY=${Q137_LINUX_KEY:-$HOME/.ssh/id_ed25519_linux_research}
HERE=$(cd "$(dirname "$0")" && pwd)
TRANSPORT=$HERE/../linux/q137-transport.py

die() { echo "Q122_HK7A_REFUSED:$1" >&2; exit 1; }
safe_path() {
  case "$1" in /*) ;; *) die PATH_NOT_ABSOLUTE ;; esac
  case "$1" in *[!A-Za-z0-9._/-]*|*/../*|*/..|*//*) die PATH_UNSAFE ;; esac
}

out=${1:?OUT_DIR_REQUIRED}
dest=${2:-}
safe_path "$out"
test $# -le 2 || die USAGE
test ! -e "$out" && test ! -L "$out" || die OUT_EXISTS
command_text=$("$PYTHON" -I -c '
import importlib.util, sys
spec = importlib.util.spec_from_file_location("q137_transport_hk7a", sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
sys.stdout.write(module.HK7A_COMMAND)' "$TRANSPORT")
mkdir -m 0700 -- "$out" || die OUT_EXISTS
(
  umask 077
  set -C
  "$SSH" -n -o BatchMode=yes -o ConnectTimeout=20 "$HK_HOST" "$command_text" >"$out/HK7A_READBACK.raw"
) || die HK_READ_FAILED
"$PYTHON" -I "$TRANSPORT" hk7a-build "$out/HK7A_READBACK.raw" "$out/HK7A_READBACK.json"
if test -n "$dest"; then
  safe_path "$dest"
  case "$LINUX_TARGET" in *[!A-Za-z0-9._@-]*) die TARGET_UNSAFE ;; esac
  "$SSH" -n -o BatchMode=yes -o IdentitiesOnly=yes -i "$LINUX_KEY" "$LINUX_TARGET" \
    "umask 077 && mkdir -m 0700 -- '$dest'" || die LINUX_DEST_EXISTS_OR_UNWRITABLE
  for f in HK7A_READBACK.raw HK7A_READBACK.json; do
    "$SSH" -o BatchMode=yes -o IdentitiesOnly=yes -i "$LINUX_KEY" "$LINUX_TARGET" \
      "umask 077 && set -C && cat > '$dest/$f'" <"$out/$f" || die LINUX_WRITE_REFUSED
  done
fi
echo "Q122_HK7A_READBACK_WRITTEN $out"
