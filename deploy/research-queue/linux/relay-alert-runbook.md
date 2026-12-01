# #137 Amendment 6 serialized phase-3 runbook

This recipe is for Claude only after exact-head review returns P0/P1/P2=0/0/0.
Codex does not execute it. External transport, natural cycles and sender
readbacks remain pending; this never creates `RUNNER_READY` or changes Mac, HK,
Feishu incidents, Daybreak, or QRP authority. Phase 2 performs only the
authority-required secret-silent credential metadata check and a no-incident
real transport reachability probe.

Host sandbox limit (measured 2026-11-29 on the Linux V6 host, Ubuntu 24.04,
systemd 255, `kernel.apparmor_restrict_unprivileged_userns=1`): the user
manager cannot build the mount namespace for user units, so the units'
`ProtectSystem`, `ProtectHome`, `ReadWritePaths` and `PrivateTmp` lines are
not enforced on this host (a write outside the RW paths succeeded). Keep them
only as defense in depth. NO_EGRESS rests on seccomp
`RestrictAddressFamilies=AF_UNIX` (enforced; an `AF_INET` socket is refused)
plus `agent.py run --dry-run`; live-state isolation rests on `ALERTS_STATE`
and on `prepare-no-egress-state` writing only under its StateDirectory.

The external Phase-1 producer must use the successor's create-only
`runner-ready-create READY RELEASE CONFIG` command. The exact schema is
`KAYLA_ALERT_RUNNER_READY_V1` with absolute regular-directory `release` and
`config` fields. This Phase-3 recipe only consumes it and never replaces it.
The separately Owner-placed `runner.env` has exactly the names
`MAIN_MAC_SSH_TARGET`, `MAIN_MAC_SSH_KEY`, and `QRP_DATA_DIR`; values remain
external and are never printed or hashed here.

## Bound inputs and staging

Set every value from the reviewed manifest/transport. `CONFIG_DRY_ID` and
`CONFIG_LIVE_ID` are distinct immutable directories from one deterministic
successor build. Each externally certified Mac observation is a 0600 regular
file with exactly `schema=Q137_MAC_SENDER_OBSERVATION_V1`, `observedAt`,
`macSenders=0`, and the SHA-256 of its command stdout; the producer refuses an
observation older than five minutes. Supplying these pending observations is
not part of this engineering change.

```sh
set -eu
test -n "$RELEASE_ID"; test -n "$CONFIG_DRY_ID"; test -n "$CONFIG_LIVE_ID"
test -n "$MANIFEST_SHA"; test -n "$DRY_CONFIG_SHA"; test -n "$LIVE_CONFIG_SHA"
test -n "$QRP_ROOT"; test -n "$QRP_HEAD"; test -n "$FINAL_STATE_SNAPSHOT"
test -n "$REVIEWED_SUCCESSOR"; test -d "$REVIEWED_SUCCESSOR"; test ! -L "$REVIEWED_SUCCESSOR"
RELEASE=/opt/kayla-ops/releases/$RELEASE_ID
CONFIG_DRY=/opt/kayla-ops/config/releases/$CONFIG_DRY_ID
CONFIG_LIVE=/opt/kayla-ops/config/releases/$CONFIG_LIVE_ID
READY=/home/kayla/.config/kayla-alerts/RUNNER_READY
Q137_READY=/home/kayla/.config/kayla-alerts/Q137_RELEASE_READY
AUTH=/home/kayla/.config/kayla-alerts/SENDER_AUTHORITY
ENV=/home/kayla/.config/kayla-alerts/q137-alert-release.env
FEISHU_ENV=/home/kayla/.config/ops-alerts/feishu.env
POINTER_STATE=/home/kayla/.config/kayla-alerts/Q137_POINTER_STATE
FINAL_STATE=/home/kayla/.local/state/kayla-alerts
READBACK=/home/kayla/.config/kayla-alerts/REVIEWED_SENDER_READBACK.json
USER_UNIT_DIR=/home/kayla/.config/systemd/user
test -f "$READY"; test ! -L "$READY"
test -d "$FINAL_STATE"; test ! -L "$FINAL_STATE"
test ! -e "$RELEASE"; test ! -e "$CONFIG_DRY"; test ! -e "$CONFIG_LIVE"
```

Install the complete successor, two configs, two workload services and timers,
and scoped alert units. Do not replace the canonical agent or current pointers.
Each timer gets an independent exact readback.

