# #137 Amendment 6 phase-3 runbook

This is an execution recipe for Claude after exact-head independent review
returns P0/P1/P2=0/0/0. Codex does not execute it. `runner.env`, `feishu.env`,
Mac-state transport, natural cycles and sender readbacks stay external gates.

## Bound inputs

Set `RELEASE_ID`, `CONFIG_ID`, `MANIFEST_SHA`, `CONFIG_SHA`, `QRP_ROOT`, `QRP_HEAD`, and
`FINAL_STATE_SNAPSHOT` only from the reviewed transport receipt. Abort on an empty
value. `RUNNER_READY` is the already-certified #122/#126 marker and is never
replaced by this procedure.

```sh
set -eu
test -n "$RELEASE_ID"; test -n "$CONFIG_ID"; test -n "$MANIFEST_SHA"
test -n "$CONFIG_SHA"; test -n "$QRP_HEAD"; test -n "$FINAL_STATE_SNAPSHOT"
test -n "$QRP_ROOT"; test -d "$QRP_ROOT"; test ! -L "$QRP_ROOT"
RELEASE=/opt/kayla-ops/releases/$RELEASE_ID
CONFIG=/opt/kayla-ops/config/releases/$CONFIG_ID
READY=/home/kayla/.config/kayla-alerts/RUNNER_READY
Q137_READY=/home/kayla/.config/kayla-alerts/Q137_RELEASE_READY
AUTH=/home/kayla/.config/kayla-alerts/SENDER_AUTHORITY
ENV=/home/kayla/.config/kayla-alerts/q137-alert-release.env
test -f "$READY" && test ! -L "$READY"
```

## Staged install, all timers disabled

Install the reviewed immutable tree into a new directory, verify every manifest
hash/mode, install the two QRP units and two trigger units, then reload only.

```sh
sudo install -d -o root -g root -m 0755 "$RELEASE" "$CONFIG"
sudo cp -a --no-preserve=ownership REVIEWED_SUCCESSOR/. "$RELEASE"/
sudo install -o root -g root -m 0644 REVIEWED_SUCCESSOR/config/rules.json "$CONFIG/rules.json"
sudo install -o root -g root -m 0644 "$RELEASE/systemd/relay-alert@.service" /etc/systemd/user/
sudo install -o root -g root -m 0644 "$RELEASE/systemd/kayla-q137-alert-checks.service" /etc/systemd/user/
sudo install -o root -g root -m 0644 "$RELEASE/systemd/kayla-q137-alert-agent-no-egress.service" /etc/systemd/user/
sudo install -o root -g root -m 0644 "$RELEASE/alerts/systemd/kayla-alert-agent.service" /etc/systemd/user/
sudo install -o root -g root -m 0644 "$RELEASE/q137-units/relay-linux.service" /etc/systemd/user/
sudo install -o root -g root -m 0644 "$RELEASE/q137-units/trl-registrar-linux.service" /etc/systemd/user/
systemctl --user daemon-reload
systemctl --user disable relay-linux.timer trl-registrar-linux.timer
systemctl --user is-enabled relay-linux.timer trl-registrar-linux.timer | grep -Fx disabled
```

Create `q137-alert-release.env` with the manifest-bound tool; it refuses an
existing file and never accepts credentials. Compare every external identity,
every successor file hash/mode, the config, and the QRP checkout before any
current-pointer switch:

