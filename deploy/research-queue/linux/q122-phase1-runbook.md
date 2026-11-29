# #122 Phase 1 runbook — Linux shadow, no sender

Executes Phase 1 of `OWNER_RUNTIME_AUTHORITY_ALERT_SINGLE_SENDER_Q137.md`
(Linux shadow, no sender) only after that authority is approved and frozen.
User units only; no step here uses `sudo`. It never creates
`SENDER_AUTHORITY`, never enables `kayla-alert-agent.timer`, never touches
Mac launchd, HK, Feishu or QRP authority, and never reads, prints or hashes a
credential value.

Channel (reviewed in this PR):

- Mac: `deploy/research-queue/mac/q137-mac-snapshot.sh` (`observe`,
  `snapshot`, `push`); read-only on the Mac.
- Linux: `deploy/research-queue/linux/q137-transport.py` (`receive`,
  `verify-observation`, `shadow-reconcile`), plus the existing
  `relay-alert-runtime-tools.py runner-ready-create`.

A Phase-1 bundle is `PHASE1_REHEARSAL`: it never claims `macSenderAbsent`,
and `final-reconcile` refuses its `PHASE1_SHADOW_SNAPSHOT.json`. The Phase-2
`PHASE2_FINAL` bundle (`snapshot OUT final OBSERVATION` after the Mac bootout)
yields `FINAL_STATE_SNAPSHOT.json` in the exact `Q137_FINAL_STATE_SNAPSHOT_V1`
schema consumed by `final-reconcile`; that path is not run here.

## Root-only steps (not performed by this runbook)

- The V15 certifier `certify_v13_postinstall_pycache_v15.py` (122 queue dir,
  sha256 `0bd7b5a7…`) refuses non-root with `LINUX_ROOT_REQUIRED`. Its
  re-run is a root step for the Owner/ops-coord. Step 1 below does only the
  non-root read-only hash re-verify; Phase 1 must not be called certified
  until the root V15 re-run also passes.

## External prerequisites (stop if any is missing)

- `~/.config/kayla-alerts/runner.env` and `~/.config/ops-alerts/feishu.env`,
  Owner-placed, 0600, owned by `kayla`. Checked for presence/mode only.
- The QRP checkout on Linux at the reviewed head (`QRP_ROOT`, `QRP_HEAD`).

## Step 1 — re-verify installed release/config/units (Linux, read-only)

```sh
set -eu
test -n "$QRP_ROOT"; test -n "$QRP_HEAD"
test "$QRP_HEAD" = "$(/usr/bin/git -C "$QRP_ROOT" rev-parse HEAD)"
T=$QRP_ROOT/deploy/research-queue/linux
RELEASE=$(readlink -f /opt/kayla-ops/current)
CONFIG=$(readlink -f /opt/kayla-ops/config/current)
test "$RELEASE" = /opt/kayla-ops/releases/release-v13-e2e4691ee19c
test "$CONFIG" = /opt/kayla-ops/config/releases/config-bootstrap-v13-e2e4691ee19c
# Installed alerts tree and rules must equal the successor's frozen V13 base.
python3 -I - "$T/relay-alert-successor.py" "$RELEASE/alerts" "$CONFIG/rules.json" <<'PY'
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("succ", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
assert m.inventory(pathlib.Path(sys.argv[2])) == m.BASE_RELEASE, "RELEASE_HASH_MISMATCH"
assert m.sha(pathlib.Path(sys.argv[3])) == m.BASE_RULES_SHA256, "RULES_HASH_MISMATCH"
print("Q122_V13_HASHES_OK")
PY
for u in kayla-alert-agent kayla-alert-checks kayla-five-machine-probe; do
  cmp "$RELEASE/alerts/systemd/$u.service" "$HOME/.config/systemd/user/$u.service"
  cmp "$RELEASE/alerts/systemd/$u.timer" "$HOME/.config/systemd/user/$u.timer"
  test "$(systemctl --user is-enabled "$u.timer" || true)" = disabled
  test "$(systemctl --user is-active "$u.timer" || true)" = inactive
done
test ! -e "$HOME/.config/kayla-alerts/RUNNER_READY"
# Presence/mode/owner only; never cat, source, hash or print values.
for f in "$HOME/.config/kayla-alerts/runner.env" "$HOME/.config/ops-alerts/feishu.env"; do
  test -f "$f" && test ! -L "$f"
  test "$(stat -c '%U:%a' "$f")" = kayla:600
done
python3 -I "$T/relay-alert-runtime-tools.py" credential-gate "$HOME/.config/ops-alerts/feishu.env"
```

Also re-read the HK gate as exact 7a by the existing coordinator procedure
(read-only; no HK write).

## Step 2 — Mac state into a NEW Linux shadow state

On the Mac (read-only; `/bin/bash` so it works from zsh). `RUN` is a fresh
UTC stamp; the receiver path is the reviewed Linux checkout.