```sh
sudo mkdir -- "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE"
sudo chown root:root "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE"
sudo chmod 0755 "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE"
sudo cp -a --no-preserve=ownership "$REVIEWED_SUCCESSOR"/. "$RELEASE"/
sudo install -o root -g root -m 0644 "$RELEASE/config/rules.json" "$CONFIG_DRY/rules.json"
sudo install -o root -g root -m 0644 "$RELEASE/config-live/rules.json" "$CONFIG_LIVE/rules.json"
for unit in relay-alert@.service kayla-q137-alert-checks.service kayla-q137-alert-agent-no-egress.service; do
  install -o kayla -g kayla -m 0644 "$RELEASE/systemd/$unit" "$USER_UNIT_DIR/"
done
for unit in relay-linux.service trl-registrar-linux.service relay-linux.timer trl-registrar-linux.timer; do
  install -o kayla -g kayla -m 0644 "$RELEASE/q137-units/$unit" "$USER_UNIT_DIR/"
done
systemctl --user daemon-reload
systemctl --user disable --now relay-linux.timer
test "$(systemctl --user is-enabled "relay-linux.timer")" = disabled
test "$(systemctl --user is-active "relay-linux.timer" || true)" = inactive
systemctl --user disable --now trl-registrar-linux.timer
test "$(systemctl --user is-enabled "trl-registrar-linux.timer")" = disabled
test "$(systemctl --user is-active "trl-registrar-linux.timer" || true)" = inactive
```

Record exact old pointer targets in a create-only 0600 artifact. Build the
manifest-bound 0600 environment and audit both configs.

```sh
python3 -I "$RELEASE/tools/q137_runtime_tools.py" pointer-state-create \
  "$POINTER_STATE" /opt/kayla-ops/current /opt/kayla-ops/config/current
ACTUAL_MANIFEST_SHA=$(sha256sum "$RELEASE/MANIFEST.json" | awk '{print $1}')
ACTUAL_DRY_CONFIG_SHA=$(sha256sum "$CONFIG_DRY/rules.json" | awk '{print $1}')
ACTUAL_LIVE_CONFIG_SHA=$(sha256sum "$CONFIG_LIVE/rules.json" | awk '{print $1}')
CONFIG_SHA=$DRY_CONFIG_SHA
test "$MANIFEST_SHA" = "$ACTUAL_MANIFEST_SHA"
test "$CONFIG_SHA" = "$ACTUAL_DRY_CONFIG_SHA"
test "$LIVE_CONFIG_SHA" = "$ACTUAL_LIVE_CONFIG_SHA"
test "$QRP_HEAD" = "$(/usr/bin/git -C "$QRP_ROOT" rev-parse HEAD)"
python3 -I "$RELEASE/tools/q137_runtime_audit.py" create-env \
  "$ENV" "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE" "$MANIFEST_SHA" \
  "$DRY_CONFIG_SHA" "$LIVE_CONFIG_SHA" "$QRP_ROOT" "$QRP_HEAD"
test "$(stat -c '%U:%G:%a' "$ENV")" = kayla:kayla:600
python3 -I "$RELEASE/tools/q137_runtime_audit.py" audit-runtime \
  "$ENV" "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE" "$MANIFEST_SHA" \
  "$DRY_CONFIG_SHA" "$LIVE_CONFIG_SHA" "$QRP_ROOT" "$QRP_HEAD"
systemd-analyze --user verify "$USER_UNIT_DIR"/relay-alert@.service \
  "$USER_UNIT_DIR"/kayla-q137-alert-checks.service \
  "$USER_UNIT_DIR"/kayla-q137-alert-agent-no-egress.service \
  "$USER_UNIT_DIR"/relay-linux.service "$USER_UNIT_DIR"/relay-linux.timer \
  "$USER_UNIT_DIR"/trl-registrar-linux.service "$USER_UNIT_DIR"/trl-registrar-linux.timer
```

## Linux sender retreat and Mac restore

Define this function in the operator shell before the handoff block. It is the
only path used when the Linux sender is enabled but not proven able to deliver
(a post-enable gate failure or a failed first natural delivery). It disables
the Linux sender first and reads it back; only a proven disabled/inactive Linux
sender prints `Q137_RESTORE_MAC_SENDER_REQUIRED`, which means: immediately run
"Restore Mac sender" below on the Mac. `Q137_LINUX_SENDER_DISABLE_UNPROVEN`
means do not restore Mac (never two senders); escalate.