```sh
ACTUAL_MANIFEST_SHA=$(sha256sum "$RELEASE/MANIFEST.json" | awk '{print $1}')
ACTUAL_CONFIG_SHA=$(sha256sum "$CONFIG/rules.json" | awk '{print $1}')
ACTUAL_QRP_HEAD=$(/usr/bin/git -C "$QRP_ROOT" rev-parse HEAD)
test "$MANIFEST_SHA" = "$ACTUAL_MANIFEST_SHA"
test "$CONFIG_SHA" = "$ACTUAL_CONFIG_SHA"
test "$QRP_HEAD" = "$ACTUAL_QRP_HEAD"
python3 -I "$RELEASE/tools/q137_runtime_audit.py" create-env \
  "$ENV" "$RELEASE" "$CONFIG" "$MANIFEST_SHA" "$CONFIG_SHA" "$QRP_ROOT" "$QRP_HEAD"
python3 -I "$RELEASE/tools/q137_runtime_audit.py" audit-runtime \
  "$ENV" "$RELEASE" "$CONFIG" "$MANIFEST_SHA" "$CONFIG_SHA" "$QRP_ROOT" "$QRP_HEAD"
if python3 -I "$RELEASE/tools/q137_guard.py"; then exit 1; else test "$?" -eq 78; fi
python3 -I "$RELEASE/tools/q137_runtime_tools.py" --help >/dev/null
systemd-analyze --user verify /etc/systemd/user/relay-alert@.service \
  /etc/systemd/user/kayla-q137-alert-checks.service \
  /etc/systemd/user/kayla-q137-alert-agent-no-egress.service \
  /etc/systemd/user/kayla-alert-agent.service \
  /etc/systemd/user/relay-linux.service /etc/systemd/user/trl-registrar-linux.service
sudo ln -s "$RELEASE" /opt/kayla-ops/.q137-current-new
sudo mv -Tf /opt/kayla-ops/.q137-current-new /opt/kayla-ops/current
sudo ln -s "$CONFIG" /opt/kayla-ops/config/.q137-current-new
sudo mv -Tf /opt/kayla-ops/config/.q137-current-new /opt/kayla-ops/config/current
python3 -I "$RELEASE/tools/q137_runtime_audit.py" audit-runtime \
  "$ENV" "$RELEASE" "$CONFIG" "$MANIFEST_SHA" "$CONFIG_SHA" "$QRP_ROOT" "$QRP_HEAD"
```

## Final post-bootout state reconcile

After the Mac sender is read back absent and no invocation remains, obtain one
final `Q137_FINAL_STATE_SNAPSHOT_V1` through the separately reviewed transport.
The receipt and snapshot must prove capture after bootout. Publish into a fresh
successor state directory; any existing destination aborts.

```sh
python3 -I "$RELEASE/tools/q137_runtime_tools.py" final-reconcile \
  "$FINAL_STATE_SNAPSHOT" /home/kayla/.local/state/kayla-alerts-v4
test -f /home/kayla/.local/state/kayla-alerts-v4/agent-state.json
```

Create the separate release marker without modifying `RUNNER_READY`, read the
certified mac-zero/linux-one sender readback, and create `SENDER_AUTHORITY` in
`NO_EGRESS` mode:

```sh
python3 -I "$RELEASE/tools/q137_runtime_tools.py" release-marker-create \
  "$Q137_READY" "$RELEASE/MANIFEST.json" "$CONFIG/rules.json" \
  /home/kayla/.config/kayla-alerts/q137-alert-release.env
python3 -I "$RELEASE/tools/q137_runtime_tools.py" sender-authority-create \
  "$AUTH" /home/kayla/.local/state/kayla-alerts-v4/agent-state.json \
  REVIEWED_SENDER_READBACK.json --mode NO_EGRESS
```

## Scoped no-egress chain and live promotion

With every new source/rule still `dryRun:true`, run the isolated harness and
the actual scoped chain. It may persist an event and one fake attempt but must
make no Feishu request.

```sh
sh "$RELEASE/tests/relay-alert-isolated-systemd-test.sh" "$RELEASE"
systemctl --user start --wait 'relay-alert@phase3-no-egress.service'
systemctl --user show 'relay-alert@phase3-no-egress.service' -p Result -p ExecMainStatus |
  grep -Fx 'Result=success'
```

Only the external certifier may retire the `NO_EGRESS` authority marker and
create the separately reviewed `LIVE` successor after zero-Mac/one-Linux is
read back again. Then enable the QRP timers serially and inspect their first
natural cycles. No synthetic production alert is sent.

## Rollback

Disable QRP first, wait for inactivity, retire `SENDER_AUTHORITY` and the Q137
release marker into immutable audit names, and only then follow the approved
single-sender rollback to restore Mac. Preserve events and incident evidence.

```sh
systemctl --user disable --now relay-linux.timer trl-registrar-linux.timer
systemctl --user stop 'relay-alert@*' kayla-q137-alert-checks.service
systemctl --user is-active relay-linux.timer trl-registrar-linux.timer | grep -Fvx active
SUFFIX=$(date -u +%Y%m%d%H%M%S)
python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$AUTH" "$SUFFIX"
python3 -I "$RELEASE/tools/q137_runtime_tools.py" marker-retire "$Q137_READY" "$SUFFIX"
systemctl --user daemon-reload
```

The certified #122/#126 `RUNNER_READY` remains untouched. Failure at any step
stops the procedure and does not authorize an ad-hoc retry or sender change.
