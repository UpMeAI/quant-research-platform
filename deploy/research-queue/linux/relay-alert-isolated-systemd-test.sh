#!/bin/sh
# Isolated transient real chain in the Linux user manager. Unique unit names
# execute the reviewed dispatcher, scoped check, and canonical agent --dry-run.
set -eu
release=${1:?usage: relay-alert-isolated-systemd-test.sh SUCCESSOR_RELEASE}
test -f "$release/MANIFEST.json"
root=$(mktemp -d "/srv/research-lane/scratch/q73-test/q137-systemd.XXXXXX")
id=$$
failure=q137-a6-failure-$id
trigger=relay-alert@q137-a6-$id
checks=q137-a6-checks-$id
agent=q137-a6-no-egress-$id
timer=q137-a6-agent-$id
gate=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/q137-a6-$id.go
cleanup() {
  rc=$?
  trap - EXIT HUP INT TERM
  systemctl --user stop "$failure.service" "$trigger.service" "$checks.service" \
    "$agent.service" "$timer.timer" "$timer.service" 2>/dev/null || :
  systemctl --user reset-failed "$failure.service" "$trigger.service" \
    "$checks.service" "$agent.service" 2>/dev/null || :
  chmod -R u+w "$root" 2>/dev/null || :
  rm -rf "$root"
  rm -f "$gate"
  exit "$rc"
}
trap cleanup EXIT HUP INT TERM
mkdir -p "$root/config" "$root/state/kayla-alerts/checks"
chmod 0700 "$root" "$root/config" "$root/state"
ln -s "$release" "$root/current"
ln -s "$release/config" "$root/config-current"
manifest_sha=$(sha256sum "$release/MANIFEST.json" | awk '{print $1}')
config_sha=$(sha256sum "$release/config/rules.json" | awk '{print $1}')
envfile=$root/config/q137-alert-release.env
cat >"$envfile" <<EOF
Q137_ALERT_CURRENT=$root/current
Q137_ALERT_CONFIG_CURRENT=$root/config-current
Q137_ALERT_EXPECTED_RELEASE=$release
Q137_ALERT_EXPECTED_CONFIG=$release/config
Q137_ALERT_RUNNER_READY=$root/config/RUNNER_READY
Q137_ALERT_RELEASE_READY=$root/config/Q137_RELEASE_READY
Q137_ALERT_SENDER_AUTHORITY=$root/config/SENDER_AUTHORITY
Q137_ALERT_EXPECTED_MANIFEST_SHA256=$manifest_sha
Q137_ALERT_EXPECTED_CONFIG_SHA256=$config_sha
Q137_ALERT_ENV_FILE=$envfile
Q137_ALERT_AGENT_TIMER_UNIT=$timer.timer
Q137_ALERT_MANIFEST_FILE=$release/MANIFEST.json
Q137_ALERT_CONFIG_FILE=$release/config/rules.json
Q137_ALERT_QRP_ROOT=$root/qrp
Q137_ALERT_EXPECTED_QRP_HEAD=0000000000000000000000000000000000000000
Q137_ALERT_CHECK_SERVICE=$checks.service
Q137_ALERT_NO_EGRESS_SERVICE=$agent.service
Q137_ALERT_LIVE_SERVICE=q137-a6-live-must-not-run-$id.service
ALERTS_HOME=$release/alerts
ALERTS_RULES_FILE=$release/config/rules.json
ALERTS_STATE=$root/state/kayla-alerts
EOF
chmod 0600 "$envfile"
env_sha=$(sha256sum "$envfile" | awk '{print $1}')
printf '{"schema":"KAYLA_ALERT_RUNNER_READY_V1","release":"%s","config":"%s"}\n' \
  "$release" "$release/config" >"$root/config/RUNNER_READY"
printf '{"schema":"Q137_RELEASE_READY_V1","manifestSha256":"%s","configSha256":"%s","envSha256":"%s"}\n' \
  "$manifest_sha" "$config_sha" "$env_sha" >"$root/config/Q137_RELEASE_READY"