```sh
restore_mac_recovery() {
  set +e
  RESTORE_SUFFIX=$(printf '%x%x' "$(date -u +%s)" "$$")
  systemctl --user disable --now kayla-alert-agent.timer
  systemctl --user stop kayla-alert-agent.service
  RETREAT_OK=yes
  test "$(systemctl --user is-enabled kayla-alert-agent.timer)" = disabled || RETREAT_OK=no
  test "$(systemctl --user is-active kayla-alert-agent.timer)" = inactive || RETREAT_OK=no
  test "$(systemctl --user is-active kayla-alert-agent.service)" = inactive || RETREAT_OK=no
  python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$AUTH" "$RESTORE_SUFFIX"
  python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$Q137_READY" "$RESTORE_SUFFIX"
  SWITCH_MARKER=/home/kayla/.config/kayla-alerts/Q137_SWITCH_AT
  python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$SWITCH_MARKER" "$RESTORE_SUFFIX"
  RESTORE_RELEASE=$(python3 -I "$RELEASE/tools/q137_runtime_tools.py" pointer-target "$POINTER_STATE" release)
  RESTORE_CONFIG=$(python3 -I "$RELEASE/tools/q137_runtime_tools.py" pointer-target "$POINTER_STATE" config)
  sudo ln -s "$RESTORE_RELEASE" /opt/kayla-ops/.q137-restore-release
  sudo mv -Tf /opt/kayla-ops/.q137-restore-release /opt/kayla-ops/current
  sudo ln -s "$RESTORE_CONFIG" /opt/kayla-ops/config/.q137-restore-config
  sudo mv -Tf /opt/kayla-ops/config/.q137-restore-config /opt/kayla-ops/config/current
  systemctl --user daemon-reload
  systemctl --user start kayla-alert-checks.timer kayla-five-machine-probe.timer
  if test "$RETREAT_OK" = yes; then
    echo Q137_RESTORE_MAC_SENDER_REQUIRED >&2
  else
    echo Q137_LINUX_SENDER_DISABLE_UNPROVEN >&2
  fi
}
```

## Phase 2 credential and transport preflight before Mac bootout

Before accepting any Mac bootout instruction, validate only the credential
file's regular-file metadata, owner, mode and exact key names, then perform the
real HTTPS no-incident reachability probe. Neither command prints or hashes a
credential value. A failure leaves the Mac sender untouched.

Limit: `transport-health` proves only verified-TLS reachability of the Feishu
webhook host. Feishu answers a body-less `HEAD` with 4xx whether or not the bot
token or sign secret is valid, and no documented non-posting request
distinguishes them, so this probe cannot distinguish a wrong or stale token or
secret from a valid one. Credential validity is proven only by the post-switch
first natural delivery readback below; no synthetic message is ever sent.

```sh
python3 -I "$RELEASE/tools/q137_runtime_tools.py" credential-gate "$FEISHU_ENV"
python3 -I "$RELEASE/tools/q137_runtime_tools.py" transport-health "$FEISHU_ENV"
```

## Serialized Phase 2 handoff and dry-run publication

This block is the Phase-2 handoff, not a later Phase-3 overwrite. Begin only
immediately after external Mac bootout evidence says zero Mac senders and no
invocation in flight. The Mac snapshot is published before the Linux sender is
ever enabled. If Phase 2 already enabled Linux, stop: never replay the older Mac
snapshot over Linux incident history. The recovery trap starts the prior Linux
sender/config on every abort after Mac=0, so there is no unbounded zero-sender
failure window. Only NO_EGRESS uses a private state copy.

