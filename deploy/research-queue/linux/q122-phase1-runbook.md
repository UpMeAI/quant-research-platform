# #122 Phase 1 runbook — Linux shadow, no sender

Executes Phase 1 of `OWNER_RUNTIME_AUTHORITY_ALERT_SINGLE_SENDER_Q137.md`
(Linux shadow, no sender) only after that authority is approved and frozen.
User units only; no step here uses `sudo`. It never creates
`SENDER_AUTHORITY`, never enables `kayla-alert-agent.timer`, never touches
Mac launchd, HK, Feishu or QRP authority, and never reads, prints or hashes a
credential value.

Every block is one `/bin/bash -euo pipefail -s -- ARGS <<'EOF'` child process:
it re-derives its own variables from its arguments, stops at the first failed
command, and can be pasted into an interactive bash or zsh without closing it.
A block that does not print its final `Q122_*_OK` line has failed; go to
Rollback. Never re-run a half-finished block blindly.

Channel (reviewed in this PR):

- Mac: `deploy/research-queue/mac/q137-mac-snapshot.sh` (`observe`,
  `snapshot`, `push`); read-only on the Mac.
- Linux: `deploy/research-queue/linux/q137-transport.py` (`receive`,
  `verify-observation`, `shadow-reconcile`, `step5-verdict`, `verify-hk7a`), plus the existing
  `relay-alert-runtime-tools.py runner-ready-create` / `marker-retire`.

A Phase-1 bundle is `PHASE1_REHEARSAL`: it never claims `macSenderAbsent`,
and `final-reconcile` refuses its `PHASE1_SHADOW_SNAPSHOT.json` (this also
keeps `.q137-final-reconcile` out of the live tree, so Phase 2 stays possible).
The Phase-2 `PHASE2_FINAL` bundle (`snapshot OUT final OBSERVATION` after the
Mac bootout) yields `FINAL_STATE_SNAPSHOT.json` in the exact
`Q137_FINAL_STATE_SNAPSHOT_V1` schema consumed by `final-reconcile`; that path
is not run here.

## Inputs

- `QRP_ROOT` / `QRP_HEAD`: the Linux QRP checkout at the reviewed head
  (Linux path, e.g. `/home/kayla/qrp-q137`). Every Linux block that runs a
  QRP tool takes both and re-checks `git rev-parse HEAD` first.
- `MAC_SCRIPT`: the same reviewed head's `q137-mac-snapshot.sh` on the Mac.
- `HK_DIR`: a new Linux directory holding `HK7A_READBACK.json` and
  `HK7A_READBACK.raw`, produced by ops-coord on the Mac with the reviewed
  `deploy/research-queue/mac/q122-hk7a-readback.sh OUT_DIR HK_DIR` (one
  read-only `ssh -n smartflow-vps`; copies create-only to Linux). Step 3
  runs `verify-hk7a`: schema `Q122_HK7A_READBACK_V1`, every field equal to
  the #132 ADDENDUM_7 7a identity (target
  `allowlist.phase1-rut1-ts-alert.v1.137-7a.json`, sha256 `fbc7ba4b…`, mode
  `enforce`, R17A/R17B disabled, TS status verb sha256 `22cac311…`), the raw
  output sha and re-derivation, 0600/owner, and `now − 3600 s ≤ observedAt ≤
  now + 60 s` from the content. Any mismatch is `Q122_HK_NOT_EXACT_7A`, no
  READY.

## Owner / root steps (not performed here)

- The V15 certifier `certify_v13_postinstall_pycache_v15.py` (122 queue dir,
  sha256 `0bd7b5a7…`) refuses non-root (`LINUX_ROOT_REQUIRED`). Its root
  re-run is an Owner step that must PASS **before Phase 2** (not before Phase
  1). Step 1 does the non-root read-only hash re-verify only; Phase 1 evidence
  must not call V15 re-certified.

## External prerequisites (Step 1 stops if any is missing)

- `~/.config/kayla-alerts/runner.env` and `~/.config/ops-alerts/feishu.env`,
  Owner-placed, regular, `kayla` 0600. Presence/mode/owner only.
- `/srv/research-lane/ops-logs/kayla-alerts`: the installed units append their
  logs there and systemd does not create the parent. Step 1 creates it without
  root (`install -d -m 0750`) only when `/srv/research-lane/ops-logs` is a
  kayla-owned writable directory (observed 11-29: `kayla:kayla 0750`);
  otherwise Step 1 stops and the directory is a root step.

