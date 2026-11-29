#!/bin/bash
# #122 Phase 2 prerequisites, ONE Owner sudo block (create-only, never deletes).
#
#   sudo /bin/bash q122-phase2-owner-root.sh QRP_ROOT
#
# 1. Finding 4 (five-machine/linux/BUDGET_FILE_INVALID): the V13 probe reads
#    <release>/../../RESOURCE_BUDGET_V1.json, i.e. /opt/kayla-ops/RESOURCE_BUDGET_V1.json
#    on Linux, which was never installed (the Mac layout has it two levels above
#    the probe).  Installs the reviewed copy (sha256 pinned in the probe),
#    root:root 0444, create-only.
# 2. Findings 6 and 7: makes the three Mac-only alert inputs, pushed by
#    q137-mac-snapshot.sh push-status into the kayla-owned mirror, readable at
#    the exact paths the installed rules resolve (symlinks, create-only):
#      <release>/tun-probe-status.json            -> MIRROR/tun-probe-status.json
#      <release>/hk-mysql-backup-status.json      -> MIRROR/hk-mysql-backup-status.json
#      /Users/kaylame/.../ASHARE_V6/ashare_v6     -> MIRROR/cycle-readings
#    <release> is the root-owned release directory, OUTSIDE its alerts/
#    inventory, so the V13 alerts hash list is unchanged.
#
# Test seams (never used in production): Q122_ROOT_PREFIX re-roots every
# absolute path; Q122_ALLOW_NONROOT=1 is honoured only together with a prefix.
set -euo pipefail

QRP_ROOT=${1:?QRP_ROOT}
PREFIX=${Q122_ROOT_PREFIX:-}
MIRROR=${Q122_STATUS_MIRROR:-/home/kayla/.local/state/q137-mac-status}
BUDGET_SHA=619b3d9d30203d23dbdfb12111a9629b4c1e11cc0130214a208b9e5cbe702981
PROJ=/Users/kaylame/KaylaProject/portfolio-desk/inbox/ASHARE_V6/ashare_v6

die() { echo "Q122_OWNER_ROOT_REFUSED:$1" >&2; exit 1; }
if test "$(id -u)" != 0; then
  test "${Q122_ALLOW_NONROOT:-}" = 1 && test -n "$PREFIX" || die NOT_ROOT
fi
sha() { sha256sum "$1" | cut -d' ' -f1; }

SRC=$QRP_ROOT/deploy/research-queue/linux/RESOURCE_BUDGET_V1.json
test -f "$SRC" && test ! -L "$SRC" || die BUDGET_SOURCE_MISSING
test "$(sha "$SRC")" = "$BUDGET_SHA" || die BUDGET_SOURCE_SHA

OPT=$PREFIX/opt/kayla-ops
test -d "$OPT" || die OPT_MISSING
RELEASE=$(readlink -f "$OPT/current")
test -d "$RELEASE/alerts" || die RELEASE_MISSING

DEST=$OPT/RESOURCE_BUDGET_V1.json
if test -e "$DEST" || test -L "$DEST"; then
  test -f "$DEST" && test ! -L "$DEST" && test "$(sha "$DEST")" = "$BUDGET_SHA" || die BUDGET_DEST_DIFFERS
else
  cp -n -- "$SRC" "$DEST"           # -n: never overwrite
  chmod 0444 "$DEST"
fi
test "$(sha "$DEST")" = "$BUDGET_SHA" || die BUDGET_READBACK

link() {  # link TARGET LINKPATH: create-only, an existing correct link is accepted
  local target=$1 path=$2
  if test -L "$path"; then
    test "$(readlink "$path")" = "$target" || die "LINK_DIFFERS:$path"
  elif test -e "$path"; then
    die "LINK_PATH_OCCUPIED:$path"
  else
    ln -s -- "$target" "$path"
  fi
}
link "$MIRROR/tun-probe-status.json" "$RELEASE/tun-probe-status.json"
link "$MIRROR/hk-mysql-backup-status.json" "$RELEASE/hk-mysql-backup-status.json"
PROJ_PARENT=$PREFIX${PROJ%/*}
mkdir -p -- "$PROJ_PARENT"
link "$MIRROR/cycle-readings" "$PREFIX$PROJ"
echo Q122_PHASE2_OWNER_ROOT_OK
