# #137 Amendment 6 serialized phase-3 runbook

This recipe is for Claude only after exact-head review returns P0/P1/P2=0/0/0.
Codex does not execute it. External transport, natural cycles and sender
readbacks remain pending; this never creates `RUNNER_READY` or changes Mac, HK,
Feishu, Daybreak, or QRP authority.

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
test -n "$MAC_SENDER_OBSERVATION"; test -f "$MAC_SENDER_OBSERVATION"
RELEASE=/opt/kayla-ops/releases/$RELEASE_ID
CONFIG_DRY=/opt/kayla-ops/config/releases/$CONFIG_DRY_ID
CONFIG_LIVE=/opt/kayla-ops/config/releases/$CONFIG_LIVE_ID
READY=/home/kayla/.config/kayla-alerts/RUNNER_READY
Q137_READY=/home/kayla/.config/kayla-alerts/Q137_RELEASE_READY
AUTH=/home/kayla/.config/kayla-alerts/SENDER_AUTHORITY
ENV=/home/kayla/.config/kayla-alerts/q137-alert-release.env
POINTER_STATE=/home/kayla/.config/kayla-alerts/Q137_POINTER_STATE
FINAL_STATE=/home/kayla/.local/state/kayla-alerts
READBACK=/home/kayla/.config/kayla-alerts/REVIEWED_SENDER_READBACK.json
test -f "$READY" && test ! -L "$READY"
test -d "$FINAL_STATE" && test ! -L "$FINAL_STATE"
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
  sudo install -o root -g root -m 0644 "$RELEASE/systemd/$unit" /etc/systemd/user/
done
for unit in relay-linux.service trl-registrar-linux.service relay-linux.timer trl-registrar-linux.timer; do
  sudo install -o root -g root -m 0644 "$RELEASE/q137-units/$unit" /etc/systemd/user/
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
systemd-analyze --user verify /etc/systemd/user/relay-alert@.service \
  /etc/systemd/user/kayla-q137-alert-checks.service \
  /etc/systemd/user/kayla-q137-alert-agent-no-egress.service \
  /etc/systemd/user/relay-linux.service /etc/systemd/user/relay-linux.timer \
  /etc/systemd/user/trl-registrar-linux.service /etc/systemd/user/trl-registrar-linux.timer
```

## Quiesced final reconcile and dry-run publication

Begin only after external Mac bootout evidence says zero Mac senders and no
invocation in flight. Quiesce every canonical state producer and the sender
before the atomic final-state exchange. The reviewed successor keeps checks,
five-machine probe and sender on this same live namespace; only NO_EGRESS uses
a private copy.

```sh
systemctl --user stop kayla-alert-agent.timer
test "$(systemctl --user is-active "kayla-alert-agent.timer" || true)" = inactive
test "$(systemctl --user is-active "kayla-alert-agent.service" || true)" = inactive
systemctl --user stop kayla-alert-checks.timer kayla-five-machine-probe.timer
test "$(systemctl --user is-active "kayla-alert-checks.service" || true)" = inactive
test "$(systemctl --user is-active "kayla-five-machine-probe.service" || true)" = inactive
python3 -I "$RELEASE/tools/q137_runtime_tools.py" final-reconcile \
  "$FINAL_STATE_SNAPSHOT" "$FINAL_STATE"
test -f "$FINAL_STATE/agent-state.json" && test ! -L "$FINAL_STATE/agent-state.json"
sudo ln -s "$RELEASE" /opt/kayla-ops/.q137-current-new
sudo mv -Tf /opt/kayla-ops/.q137-current-new /opt/kayla-ops/current
sudo ln -s "$CONFIG_DRY" /opt/kayla-ops/config/.q137-current-new
sudo mv -Tf /opt/kayla-ops/config/.q137-current-new /opt/kayla-ops/config/current
systemctl --user daemon-reload
python3 -I "$RELEASE/tools/q137_runtime_tools.py" release-marker-create \
  "$Q137_READY" "$RELEASE/MANIFEST.json" "$CONFIG_DRY/rules.json" \
  "$CONFIG_LIVE/rules.json" "$ENV"
systemctl --user start kayla-alert-checks.timer kayla-five-machine-probe.timer
systemctl --user start kayla-alert-agent.timer
test "$(systemctl --user is-enabled "kayla-alert-agent.timer")" = enabled
test "$(systemctl --user is-active "kayla-alert-agent.timer")" = active
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-readback-create \
  "$READBACK" "$MAC_SENDER_OBSERVATION" --agent-timer kayla-alert-agent.timer
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-authority-create \
  "$AUTH" "$FINAL_STATE/agent-state.json" "$READBACK" --mode NO_EGRESS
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

```sh
LIVE_READBACK=/home/kayla/.config/kayla-alerts/REVIEWED_SENDER_READBACK_LIVE.json
test -n "$LIVE_MAC_SENDER_OBSERVATION"; test -f "$LIVE_MAC_SENDER_OBSERVATION"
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
systemctl --user stop kayla-alert-agent.timer
test "$(systemctl --user is-active "kayla-alert-agent.timer" || true)" = inactive
test "$(systemctl --user is-active "kayla-alert-agent.service" || true)" = inactive
trap promotion_rollback EXIT
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-authority-promote \
  "$AUTH" "$FINAL_STATE/agent-state.json" "$LIVE_READBACK" "$Q137_READY" \
  "$CONFIG_LIVE/rules.json" --suffix "$PROMOTION_SUFFIX"
sudo ln -s "$CONFIG_LIVE" /opt/kayla-ops/config/.q137-live-new
sudo mv -Tf /opt/kayla-ops/config/.q137-live-new /opt/kayla-ops/config/current
python3 -I "$RELEASE/tools/q137_guard.py"
systemctl --user start kayla-alert-agent.timer
test "$(systemctl --user is-active "kayla-alert-agent.timer")" = active
systemctl --user enable --now relay-linux.timer
test "$(systemctl --user is-enabled "relay-linux.timer")" = enabled
test "$(systemctl --user is-active "relay-linux.timer")" = active
systemctl --user enable --now trl-registrar-linux.timer
test "$(systemctl --user is-enabled "trl-registrar-linux.timer")" = enabled
test "$(systemctl --user is-active "trl-registrar-linux.timer")" = active
trap - EXIT
```

Observe first natural cycles only; do not synthesize production alerts.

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
systemctl --user stop kayla-alert-agent.timer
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
```

Only after these Linux-inactive readbacks may the separately approved
single-sender rollback restore Mac. Preserve all evidence. `RUNNER_READY`
remains untouched.