## Step 1 — re-verify release/config/units, prerequisites (Linux)

```sh
/bin/bash -euo pipefail -s -- "$QRP_ROOT" "$QRP_HEAD" <<'Q122_STEP1'
QRP_ROOT=${1:?QRP_ROOT}; QRP_HEAD=${2:?QRP_HEAD}
test "$QRP_HEAD" = "$(/usr/bin/git -C "$QRP_ROOT" rev-parse HEAD)"
T=$QRP_ROOT/deploy/research-queue/linux
RELEASE=$(readlink -f /opt/kayla-ops/current)
CONFIG=$(readlink -f /opt/kayla-ops/config/current)
test "$RELEASE" = /opt/kayla-ops/releases/release-v13-e2e4691ee19c
test "$CONFIG" = /opt/kayla-ops/config/releases/config-bootstrap-v13-e2e4691ee19c
python3 -I - "$T/relay-alert-successor.py" "$RELEASE/alerts" "$CONFIG/rules.json" <<'PY'
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("succ", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
if m.inventory(pathlib.Path(sys.argv[2])) != m.BASE_RELEASE: sys.exit("RELEASE_HASH_MISMATCH")
if m.sha(pathlib.Path(sys.argv[3])) != m.BASE_RULES_SHA256: sys.exit("RULES_HASH_MISMATCH")
PY
for u in kayla-alert-agent kayla-alert-checks kayla-five-machine-probe; do
  cmp "$RELEASE/alerts/systemd/$u.service" "$HOME/.config/systemd/user/$u.service"
  cmp "$RELEASE/alerts/systemd/$u.timer" "$HOME/.config/systemd/user/$u.timer"
  test "$(systemctl --user is-enabled "$u.timer" || true)" = disabled
  test "$(systemctl --user is-active "$u.timer" || true)" = inactive
done
test ! -e "$HOME/.config/kayla-alerts/RUNNER_READY"
for f in "$HOME/.config/kayla-alerts/runner.env" "$HOME/.config/ops-alerts/feishu.env"; do
  test -f "$f"; test ! -L "$f"
  test "$(stat -c '%U:%a' "$f")" = kayla:600
done
LOGS=/srv/research-lane/ops-logs
test -d "$LOGS" && test ! -L "$LOGS" && test "$(stat -c '%U' "$LOGS")" = kayla && test -w "$LOGS" ||
  { echo Q122_LOG_PARENT_NEEDS_ROOT >&2; exit 1; }
install -d -m 0750 "$LOGS/kayla-alerts"
test ! -L "$LOGS/kayla-alerts"
test "$(stat -c '%U:%G:%a' "$LOGS/kayla-alerts")" = kayla:kayla:750
echo Q122_STEP1_OK
Q122_STEP1
```

## Step 2 — Mac state into a NEW Linux shadow state

On the Mac (read-only). `LINUX_QRP_ROOT` is the Linux path, passed
explicitly; the block refuses when it is empty.

```sh
/bin/bash -euo pipefail -s -- "$MAC_SCRIPT" "$LINUX_QRP_ROOT" "$RUN" <<'Q122_STEP2_MAC'
S=${1:?MAC_SCRIPT}; L=${2:?LINUX_QRP_ROOT}; RUN=${3:?RUN}
case "$L" in /*) ;; *) echo Q122_LINUX_QRP_ROOT_INVALID >&2; exit 1 ;; esac
D=/Users/kaylame/KaylaProject/artifacts/coordinator/ops/q122-phase1
mkdir -p -m 0700 "$D"
export Q137_LINUX_RECEIVER=$L/deploy/research-queue/linux/q137-transport.py
/bin/bash "$S" observe "$D/obs-$RUN.json"
/bin/bash "$S" snapshot "$D/bundle-$RUN" rehearsal
/bin/bash "$S" push "$D/bundle-$RUN"
/bin/bash "$S" push "$D/obs-$RUN.json"
echo Q122_STEP2_MAC_OK
Q122_STEP2_MAC
```

`RUN` is a fresh UTC stamp (`date -u +%Y%m%dT%H%M%SZ`). `snapshot` refuses
`AGENT_IN_FLIGHT` while a Mac run holds the lock; re-run the whole block with
a new `RUN`. `push` creates `~/.local/state/q137-inbox/<name>` create-only
(0700, files 0600) and runs `receive` (schema, sha256, age ≤ 5 min, owner,
mode, regular files; refuses symlinks, extra entries and a second receive).

