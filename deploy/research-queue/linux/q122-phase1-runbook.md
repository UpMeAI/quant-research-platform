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
  `verify-observation`, `shadow-reconcile`, `dedupe-check`), plus the existing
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
  (Linux path, e.g. `/home/kayla/qrp-q137`).
- `MAC_SCRIPT`: the same reviewed head's `q137-mac-snapshot.sh` on the Mac.
- `HK7A_READBACK`: a Linux file written by the coordinator's existing
  read-only HK gate re-read, first line exactly `HK_GATE_EXACT_7A`, at most
  60 minutes old when Step 3 starts. Step 3 refuses without it.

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
  test -f "$f" && test ! -L "$f"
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

Gated on the HK exact-7a re-read. Timers are enabled only after
`runner-ready-create` succeeded and READY reads back.

```sh
/bin/bash -euo pipefail -s -- "$HK7A_READBACK" "$Q122_TOOLS" <<'Q122_STEP3'
HK=${1:?HK7A_READBACK}; TOOLS=${2:?Q122_TOOLS}
test -f "$HK" && test ! -L "$HK"
test "$(head -n 1 "$HK")" = HK_GATE_EXACT_7A
test $(( $(date +%s) - $(stat -c %Y "$HK") )) -le 3600
RELEASE=$(readlink -f /opt/kayla-ops/current)
CONFIG=$(readlink -f /opt/kayla-ops/config/current)
READY=$HOME/.config/kayla-alerts/RUNNER_READY
test "$(systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
python3 -I "$TOOLS/relay-alert-runtime-tools.py" runner-ready-create \
  "$READY" "$RELEASE" "$CONFIG"
test -f "$READY" && test ! -L "$READY"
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

`Q122_TOOLS` is `$QRP_ROOT/deploy/research-queue/linux` (Linux path); Step 3
and Rollback refuse when it is empty.

## Step 4 — two natural cycles

No manual `systemctl start` of a service. After each natural run of both
timers (checks 300 s, probe 600 s):

```sh
/bin/bash -euo pipefail -s <<'Q122_STEP4'
for u in kayla-alert-checks kayla-five-machine-probe; do
  systemctl --user show "$u.service" -p Result -p ExecMainStatus -p ExecMainExitTimestamp
  test "$(systemctl --user show "$u.service" -p Result --value)" = success
done
test "$(systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
test "$(systemctl --user is-active kayla-alert-agent.service || true)" = inactive
test ! -e "$HOME/.local/state/kayla-alerts/messages.jsonl"
echo Q122_STEP4_CYCLE_OK
Q122_STEP4
```

Pass = two distinct `ExecMainExitTimestamp` values per unit with
`Result=success`, the agent disabled/inactive, and no Linux `messages.jsonl`
(no Feishu call). A missing/stale/unreadable source must stay distinct in the
checks output, never healthy.

## Step 5 — deterministic no-duplicate replay proof

After the two cycles, repeat Step 2 (Mac and Linux blocks) with a new `RUN`
so the Mac state is fresh, then run the installed V13 Engine once in
`--dry-run` over a private copy of that shadow state plus the Linux checks
just produced. The engine runs in a transient user unit with
`RestrictAddressFamilies=AF_UNIX` (no egress; enforced on this host) and
`ALERTS_STATE` pointing at the private copy, so neither the live tree nor
Feishu is touched. `dedupe-check` refuses if any Mac-open incident is re-keyed
(new open key with the same rule and source) or re-opened (changed
`firstSeenAt`), or if the pass wrote any message (live, a Mac re-send, or any
other dry-run send).

```sh
/bin/bash -euo pipefail -s -- "$QRP_ROOT" "$RUN" <<'Q122_STEP5'
QRP_ROOT=${1:?QRP_ROOT}; RUN=${2:?RUN}
T=$QRP_ROOT/deploy/research-queue/linux
SHADOW=$HOME/.local/state/kayla-alerts-q122-shadow-$RUN
A=$(readlink -f /opt/kayla-ops/current)/alerts
RULES=$(readlink -f /opt/kayla-ops/config/current)/rules.json
P=$HOME/.local/state/kayla-alerts-q122-dedupe-$RUN
test ! -e "$P"
install -d -m 0700 "$P"
install -m 0600 "$SHADOW/agent-state.json" "$P/agent-state.json"
cp -R "$HOME/.local/state/kayla-alerts/checks" "$P/checks"
systemd-run --user --quiet --wait --pipe --collect -p RestrictAddressFamilies=AF_UNIX \
  -E ALERTS_HOME="$A" -E ALERTS_RULES_FILE="$RULES" -E ALERTS_STATE="$P" \
  /usr/bin/python3 -I "$A/agent.py" run --dry-run </dev/null
python3 -I "$T/q137-transport.py" dedupe-check "$SHADOW/agent-state.json" "$P"
du -sb "$HOME/.local/state/kayla-alerts"
echo Q122_STEP5_OK
Q122_STEP5
```

Any refusal is a Phase-1 failure: go to Rollback and keep `$P` as evidence.

## Rollback (any failure, ambiguous sender count or new deterministic failure)

`RUNNER_READY` is retired only after every Linux alert unit is proven
inactive within a bounded wait; otherwise the block stops with READY
untouched and escalates.

```sh
/bin/bash -euo pipefail -s -- "$Q122_TOOLS" <<'Q122_ROLLBACK'
TOOLS=${1:?Q122_TOOLS}
systemctl --user disable --now kayla-alert-checks.timer kayla-five-machine-probe.timer
systemctl --user stop kayla-alert-checks.service kayla-five-machine-probe.service
inactive() {
  test "$(systemctl --user is-enabled "$1.timer" || true)" = disabled &&
  test "$(systemctl --user is-active "$1.timer" || true)" = inactive &&
  test "$(systemctl --user is-active "$1.service" || true)" = inactive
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
  python3 -I "$TOOLS/relay-alert-runtime-tools.py" marker-retire "$READY" "$(printf '%x' "$(date -u +%s)")"
fi
test ! -e "$READY"
echo Q122_ROLLBACK_OK
Q122_ROLLBACK
```

`marker-retire` keeps a hard-link archive; nothing is deleted. Shadow states,
dedupe copies, inbox entries, receipts and logs are preserved as evidence. The
Mac sender is never touched in Phase 1.