```sh
test "$(systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
OLD_RELEASE=$(python3 -I "$RELEASE/tools/q137_runtime_tools.py" pointer-target "$POINTER_STATE" release)
OLD_CONFIG=$(python3 -I "$RELEASE/tools/q137_runtime_tools.py" pointer-target "$POINTER_STATE" config)
SWITCH_MARKER=/home/kayla/.config/kayla-alerts/Q137_SWITCH_AT
handoff_recovery() {
  set +e
  if test -e "$SWITCH_MARKER"; then
    python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$SWITCH_MARKER" \
      "$(printf '%x%x' "$(date -u +%s)" "$$")"
  fi
  sudo ln -s "$OLD_RELEASE" /opt/kayla-ops/.q137-handoff-release-rollback
  sudo mv -Tf /opt/kayla-ops/.q137-handoff-release-rollback /opt/kayla-ops/current
  sudo ln -s "$OLD_CONFIG" /opt/kayla-ops/config/.q137-handoff-config-rollback
  sudo mv -Tf /opt/kayla-ops/config/.q137-handoff-config-rollback /opt/kayla-ops/config/current
  systemctl --user daemon-reload
  systemctl --user start kayla-alert-checks.timer kayla-five-machine-probe.timer
  systemctl --user start kayla-alert-agent.timer
  test "$(systemctl --user is-active kayla-alert-agent.timer)" = active
}
trap handoff_recovery EXIT
trap 'trap - EXIT HUP INT TERM; handoff_recovery; exit 143' HUP INT TERM
systemctl --user stop kayla-alert-agent.timer
test "$(systemctl --user is-active "kayla-alert-agent.timer" || true)" = inactive
test "$(systemctl --user is-active "kayla-alert-agent.service" || true)" = inactive
systemctl --user stop kayla-alert-checks.timer kayla-five-machine-probe.timer
test "$(systemctl --user is-active "kayla-alert-checks.service" || true)" = inactive
test "$(systemctl --user is-active "kayla-five-machine-probe.service" || true)" = inactive
python3 -I "$RELEASE/tools/q137_runtime_tools.py" final-reconcile \
  "$FINAL_STATE_SNAPSHOT" "$FINAL_STATE"
test -f "$FINAL_STATE/agent-state.json"; test ! -L "$FINAL_STATE/agent-state.json"
sudo ln -s "$RELEASE" /opt/kayla-ops/.q137-current-new
sudo mv -Tf /opt/kayla-ops/.q137-current-new /opt/kayla-ops/current
sudo ln -s "$CONFIG_DRY" /opt/kayla-ops/config/.q137-current-new
sudo mv -Tf /opt/kayla-ops/config/.q137-current-new /opt/kayla-ops/config/current
systemctl --user daemon-reload
python3 -I "$RELEASE/tools/q137_runtime_tools.py" release-marker-create \
  "$Q137_READY" "$RELEASE/MANIFEST.json" "$CONFIG_DRY/rules.json" \
  "$CONFIG_LIVE/rules.json" "$ENV"
systemctl --user start kayla-alert-checks.timer kayla-five-machine-probe.timer
SWITCH_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
( umask 077; set -C; printf '%s\n' "$SWITCH_AT" >"$SWITCH_MARKER" )
systemctl --user enable --now kayla-alert-agent.timer
test "$(systemctl --user is-enabled "kayla-alert-agent.timer")" = enabled
test "$(systemctl --user is-active "kayla-alert-agent.timer")" = active
test -n "$MAC_SENDER_OBSERVATION"; test -f "$MAC_SENDER_OBSERVATION"
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-readback-create \
  "$READBACK" "$MAC_SENDER_OBSERVATION" --agent-timer kayla-alert-agent.timer
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-authority-create \
  "$AUTH" "$FINAL_STATE/agent-state.json" "$READBACK" --mode NO_EGRESS
if ! python3 -I "$RELEASE/tools/q137_runtime_tools.py" credential-gate "$FEISHU_ENV" ||
   ! python3 -I "$RELEASE/tools/q137_runtime_tools.py" transport-health "$FEISHU_ENV"; then
  trap - EXIT HUP INT TERM
  restore_mac_recovery
  exit 1
fi
trap - EXIT HUP INT TERM
```

A post-enable gate failure does not keep the unproven Linux sender: it runs
`restore_mac_recovery` (Linux disabled and read back, then Mac restored).

## Post-switch first natural delivery readback

No synthetic alert is ever sent. After the switch, wait for the first natural
real delivery attempt (`mode=live` row in `messages.jsonl`, e.g. a real
incident or the daily digest) and read back only its `ok` result; message text
and error text are never printed. Re-run this block after each agent cycle
while it exits 3; LIVE promotion itself refuses until it exits 0. On a failed
first delivery the Linux sender is mute: restore the Mac sender at once.

Run it as one script together with the retreat block above (it may be re-run
in a fresh shell). It reads `SWITCH_AT` from the create-only marker written by
the handoff and refuses (exit 2, no Mac restore) when the retreat function is
undefined, the marker is missing, stale (no live `SENDER_AUTHORITY`; every
handoff abort, Mac restore and Rollback retires the marker) or malformed, or
the readback itself errors.
Exit codes: 0 delivered, 3 pending, 1 failed delivery (Mac restore started),
2 refused.

```sh
SWITCH_MARKER=/home/kayla/.config/kayla-alerts/Q137_SWITCH_AT
command -v restore_mac_recovery >/dev/null 2>&1 || { echo Q137_RETREAT_FUNCTION_UNDEFINED >&2; exit 2; }
{ test -f "$SWITCH_MARKER" && test ! -L "$SWITCH_MARKER"; } || { echo Q137_SWITCH_AT_MISSING >&2; exit 2; }
test -f "$AUTH" || { echo Q137_SWITCH_AT_STALE >&2; exit 2; }
SWITCH_AT=$(cat "$SWITCH_MARKER")
case "$SWITCH_AT" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) ;;
  *) echo Q137_SWITCH_AT_INVALID >&2; exit 2 ;;
esac
set +e
DELIVERY_OUT=$(python3 -I "$RELEASE/tools/q137_runtime_tools.py" delivery-readback "$FINAL_STATE" "$SWITCH_AT" 2>&1)
DELIVERY_RC=$?
set -e
printf '%s\n' "$DELIVERY_OUT"
case "$DELIVERY_RC:$DELIVERY_OUT" in
  0:FIRST_LIVE_DELIVERY_OK) ;;
  3:NO_LIVE_DELIVERY_YET) echo Q137_FIRST_DELIVERY_PENDING >&2; exit 3 ;;
  1:"ValueError:FIRST_LIVE_DELIVERY_FAILED") restore_mac_recovery; exit 1 ;;
  *) echo Q137_DELIVERY_READBACK_ERROR >&2; exit 2 ;;
esac
```