```sh
RUN=$(date -u +%Y%m%dT%H%M%SZ)
D=/Users/kaylame/KaylaProject/artifacts/coordinator/ops/q122-phase1
mkdir -p -m 0700 "$D"
S=/path/to/qrp/deploy/research-queue/mac/q137-mac-snapshot.sh   # reviewed head
/bin/bash "$S" observe "$D/obs-$RUN.json"            # expect macSenders=1
/bin/bash "$S" snapshot "$D/bundle-$RUN" rehearsal   # refuses AGENT_IN_FLIGHT; retry after the run
Q137_LINUX_RECEIVER=$QRP_ROOT/deploy/research-queue/linux/q137-transport.py \
  /bin/bash "$S" push "$D/bundle-$RUN"
Q137_LINUX_RECEIVER=$QRP_ROOT/deploy/research-queue/linux/q137-transport.py \
  /bin/bash "$S" push "$D/obs-$RUN.json"
```

`push` creates `~/.local/state/q137-inbox/<name>` create-only (0700, files
0600) and runs `receive`, which verifies schema, sha256, age (≤ 5 min), owner,
mode, regular files and refuses symlinks, extra entries and a second receive.

On Linux, within five minutes of the snapshot:

```sh
IN=$HOME/.local/state/q137-inbox
SHADOW=$HOME/.local/state/kayla-alerts-q122-shadow
python3 -I "$T/q137-transport.py" verify-observation "$IN/obs-$RUN/OBSERVATION.json" --expect 1
python3 -I "$T/q137-transport.py" shadow-reconcile \
  "$IN/bundle-$RUN/PHASE1_SHADOW_SNAPSHOT.json" "$SHADOW"
# Replay proof: a second reconcile is refused and leaves the shadow unchanged.
BEFORE=$(sha256sum "$SHADOW/agent-state.json")
if python3 -I "$T/q137-transport.py" shadow-reconcile \
    "$IN/bundle-$RUN/PHASE1_SHADOW_SNAPSHOT.json" "$SHADOW"; then exit 1; fi
test "$BEFORE" = "$(sha256sum "$SHADOW/agent-state.json")"
```

`macSenders` must be exactly 1 (Mac still the only sender) and the Linux agent
timer disabled; any other count is ambiguous and goes to Rollback. Incident
keys are unique by construction (duplicate JSON keys are refused).

## Step 3 — READY and the two non-sender timers

```sh
python3 -I "$T/relay-alert-runtime-tools.py" runner-ready-create \
  "$HOME/.config/kayla-alerts/RUNNER_READY" "$RELEASE" "$CONFIG"
test "$(stat -c '%U:%a' "$HOME/.config/kayla-alerts/RUNNER_READY")" = kayla:600
systemctl --user enable --now kayla-five-machine-probe.timer
systemctl --user enable --now kayla-alert-checks.timer
test "$(systemctl --user is-enabled kayla-five-machine-probe.timer)" = enabled
test "$(systemctl --user is-active kayla-five-machine-probe.timer)" = active
test "$(systemctl --user is-enabled kayla-alert-checks.timer)" = enabled
test "$(systemctl --user is-active kayla-alert-checks.timer)" = active
test "$(systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
test "$(systemctl --user is-active kayla-alert-agent.timer || true)" = inactive
```

## Step 4 — two natural cycles

No manual `systemctl start` of a service. After each natural run of both
timers (checks 300 s, probe 600 s) record:

```sh
for u in kayla-alert-checks kayla-five-machine-probe; do
  systemctl --user show "$u.service" -p Result -p ExecMainStatus -p ExecMainExitTimestamp
done
test "$(systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
test "$(systemctl --user is-active kayla-alert-agent.service || true)" = inactive
test ! -e "$HOME/.local/state/kayla-alerts/messages.jsonl"
```

Pass = two distinct exit timestamps per unit with `Result=success`,
`ExecMainStatus=0`, the agent still disabled/inactive, and no Linux
`messages.jsonl` (no Feishu call). A missing/stale/unreadable source must stay
distinct in the checks output, never healthy. Re-run Mac `observe` and push it
afterwards; `verify-observation --expect 1` must pass (before/after count).

## Rollback (any failure, ambiguous sender count or new deterministic failure)

```sh
systemctl --user disable --now kayla-alert-checks.timer kayla-five-machine-probe.timer
for u in kayla-alert-checks kayla-five-machine-probe kayla-alert-agent; do
  test "$(systemctl --user is-enabled "$u.timer" || true)" = disabled
  test "$(systemctl --user is-active "$u.timer" || true)" = inactive
  test "$(systemctl --user is-active "$u.service" || true)" = inactive
done
SUFFIX=$(printf '%x' "$(date -u +%s)")
test ! -e "$HOME/.config/kayla-alerts/RUNNER_READY" ||
  python3 -I "$T/relay-alert-runtime-tools.py" marker-retire \
    "$HOME/.config/kayla-alerts/RUNNER_READY" "$SUFFIX"
```

`RUNNER_READY` is retired (hard-link archive, not deleted) only after every
Linux unit reads back inactive. The shadow state, inbox entries, receipts and
logs are preserved as evidence. The Mac sender is never touched in Phase 1.