On Linux, within five minutes of the snapshot:

```sh
/bin/bash -euo pipefail -s -- "$QRP_ROOT" "$RUN" <<'Q122_STEP2_LINUX'
QRP_ROOT=${1:?QRP_ROOT}; RUN=${2:?RUN}
T=$QRP_ROOT/deploy/research-queue/linux
IN=$HOME/.local/state/q137-inbox
SHADOW=$HOME/.local/state/kayla-alerts-q122-shadow-$RUN
python3 -I "$T/q137-transport.py" verify-observation "$IN/obs-$RUN/OBSERVATION.json" --expect 1
python3 -I "$T/q137-transport.py" shadow-reconcile \
  "$IN/bundle-$RUN/PHASE1_SHADOW_SNAPSHOT.json" "$SHADOW"
BEFORE=$(sha256sum "$SHADOW/agent-state.json")
if python3 -I "$T/q137-transport.py" shadow-reconcile \
    "$IN/bundle-$RUN/PHASE1_SHADOW_SNAPSHOT.json" "$SHADOW"; then
  echo Q122_REPLAY_NOT_REFUSED >&2; exit 1
fi
test "$BEFORE" = "$(sha256sum "$SHADOW/agent-state.json")"
echo Q122_STEP2_LINUX_OK
Q122_STEP2_LINUX
```

`macSenders` must be exactly 1 (the Mac is still the only sender); any other
count is ambiguous and goes to Rollback.

## Step 3 — READY and the two non-sender timers

Gated on the exact HK 7a readback. Timers are enabled only after
`runner-ready-create` succeeded and READY reads back.

```sh
/bin/bash -euo pipefail -s -- "$QRP_ROOT" "$QRP_HEAD" "$HK_DIR" <<'Q122_STEP3'
QRP_ROOT=${1:?QRP_ROOT}; QRP_HEAD=${2:?QRP_HEAD}; HK=${3:?HK_DIR}
test "$QRP_HEAD" = "$(/usr/bin/git -C "$QRP_ROOT" rev-parse HEAD)"
T=$QRP_ROOT/deploy/research-queue/linux
python3 -I "$T/q137-transport.py" verify-hk7a "$HK/HK7A_READBACK.json" "$HK/HK7A_READBACK.raw"
RELEASE=$(readlink -f /opt/kayla-ops/current)
CONFIG=$(readlink -f /opt/kayla-ops/config/current)
READY=$HOME/.config/kayla-alerts/RUNNER_READY
test "$(systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
python3 -I "$T/relay-alert-runtime-tools.py" runner-ready-create "$READY" "$RELEASE" "$CONFIG"
test -f "$READY"; test ! -L "$READY"
test "$(stat -c '%U:%a' "$READY")" = kayla:600
for u in kayla-five-machine-probe kayla-alert-checks; do
  systemctl --user enable --now "$u.timer"
  test "$(systemctl --user is-enabled "$u.timer")" = enabled
  test "$(systemctl --user is-active "$u.timer")" = active
done
test "$(systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
test "$(systemctl --user is-active kayla-alert-agent.timer || true)" = inactive
echo Q122_STEP3_OK
Q122_STEP3
```

## Step 4 — two natural cycles

No manual `systemctl start` of a service. Run the block once after the first
natural run of both units (`CYCLE=1`) and once after a later natural run
(`CYCLE=2`). Exit times are realtime epoch seconds
(`systemctl show --timestamp=unix`), compared with the `RUNNER_READY` mtime:

- a never-run unit has an empty exit time and is refused;
- `CYCLE=1` requires each unit's exit to be strictly after READY (an exit
  from before Step 3 cannot count) and records it create-only;
- `CYCLE=2` requires each exit to be strictly after READY and strictly after
  the recorded `CYCLE=1` exit, so the two cycles are distinct. Realtime values
  survive a reboot.