The no-egress agent writes only `kayla-alerts-q137-no-egress`; its dry-run cannot
advance the reconciled live sender state.

## Scoped no-egress chain

```sh
sh "$RELEASE/tests/relay-alert-isolated-systemd-test.sh" "$RELEASE"
systemctl --user start --wait 'relay-alert@phase3-no-egress.service'
test "$(systemctl --user show 'relay-alert@phase3-no-egress.service' -p Result --value)" = success
test "$(systemctl --user show 'relay-alert@phase3-no-egress.service' -p ExecMainStatus --value)" = 0
```

## Deterministic LIVE promotion and workload enable

Produce a new certified zero-Mac/one-Linux readback, then quiesce the canonical
agent. Promote authority first while the only published config remains dry,
publish LIVE config second, validate, and restart the sender last. An EXIT trap
restores NO_EGRESS authority and dry config before restarting the sender if any
intermediate step fails.

The block first requires the first natural delivery readback to be OK
(fail closed, before any quiesce or authority change).

The live agent rewrites `agent-state.json` every cycle, so the handoff
authority's whole-file `finalStateSha256` no longer matches at promotion
time. Promotion therefore also takes the handoff `FINAL_STATE_SNAPSHOT` (keep
the file from the handoff): it must reproduce the recorded sha byte for byte,
and the state directory must still carry that snapshot's create-only
`.q137-final-reconcile` marker; otherwise `FINAL_STATE_CHANGED`.

```sh
SWITCH_MARKER=/home/kayla/.config/kayla-alerts/Q137_SWITCH_AT
{ test -f "$SWITCH_MARKER" && test -f "$AUTH"; } || { echo Q137_SWITCH_AT_STALE >&2; exit 1; }
SWITCH_AT=$(cat "$SWITCH_MARKER")
if ! python3 -I "$RELEASE/tools/q137_runtime_tools.py" delivery-readback "$FINAL_STATE" "$SWITCH_AT"; then
  echo Q137_PROMOTION_REQUIRES_FIRST_DELIVERY_OK >&2
  exit 1
fi
LIVE_READBACK=/home/kayla/.config/kayla-alerts/REVIEWED_SENDER_READBACK_LIVE.json
test -n "$LIVE_MAC_SENDER_OBSERVATION"; test -f "$LIVE_MAC_SENDER_OBSERVATION"
test -n "$FINAL_STATE_SNAPSHOT"; test -f "$FINAL_STATE_SNAPSHOT"
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-readback-create \
  "$LIVE_READBACK" "$LIVE_MAC_SENDER_OBSERVATION" --agent-timer kayla-alert-agent.timer
PROMOTION_SUFFIX=$(printf '%x' "$(date -u +%s)")
promotion_rollback() {
  set +e
  systemctl --user disable --now relay-linux.timer trl-registrar-linux.timer
  sudo ln -s "$CONFIG_DRY" /opt/kayla-ops/config/.q137-dry-rollback
  sudo mv -Tf /opt/kayla-ops/config/.q137-dry-rollback /opt/kayla-ops/config/current
  python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-authority-rollback \
    "$AUTH" --suffix "$PROMOTION_SUFFIX"
  systemctl --user start kayla-alert-agent.timer
}
trap promotion_rollback EXIT
trap 'trap - EXIT HUP INT TERM; promotion_rollback; exit 143' HUP INT TERM
systemctl --user stop kayla-alert-agent.timer
test "$(systemctl --user is-active "kayla-alert-agent.timer" || true)" = inactive
test "$(systemctl --user is-active "kayla-alert-agent.service" || true)" = inactive
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-authority-promote \
  "$AUTH" "$FINAL_STATE/agent-state.json" "$LIVE_READBACK" "$Q137_READY" \
  "$CONFIG_LIVE/rules.json" --suffix "$PROMOTION_SUFFIX" \
  --handoff-snapshot "$FINAL_STATE_SNAPSHOT"
sudo ln -s "$CONFIG_LIVE" /opt/kayla-ops/config/.q137-live-new
sudo mv -Tf /opt/kayla-ops/config/.q137-live-new /opt/kayla-ops/config/current
set -a; . "$ENV"; set +a
python3 -I "$RELEASE/tools/q137_guard.py" --workload
systemctl --user start kayla-alert-agent.timer
test "$(systemctl --user is-active "kayla-alert-agent.timer")" = active
python3 -I "$RELEASE/tools/q137_guard.py"
systemctl --user enable --now relay-linux.timer
test "$(systemctl --user is-enabled "relay-linux.timer")" = enabled
test "$(systemctl --user is-active "relay-linux.timer")" = active
systemctl --user enable --now trl-registrar-linux.timer
test "$(systemctl --user is-enabled "trl-registrar-linux.timer")" = enabled
test "$(systemctl --user is-active "trl-registrar-linux.timer")" = active
trap - EXIT HUP INT TERM
```