printf '{"schema":"Q137_SENDER_AUTHORITY_V1","macSenders":0,"linuxSenders":1,"agentTimerEnabled":true,"mode":"NO_EGRESS","finalStateSha256":"%064d","senderReadbackSha256":"%064d"}\n' \
  0 1 >"$root/config/SENDER_AUTHORITY"
chmod 0600 "$root/config/RUNNER_READY" "$root/config/Q137_RELEASE_READY" "$root/config/SENDER_AUTHORITY"

# The timer fact is active, but never fires in this test.
systemd-run --user --unit="$timer" --on-active=1h /bin/true >/dev/null
# Materialize each transient reviewed command as skipped, then start the exact
# same unit after the gate opens. No fixed production unit is linked/enabled.
systemd-run --user --unit="$checks" --property=Type=oneshot \
  --property="EnvironmentFile=$envfile" --property="ExecStartPre=/usr/bin/test -f $gate" \
  --property=NoNewPrivileges=yes --property=PrivateTmp=yes \
  --property=ProtectSystem=strict --property=RestrictAddressFamilies=AF_UNIX \
  --property="ReadWritePaths=$root" \
  /usr/bin/python3 -I "$release/alerts/checks.py" run qrp-runtime >/dev/null 2>&1 || :
systemd-run --user --unit="$agent" --property=Type=oneshot \
  --property="EnvironmentFile=$envfile" --property="ExecStartPre=/usr/bin/test -f $gate" \
  --property=NoNewPrivileges=yes --property=PrivateTmp=yes \
  --property=ProtectSystem=strict --property=RestrictAddressFamilies=AF_UNIX \
  --property="ReadWritePaths=$root" \
  /usr/bin/python3 -I "$release/alerts/agent.py" run --dry-run >/dev/null 2>&1 || :
systemd-run --user --unit="$trigger" --property=Type=oneshot \
  --property="EnvironmentFile=$envfile" --property="ExecStartPre=/usr/bin/test -f $gate" \
  --property=NoNewPrivileges=yes --property=PrivateTmp=yes \
  --property=ProtectSystem=strict --property=ProtectHome=read-only \
  --property=RestrictAddressFamilies=AF_UNIX \
  /usr/bin/python3 -I "$release/tools/q137_dispatch.py" >/dev/null 2>&1 || :
for unit in "$checks.service" "$agent.service" "$trigger.service"; do
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    test "$(systemctl --user show "$unit" -p ActiveState --value 2>/dev/null || :)" = failed && break
    sleep .1
  done
  test "$(systemctl --user show "$unit" -p ActiveState --value)" = failed
done
trigger_exec=$(systemctl --user show "$trigger.service" -p ExecStart --value)
agent_exec=$(systemctl --user show "$agent.service" -p ExecStart --value)
printf '%s' "$trigger_exec" | grep -F 'q137_dispatch.py' >/dev/null
printf '%s' "$agent_exec" | grep -F 'agent.py run --dry-run' >/dev/null
touch "$gate"
systemd-run --user --unit="$failure" --property="OnFailure=$trigger.service" /bin/false >/dev/null 2>&1 || :
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 \
  21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 \
  41 42 43 44 45 46 47 48 49 50; do
  test -f "$root/state/kayla-alerts/checks/qrp-runtime.json" && \
    test -s "$root/state/kayla-alerts/dryrun-messages.jsonl" && break
  sleep .2
done
failure_on=$(systemctl --user show "$failure.service" -p OnFailure --value)
printf '%s' "$failure_on" | grep -F "$trigger.service" >/dev/null
test -f "$root/state/kayla-alerts/checks/qrp-runtime.json"
test -s "$root/state/kayla-alerts/dryrun-messages.jsonl"
printf '%s\n' Q137_ISOLATED_SYSTEMD_CHAIN_PASS
