# #137 Amendment 6 phase-3 runbook

This is an execution recipe for Claude after exact-head independent review
returns P0/P1/P2=0/0/0. Codex does not execute it. `runner.env`, `feishu.env`,
Mac-state transport, natural cycles and sender readbacks stay external gates.

## Bound inputs

Set `RELEASE_ID`, `CONFIG_ID`, `MANIFEST_SHA`, `CONFIG_SHA`, `QRP_HEAD`, and
`FINAL_STATE_SNAPSHOT` only from the reviewed transport receipt. Abort on an empty
value. `RUNNER_READY` is the already-certified #122/#126 marker and is never
replaced by this procedure.

```sh
set -eu
test -n "$RELEASE_ID"; test -n "$CONFIG_ID"; test -n "$MANIFEST_SHA"
test -n "$CONFIG_SHA"; test -n "$QRP_HEAD"; test -n "$FINAL_STATE_SNAPSHOT"
RELEASE=/opt/kayla-ops/releases/$RELEASE_ID
CONFIG=/opt/kayla-ops/config/releases/$CONFIG_ID
READY=/home/kayla/.config/kayla-alerts/RUNNER_READY
Q137_READY=/home/kayla/.config/kayla-alerts/Q137_RELEASE_READY
AUTH=/home/kayla/.config/kayla-alerts/SENDER_AUTHORITY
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
sudo install -o root -g root -m 0644 "$RELEASE/q137-units/relay-linux.service" /etc/systemd/user/
sudo install -o root -g root -m 0644 "$RELEASE/q137-units/trl-registrar-linux.service" /etc/systemd/user/
systemctl --user daemon-reload
systemctl --user disable relay-linux.timer trl-registrar-linux.timer
systemctl --user is-enabled relay-linux.timer trl-registrar-linux.timer | grep -Fx disabled
```

Create `q137-alert-release.env` from the reviewed non-secret example and exact
identities. Do not put credentials in it. Verify isolated tools and units:

```sh
python3 -I "$RELEASE/tools/q137_guard.py"; test "$?" -eq 78
python3 -I "$RELEASE/tools/q137_runtime_tools.py" --help >/dev/null
systemd-analyze --user verify /etc/systemd/user/relay-alert@.service \
  /etc/systemd/user/kayla-q137-alert-checks.service \
  /etc/systemd/user/kayla-q137-alert-agent-no-egress.service \
  /etc/systemd/user/relay-linux.service /etc/systemd/user/trl-registrar-linux.service
```

## Final post-bootout state reconcile

After the Mac sender is read back absent and no invocation remains, obtain one
final `Q137_FINAL_STATE_SNAPSHOT_V1` through the separately reviewed transport.
The receipt and snapshot must prove capture after bootout. Publish into a fresh
successor state directory; any existing destination aborts.

```sh
python3 -I "$RELEASE/tools/q137_runtime_tools.py" final-reconcile \
  "$FINAL_STATE_SNAPSHOT" /home/kayla/.local/state/kayla-alerts-v4/agent-state.json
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
systemctl --user start --wait kayla-q137-alert-checks.service
systemctl --user start --wait kayla-alert-agent.service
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
