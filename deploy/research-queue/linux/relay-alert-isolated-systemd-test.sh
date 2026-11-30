#!/bin/sh
# Isolated real chain in the Linux user manager. Runtime-only managed fixture
# units execute the reviewed dispatcher, scoped check, and canonical agent
# --dry-run without installing or enabling a production unit.
set -eu
release=${1:?usage: relay-alert-isolated-systemd-test.sh SUCCESSOR_RELEASE}
test -f "$release/MANIFEST.json"
root=$(mktemp -d "/srv/research-lane/scratch/q73-test/q137-systemd.XXXXXX")
run_id=$$
failure=q137-a6-failure-$run_id
trigger=relay-alert@q137-a6-$run_id
checks=q137-a6-checks-$run_id
agent=q137-a6-no-egress-$run_id
timer=q137-a6-agent-$run_id
runtime_dir=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
unit_dir=$runtime_dir/systemd/user
failure_unit=$unit_dir/$failure.service
trigger_unit=$unit_dir/$trigger.service
checks_unit=$unit_dir/$checks.service
agent_unit=$unit_dir/$agent.service
timer_service_unit=$unit_dir/$timer.service
timer_unit=$unit_dir/$timer.timer
cleanup() {
  rc=$?
  trap - EXIT HUP INT TERM
  systemctl --user disable --runtime --now "$timer.timer" 2>/dev/null || :
  systemctl --user stop "$failure.service" "$trigger.service" "$checks.service" \
    "$agent.service" "$timer.service" 2>/dev/null || :
  systemctl --user reset-failed "$failure.service" "$trigger.service" \
    "$checks.service" "$agent.service" 2>/dev/null || :
  rm -f "$failure_unit" "$trigger_unit" "$checks_unit" "$agent_unit" \
    "$timer_service_unit" "$timer_unit"
  systemctl --user daemon-reload 2>/dev/null || :
  chmod -R u+w "$root" 2>/dev/null || :
  rm -rf "$root"
  exit "$rc"
}
trap cleanup EXIT HUP INT TERM
mkdir -p "$root/config" "$root/state/kayla-alerts/checks" "$unit_dir"
chmod 0700 "$root" "$root/config" "$root/state"
ln -s "$release" "$root/current"
ln -s "$release/config" "$root/config-current"
manifest_sha=$(sha256sum "$release/MANIFEST.json" | awk '{print $1}')
config_sha=$(sha256sum "$release/config/rules.json" | awk '{print $1}')
live_config_sha=$(sha256sum "$release/config-live/rules.json" | awk '{print $1}')
envfile=$root/config/q137-alert-release.env
cat >"$envfile" <<EOF
Q137_ALERT_CURRENT=$root/current
Q137_ALERT_CONFIG_CURRENT=$root/config-current
Q137_ALERT_EXPECTED_RELEASE=$release
Q137_ALERT_EXPECTED_DRY_CONFIG=$release/config
Q137_ALERT_EXPECTED_LIVE_CONFIG=$release/config-live
Q137_ALERT_RUNNER_READY=$root/config/RUNNER_READY
Q137_ALERT_RELEASE_READY=$root/config/Q137_RELEASE_READY
Q137_ALERT_SENDER_AUTHORITY=$root/config/SENDER_AUTHORITY
Q137_ALERT_EXPECTED_MANIFEST_SHA256=$manifest_sha
Q137_ALERT_EXPECTED_DRY_CONFIG_SHA256=$config_sha
Q137_ALERT_EXPECTED_LIVE_CONFIG_SHA256=$live_config_sha
Q137_ALERT_ENV_FILE=$envfile
Q137_ALERT_AGENT_TIMER_UNIT=$timer.timer
Q137_ALERT_MANIFEST_FILE=$release/MANIFEST.json
Q137_ALERT_CONFIG_FILE=$release/config/rules.json
Q137_ALERT_QRP_ROOT=$root/qrp
Q137_ALERT_EXPECTED_QRP_HEAD=0000000000000000000000000000000000000000
Q137_ALERT_CHECK_SERVICE=$checks.service
Q137_ALERT_NO_EGRESS_SERVICE=$agent.service
Q137_ALERT_LIVE_SERVICE=q137-a6-live-must-not-run-$run_id.service
ALERTS_HOME=$release/alerts
ALERTS_RULES_FILE=$release/config/rules.json
ALERTS_STATE=$root/state/kayla-alerts
EOF
chmod 0600 "$envfile"
env_sha=$(sha256sum "$envfile" | awk '{print $1}')
printf '{"schema":"KAYLA_ALERT_RUNNER_READY_V1","release":"%s","config":"%s"}\n' \
  "$release" "$release/config" >"$root/config/RUNNER_READY"
printf '{"schema":"Q137_RELEASE_READY_V1","manifestSha256":"%s","dryRunConfigSha256":"%s","liveConfigSha256":"%s","envSha256":"%s"}\n' \
  "$manifest_sha" "$config_sha" "$live_config_sha" "$env_sha" >"$root/config/Q137_RELEASE_READY"