```sh
/bin/bash -euo pipefail -s -- "$RUN1" "$CYCLE" <<'Q122_STEP4'
RUN1=${1:?RUN1}; CYCLE=${2:?CYCLE}
case "$CYCLE" in 1|2) ;; *) exit 1 ;; esac
READY=$HOME/.config/kayla-alerts/RUNNER_READY
REC=$HOME/.local/state/q122-step4-$RUN1
test -f "$READY"; test ! -L "$READY"
READY_AT=$(stat -c %Y "$READY")
exit_at() {
  local v
  v=$(systemctl --user show "$1.service" -p ExecMainExitTimestamp --timestamp=unix --value)
  case "$v" in @[0-9]*) printf '%s\n' "${v#@}" ;; *) echo "Q122_NO_NATURAL_EXIT:$1" >&2; return 1 ;; esac
}
line=""
for u in kayla-alert-checks kayla-five-machine-probe; do
  test "$(systemctl --user show "$u.service" -p Result --value)" = success
  test "$(systemctl --user show "$u.service" -p ExecMainStatus --value)" = 0
  at=$(exit_at "$u")
  test "$at" -gt "$READY_AT" || { echo "Q122_EXIT_NOT_AFTER_READY:$u" >&2; exit 1; }
  line="$line $u=$at"
done
test "$(systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
test "$(systemctl --user is-active kayla-alert-agent.service || true)" = inactive
test ! -e "$HOME/.local/state/kayla-alerts/messages.jsonl"
if test "$CYCLE" = 1; then
  ( umask 077; set -C; printf '%s\n' "$line" >"$REC" )
else
  test -f "$REC"; test ! -L "$REC"
  test "$(wc -w <"$REC")" -eq 2
  for pair in $(cat "$REC"); do
    u=${pair%%=*}; first=${pair#*=}
    test "$(exit_at "$u")" -gt "$first" || { echo "Q122_SECOND_CYCLE_NOT_DISTINCT:$u" >&2; exit 1; }
  done
fi
echo "Q122_STEP4_CYCLE${CYCLE}_OK"
Q122_STEP4
```

Pass = `Q122_STEP4_CYCLE1_OK` then `Q122_STEP4_CYCLE2_OK` (two distinct natural
exits per unit after READY, each `Result=success`, `ExecMainStatus=0`), the
agent disabled/inactive, and no Linux `messages.jsonl` (no Feishu call). A
missing/stale/unreadable source stays distinct in the checks output, never
healthy.

## Step 5 — deterministic replay verdict