Observe first natural cycles only; do not synthesize production alerts.

## Sender authority enforcement (12-08 release block)

The canonical `kayla-alert-agent.service` of the base release has no q137
guard: MODE `live` sends whatever `config/current` holds. From the 12-08 Linux
release the successor ships `tools/q137_sender_gate.py` and the drop-in
`systemd/kayla-alert-agent.service.d/q137-authority.conf`, which replaces the
unit's `ExecStart` with the gate. The gate runs the canonical agent unchanged
only while `q137_guard.validated_context()` passes (valid authority AND
`config/current` is the config of its mode, see `relay-README.ERRATUM_1.md`);
otherwise it sends exactly one fixed P1 `Q137_AUTHORITY_MISMATCH` notice per
episode and exits 78 (unit failed, never a silent stop).

Installing the drop-in earlier would bind the NO_EGRESS sender to the
NO_EGRESS dry-config identity only; this block therefore installs it in the
same Owner block as the release flip and the LIVE promotion, in this order:
precondition, quiesce, release flip + re-pin, promote, drop-in, start. It
replaces "Deterministic LIVE promotion" for the 12-08 release (same steps plus
the release flip and the drop-in). Bindings: `RELEASE` is the new successor
release (staged as in "Bound inputs and staging" with its own `RELEASE_ID` and
`MANIFEST_SHA`); `CONFIG_DRY` / `CONFIG_LIVE` / their shas are the installed
config dirs; `FINAL_STATE_SNAPSHOT` is the handoff snapshot;
`LIVE_MAC_SENDER_OBSERVATION` is a fresh 5-minute observation. The
precondition STOPs on any `sha256sum -c` failure.