printf '{"schema":"Q137_SENDER_AUTHORITY_V1","macSenders":0,"linuxSenders":1,"agentTimerEnabled":true,"mode":"NO_EGRESS","finalStateSha256":"%064d","senderReadbackSha256":"%064d"}\n' \
  0 1 >"$root/config/SENDER_AUTHORITY"
chmod 0600 "$root/config/RUNNER_READY" "$root/config/Q137_RELEASE_READY" "$root/config/SENDER_AUTHORITY"

# These are managed runtime fixtures, not transient units. They have stable
# definitions before the one permitted start, so OnFailure never races a
# retained failed transient unit or asks the manager to restart one.
cat >"$checks_unit" <<EOF
[Unit]
Description=Q137 isolated scoped canonical checks ($run_id)

[Service]
Type=oneshot
EnvironmentFile=$envfile
ExecCondition=/usr/bin/python3 -I $release/tools/q137_guard.py
ExecStart=/usr/bin/python3 -I $release/alerts/checks.py run qrp-runtime
TimeoutStartSec=60
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=read-only
RestrictAddressFamilies=AF_UNIX
ReadWritePaths=$root
EOF
cat >"$agent_unit" <<EOF
[Unit]
Description=Q137 isolated canonical no-egress agent ($run_id)
After=$checks.service

[Service]
Type=oneshot
EnvironmentFile=$envfile
Environment=ALERTS_STATE=$root/state/no-egress
ExecCondition=/usr/bin/python3 -I $release/tools/q137_guard.py
ExecStartPre=/usr/bin/python3 -I $release/tools/q137_runtime_tools.py prepare-no-egress-state $root/state/kayla-alerts $root/state/no-egress
ExecStart=/usr/bin/env ALERTS_STATE=$root/state/no-egress /usr/bin/python3 -I $release/alerts/agent.py run --dry-run
TimeoutStartSec=90
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=read-only
RestrictAddressFamilies=AF_UNIX
ReadWritePaths=$root
EOF
cat >"$trigger_unit" <<EOF
[Unit]
Description=Q137 isolated relay-alert@ dispatcher ($run_id)
After=$timer.timer

[Service]
Type=oneshot
EnvironmentFile=$envfile
ExecStart=/usr/bin/python3 -I $release/tools/q137_dispatch.py
TimeoutStartSec=180
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=read-only
RestrictAddressFamilies=AF_UNIX
EOF
cat >"$failure_unit" <<EOF
[Unit]
Description=Q137 isolated failing source ($run_id)
OnFailure=$trigger.service

[Service]
Type=oneshot
ExecStart=/bin/false
EOF
cat >"$timer_service_unit" <<EOF
[Unit]
Description=Q137 isolated agent timer target ($run_id)

[Service]
Type=oneshot
ExecStart=/bin/true
EOF
cat >"$timer_unit" <<EOF
[Unit]
Description=Q137 isolated active timer fact ($run_id)

[Timer]
OnActiveSec=1h
Unit=$timer.service

[Install]
WantedBy=timers.target
EOF
chmod 0600 "$failure_unit" "$trigger_unit" "$checks_unit" "$agent_unit" \
  "$timer_service_unit" "$timer_unit"
systemctl --user daemon-reload
systemctl --user enable --runtime --now "$timer.timer" >/dev/null
test "$(systemctl --user is-enabled "$timer.timer")" = enabled-runtime
test "$(systemctl --user is-active "$timer.timer")" = active

# Inspect the loaded definitions before execution, then trigger exactly once.
failure_on=$(systemctl --user show "$failure.service" -p OnFailure --value)
trigger_exec=$(systemctl --user show "$trigger.service" -p ExecStart --value)
agent_exec=$(systemctl --user show "$agent.service" -p ExecStart --value)
printf '%s' "$failure_on" | grep -F "$trigger.service" >/dev/null
printf '%s' "$trigger_exec" | grep -F 'q137_dispatch.py' >/dev/null
printf '%s' "$agent_exec" | grep -F 'agent.py run --dry-run' >/dev/null
systemctl --user start "$failure.service" >/dev/null 2>&1 || :

for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 \
  21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 \
  41 42 43 44 45 46 47 48 49 50; do
  trigger_result=$(systemctl --user show "$trigger.service" -p Result --value 2>/dev/null || :)
  test -f "$root/state/kayla-alerts/checks/qrp-runtime.json" && \
  test -f "$root/state/no-egress/agent-state.json" && \
    test "$trigger_result" = success && break # andlist-ok: bounded poll, asserted after the loop
  sleep .2
done
test "$(systemctl --user show "$failure.service" -p Result --value)" = exit-code
test "$(systemctl --user show "$trigger.service" -p Result --value)" = success
test "$(systemctl --user show "$checks.service" -p Result --value)" = success
test "$(systemctl --user show "$agent.service" -p Result --value)" = success
test "$(systemctl --user show "$agent.service" -p ExecMainStatus --value)" = 0
test -f "$root/state/kayla-alerts/checks/qrp-runtime.json"
test -f "$root/state/no-egress/agent-state.json"
printf '%s\n' Q137_ISOLATED_SYSTEMD_CHAIN_PASS