After the two cycles, repeat Step 2 (Mac and Linux blocks) with a new `RUN`,
then run this block at once. It copies that fresh shadow state plus the Linux
checks just produced into a private directory and runs the installed V13
Engine once with `--dry-run` in a transient user unit with
`RestrictAddressFamilies=AF_UNIX` (no egress; enforced on this host),
`ALERTS_STATE` = the private copy and `ALERTS_NOW` = the engine start time
(so the checker uses the engine's exact clock). Neither the live tree nor
Feishu is touched. `step5-verdict` applies the reviewed rule:

- **FAIL → Rollback** (exit 1): engine exit ≠ 0; any row `mode ≠ dry-run`; a
  re-key signature (a new open key whose `(rule, source)` matches a Mac-open
  key this pass did not report); a Mac `firstSeenAt` change; an `ALERT`, a
  `BATCH` line or a new held alert for a key the Mac already sent; a `RESEND`
  of a Mac key before its cadence is due (`lastSentAt + gap − 20 s > now`, P1
  `firstMinutes`/`thenMinutes` by `resendCount`, else `p2DedupeHours`).
- **STALE_INPUT** (exit 4): the shadow `capturedAt` is more than 5 min older
  than the engine start. Repeat Step 2 + Step 5 once with a new `RUN`; a
  second STALE_INPUT is a deterministic failure → Rollback.
- **PASS_WITH_LINUX_FINDINGS** (exit 0): Phase 1 continues. Every finding
  (`LINUX_NEW`, `MAC_UNSENT_WOULD_SEND`, `MAC_KEY_RECOVERY`, `DUE_RESEND`,
  `DIGEST_DUE`, `DIGEST_REPEAT`, `OTHER`) is printed and written to
  `$P/FINDINGS.json`; each one blocks Phase 2 until it has a written
  disposition.
- **PASS** (exit 0): no findings.

New held entries are classified exactly like the message they defer, so the
verdict does not depend on quiet hours.

```sh
/bin/bash -euo pipefail -s -- "$QRP_ROOT" "$QRP_HEAD" "$RUN" <<'Q122_STEP5'
QRP_ROOT=${1:?QRP_ROOT}; QRP_HEAD=${2:?QRP_HEAD}; RUN=${3:?RUN}
test "$QRP_HEAD" = "$(/usr/bin/git -C "$QRP_ROOT" rev-parse HEAD)"
T=$QRP_ROOT/deploy/research-queue/linux
SNAP=$HOME/.local/state/q137-inbox/bundle-$RUN/PHASE1_SHADOW_SNAPSHOT.json
SHADOW=$HOME/.local/state/kayla-alerts-q122-shadow-$RUN
A=$(readlink -f /opt/kayla-ops/current)/alerts
RULES=$(readlink -f /opt/kayla-ops/config/current)/rules.json
P=$HOME/.local/state/kayla-alerts-q122-dedupe-$RUN
test ! -e "$P"
install -d -m 0700 "$P"
install -m 0600 "$SHADOW/agent-state.json" "$P/agent-state.json"
cp -R "$HOME/.local/state/kayla-alerts/checks" "$P/checks"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
set +e
systemd-run --user --quiet --wait --pipe --collect -p RestrictAddressFamilies=AF_UNIX \
  -E ALERTS_HOME="$A" -E ALERTS_RULES_FILE="$RULES" -E ALERTS_STATE="$P" -E ALERTS_NOW="$NOW" \
  /usr/bin/python3 -I "$A/agent.py" run --dry-run </dev/null
ENGINE_RC=$?
python3 -I "$T/q137-transport.py" step5-verdict "$SNAP" "$P" \
  --engine-rc "$ENGINE_RC" --now "$NOW" --rules "$RULES"
VERDICT_RC=$?
set -e
case "$VERDICT_RC" in
  0) ;;
  4) echo Q122_STEP5_STALE_INPUT_REPEAT_ONCE >&2; exit 4 ;;
  *) echo Q122_STEP5_FAIL_ROLLBACK >&2; exit 1 ;;
esac
du -sb "$HOME/.local/state/kayla-alerts"
echo Q122_STEP5_OK
Q122_STEP5
```

Keep `$P` (state, messages, `FINDINGS.json`) as evidence in every outcome.

## Rollback (any failure, ambiguous sender count or new deterministic failure)

`RUNNER_READY` is retired only after every Linux alert unit is proven
inactive within a bounded wait; otherwise the block stops with READY
untouched and escalates. The tools path is pinned to the reviewed head.

```sh
/bin/bash -euo pipefail -s -- "$QRP_ROOT" "$QRP_HEAD" <<'Q122_ROLLBACK'
QRP_ROOT=${1:?QRP_ROOT}; QRP_HEAD=${2:?QRP_HEAD}
test "$QRP_HEAD" = "$(/usr/bin/git -C "$QRP_ROOT" rev-parse HEAD)"
T=$QRP_ROOT/deploy/research-queue/linux
systemctl --user disable --now kayla-alert-checks.timer kayla-five-machine-probe.timer
systemctl --user stop kayla-alert-checks.service kayla-five-machine-probe.service
inactive() {
  test "$(systemctl --user is-enabled "$1.timer" || true)" = disabled &&
  test "$(systemctl --user is-active "$1.timer" || true)" = inactive &&
  test "$(systemctl --user is-active "$1.service" || true)" = inactive   # andlist-ok: predicate, consumed by `if`
}
ok=no
for i in $(seq 1 60); do
  if inactive kayla-alert-checks && inactive kayla-five-machine-probe && inactive kayla-alert-agent; then
    ok=yes; break
  fi
  sleep 2
done
test "$ok" = yes || { echo Q122_LINUX_INACTIVITY_UNPROVEN_READY_KEPT >&2; exit 1; }
READY=$HOME/.config/kayla-alerts/RUNNER_READY
if test -e "$READY"; then
  python3 -I "$T/relay-alert-runtime-tools.py" marker-retire "$READY" "$(printf '%x' "$(date -u +%s)")"
fi
test ! -e "$READY"
echo Q122_ROLLBACK_OK
Q122_ROLLBACK
```

`marker-retire` keeps a hard-link archive; nothing is deleted. Shadow states,
replay copies, inbox entries, receipts, findings and logs are preserved as
evidence. The Mac sender is never touched in Phase 1.

## Phase-2 prerequisites recorded here (not fixed by this runbook)

- `tun-probe`: `rules.json` `sources.tun-probe.path = ../tun-probe-status.json`
  resolves under the V13 release on Linux, where the file does not exist, so
  `mac/check-stale/tun-probe` opens (P2, not dry-run). Needs a disposition
  (Linux source path, retired, or dryRun) before Phase 2.
- `hk-mysql-backup`: `../hk-mysql-backup-status.json` is missing on Linux;
  the source goes `ok:false`/frozen with no stale incident, so the Mac-open
  `mac/cron/hk-mysql-backup` would neither resend nor close. Needs a
  disposition before Phase 2.