```sh
cd "$QRP_ROOT/deploy/research-queue/linux"
sha256sum -c relay-SHA256SUMS
cd /
AGENT_TIMER=kayla-alert-agent.timer
USER_UNITS=/home/kayla/.config/systemd/user
DROPIN_DIR=$USER_UNITS/kayla-alert-agent.service.d
DROPIN_SRC=$RELEASE/systemd/kayla-alert-agent.service.d/q137-authority.conf
SWITCH_MARKER=/home/kayla/.config/kayla-alerts/Q137_SWITCH_AT
test ! -e "$DROPIN_DIR/q137-authority.conf"
test -f "$DROPIN_SRC"; test -f "$RELEASE/tools/q137_sender_gate.py"
test -n "$FINAL_STATE_SNAPSHOT"; test -f "$FINAL_STATE_SNAPSHOT"
test -n "$LIVE_MAC_SENDER_OBSERVATION"; test -f "$LIVE_MAC_SENDER_OBSERVATION"
test "$(sha256sum "$RELEASE/MANIFEST.json" | awk '{print $1}')" = "$MANIFEST_SHA"
grep -q '"mode":"NO_EGRESS"' "$AUTH"
{ test -f "$SWITCH_MARKER" && test -f "$AUTH"; } || { echo Q137_SWITCH_AT_STALE >&2; exit 1; }
python3 -I "$RELEASE/tools/q137_runtime_tools.py" delivery-readback "$FINAL_STATE" "$(cat "$SWITCH_MARKER")"
LIVE_READBACK=/home/kayla/.config/kayla-alerts/REVIEWED_SENDER_READBACK_LIVE.json
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-readback-create \
  "$LIVE_READBACK" "$LIVE_MAC_SENDER_OBSERVATION" --agent-timer "$AGENT_TIMER"
OLD_RELEASE=$(readlink /opt/kayla-ops/current)
SUFFIX=$(printf '%x' "$(date -u +%s)")
enforce_rollback() {
  set +e
  systemctl --user stop "$AGENT_TIMER"
  if test -e "$DROPIN_DIR/q137-authority.conf"; then
    mv "$DROPIN_DIR/q137-authority.conf" "$USER_UNITS/q137-authority.conf.aside-$SUFFIX"
  fi
  systemctl --user disable --now relay-linux.timer trl-registrar-linux.timer
  sudo ln -s "$CONFIG_DRY" /opt/kayla-ops/config/.q137-dry-rollback
  sudo mv -Tf /opt/kayla-ops/config/.q137-dry-rollback /opt/kayla-ops/config/current
  python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-authority-rollback "$AUTH" --suffix "$SUFFIX"
  sudo ln -s "$OLD_RELEASE" /opt/kayla-ops/.q137-enforce-rollback
  sudo mv -Tf /opt/kayla-ops/.q137-enforce-rollback /opt/kayla-ops/current
  if test -e "$ENV.pre-enforce-$SUFFIX"; then
    if test -e "$ENV"; then mv "$ENV" "$ENV.failed-enforce-$SUFFIX"; fi
    mv "$ENV.pre-enforce-$SUFFIX" "$ENV"
  fi
  if test -e "$Q137_READY.retired-$SUFFIX"; then
    if test -e "$Q137_READY"; then mv "$Q137_READY" "$Q137_READY.failed-enforce-$SUFFIX"; fi
    mv "$Q137_READY.retired-$SUFFIX" "$Q137_READY"
  fi
  systemctl --user daemon-reload
  systemctl --user start "$AGENT_TIMER"
  echo Q137_AUTHORITY_ENFORCE_ROLLED_BACK >&2
}
systemctl --user stop kayla-alert-agent.timer
test "$(systemctl --user is-active "$AGENT_TIMER" || true)" = inactive
test "$(systemctl --user is-active kayla-alert-agent.service || true)" = inactive
trap enforce_rollback EXIT
trap 'trap - EXIT HUP INT TERM; enforce_rollback; exit 143' HUP INT TERM
sudo ln -s "$RELEASE" /opt/kayla-ops/.q137-current-new
sudo mv -Tf /opt/kayla-ops/.q137-current-new /opt/kayla-ops/current
mv -n "$ENV" "$ENV.pre-enforce-$SUFFIX"
test ! -e "$ENV"
python3 -I "$RELEASE/tools/q137_runtime_audit.py" create-env \
  "$ENV" "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE" "$MANIFEST_SHA" \
  "$DRY_CONFIG_SHA" "$LIVE_CONFIG_SHA" "$QRP_ROOT" "$QRP_HEAD"
python3 -I "$RELEASE/tools/q137_runtime_audit.py" audit-runtime \
  "$ENV" "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE" "$MANIFEST_SHA" \
  "$DRY_CONFIG_SHA" "$LIVE_CONFIG_SHA" "$QRP_ROOT" "$QRP_HEAD"
python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$Q137_READY" "$SUFFIX"
python3 -I "$RELEASE/tools/q137_runtime_tools.py" release-marker-create \
  "$Q137_READY" "$RELEASE/MANIFEST.json" "$CONFIG_DRY/rules.json" "$CONFIG_LIVE/rules.json" "$ENV"
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-authority-promote \
  "$AUTH" "$FINAL_STATE/agent-state.json" "$LIVE_READBACK" "$Q137_READY" \
  "$CONFIG_LIVE/rules.json" --suffix "$SUFFIX" \
  --handoff-snapshot "$FINAL_STATE_SNAPSHOT"
sudo ln -s "$CONFIG_LIVE" /opt/kayla-ops/config/.q137-live-new
sudo mv -Tf /opt/kayla-ops/config/.q137-live-new /opt/kayla-ops/config/current
set -a; . "$ENV"; set +a
python3 -I "$RELEASE/tools/q137_guard.py" --workload
mkdir -p "$DROPIN_DIR"
install -m 0644 "$RELEASE/systemd/kayla-alert-agent.service.d/q137-authority.conf" "$DROPIN_DIR/q137-authority.conf"
systemctl --user daemon-reload
systemctl --user show kayla-alert-agent.service -p DropInPaths --value | grep -q "$DROPIN_DIR/q137-authority.conf"
systemctl --user show kayla-alert-agent.service -p ExecStart --value | grep -q q137_sender_gate.py
systemctl --user start kayla-alert-agent.timer
test "$(systemctl --user is-active "$AGENT_TIMER")" = active
python3 -I "$RELEASE/tools/q137_guard.py"
systemctl --user enable --now relay-linux.timer
test "$(systemctl --user is-enabled "relay-linux.timer")" = enabled
test "$(systemctl --user is-active "relay-linux.timer")" = active
systemctl --user enable --now trl-registrar-linux.timer
test "$(systemctl --user is-enabled "trl-registrar-linux.timer")" = enabled
test "$(systemctl --user is-active "trl-registrar-linux.timer")" = active
trap - EXIT HUP INT TERM
echo Q137_AUTHORITY_ENFORCED_OK
```

After `Q137_AUTHORITY_ENFORCED_OK`, read back the first gated cycle:
`systemctl --user show kayla-alert-agent.service -p Result --value` is
`success` and `messages.jsonl` has no `q137/authority-mismatch` row. To take the
gate out later (no delete): move
`kayla-alert-agent.service.d/q137-authority.conf` out of the `.d` directory to
`~/.config/systemd/user/q137-authority.conf.aside-<UTC>` and
`systemctl --user daemon-reload`. Any later rollback that restores the pre-q137
release or config (the "Rollback" block below) must move the drop-in aside
first, or the gate will refuse that state and send its one notice.

## Rollback

Disable and read back each writer independently. Retire LIVE before stopping
Linux and before any Mac restoration. Restore recorded pointer targets and the
prior canonical agent unit exactly; never guess them.

```sh
systemctl --user disable --now relay-linux.timer
test "$(systemctl --user is-enabled "relay-linux.timer")" = disabled
test "$(systemctl --user is-active "relay-linux.timer" || true)" = inactive
systemctl --user disable --now trl-registrar-linux.timer
test "$(systemctl --user is-enabled "trl-registrar-linux.timer")" = disabled
test "$(systemctl --user is-active "trl-registrar-linux.timer" || true)" = inactive
ROLLBACK_SUFFIX=$(printf '%x' "$(date -u +%s)")
python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$AUTH" "$ROLLBACK_SUFFIX"
systemctl --user disable --now kayla-alert-agent.timer
test "$(systemctl --user is-enabled "kayla-alert-agent.timer")" = disabled
test "$(systemctl --user is-active "kayla-alert-agent.timer" || true)" = inactive
test "$(systemctl --user is-active "kayla-alert-agent.service" || true)" = inactive
OLD_RELEASE=$(python3 -I "$RELEASE/tools/q137_runtime_tools.py" pointer-target "$POINTER_STATE" release)
OLD_CONFIG=$(python3 -I "$RELEASE/tools/q137_runtime_tools.py" pointer-target "$POINTER_STATE" config)
sudo ln -s "$OLD_RELEASE" /opt/kayla-ops/.q137-rollback-current
sudo mv -Tf /opt/kayla-ops/.q137-rollback-current /opt/kayla-ops/current
sudo ln -s "$OLD_CONFIG" /opt/kayla-ops/config/.q137-rollback-current
sudo mv -Tf /opt/kayla-ops/config/.q137-rollback-current /opt/kayla-ops/config/current
systemctl --user daemon-reload
python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$Q137_READY" "$ROLLBACK_SUFFIX"
SWITCH_MARKER=/home/kayla/.config/kayla-alerts/Q137_SWITCH_AT
if test -e "$SWITCH_MARKER"; then
  python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$SWITCH_MARKER" "$ROLLBACK_SUFFIX"
fi
```

Only after these Linux-inactive readbacks may the separately approved
single-sender rollback restore Mac (next section). Preserve all evidence.
`RUNNER_READY` remains untouched.

## Restore Mac sender

Run on the main Mac as the logged-in user, only after the Linux side printed
`Q137_RESTORE_MAC_SENDER_REQUIRED` (or the Rollback readbacks above passed).
The Mac checks and probe were never booted out; only the sender returns.
`RESTORE_RECORD` names a new evidence file. The block re-reads Linux zero
senders and Mac zero senders before the bootstrap, then proves exactly one
sender (Mac job present once, Linux timer still disabled/inactive) and records
the count create-only.

The whole block is one `/bin/bash -euo pipefail` child process, so it can be
pasted into the Owner's interactive zsh: any failed check stops that child
without closing the Owner's shell. The Mac bootstrap runs only after both
pre-checks pass, and the record is written only after every post-check
passes. Success prints `Q137_RESTORE_MAC_EXACTLY_ONE_SENDER`; any other ending
means not restored or not proven, so escalate and do not retry blindly.
The child's stdin is this script, so every command that could read stdin is
detached: `ssh -n`, and `</dev/null` on each `launchctl`. `launchctl list` is
captured at top level (`pre=`/`post=`), where errexit applies, so a failing
`launchctl list` aborts instead of counting 0.

```sh
/bin/bash -euo pipefail -s -- "$RESTORE_RECORD" <<'Q137_RESTORE_MAC'
record=${1:?RESTORE_RECORD_REQUIRED}
test ! -e "$record"
linux() { ssh -n -o BatchMode=yes -o IdentitiesOnly=yes -i "$HOME/.ssh/id_ed25519_linux_research" kayla@192.168.10.135 "$@"; }
test "$(linux systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
test "$(linux systemctl --user is-active kayla-alert-agent.timer || true)" = inactive
pre=$(launchctl list </dev/null)
test "$(printf '%s\n' "$pre" | grep -c 'com.kaylame.coordinator.alert-agent$' || true)" = 0
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.kaylame.coordinator.alert-agent.plist" </dev/null
job=$(launchctl print "gui/$(id -u)/com.kaylame.coordinator.alert-agent" </dev/null)
grep -Eq 'state = (running|waiting|not running)' <<<"$job"
post=$(launchctl list </dev/null)
test "$(printf '%s\n' "$post" | grep -c 'com.kaylame.coordinator.alert-agent$' || true)" = 1
test "$(linux systemctl --user is-enabled kayla-alert-agent.timer || true)" = disabled
test "$(linux systemctl --user is-active kayla-alert-agent.timer || true)" = inactive
( umask 077; set -C; printf 'schema=Q137_SENDER_COUNT_V1\nobservedAt=%s\nmacSenders=1\nlinuxSenders=0\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$record" )
echo Q137_RESTORE_MAC_EXACTLY_ONE_SENDER
Q137_RESTORE_MAC
```
