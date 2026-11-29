#!/bin/sh
# Execute an isolated transient OnFailure -> scoped checks -> agent-attempt
# chain in the existing Linux user manager. Only uniquely named transient
# units and fresh scratch are used; no production unit is linked or enabled.
set -eu
release=${1:?usage: relay-alert-isolated-systemd-test.sh SUCCESSOR_RELEASE}
test -f "$release/MANIFEST.json"
root=$(mktemp -d "/srv/research-lane/scratch/q73-test/q137-systemd.XXXXXX")
id=$$
handler=q137-a6-handler-$id
failure=q137-a6-failure-$id
agent=q137-test-agent-$id
cleanup() {
  systemctl --user stop "$failure.service" "$handler.service" "$agent.timer" "$agent.service" 2>/dev/null || :
  systemctl --user reset-failed "$failure.service" "$handler.service" "$agent.service" 2>/dev/null || :
  chmod -R u+w "$root" 2>/dev/null || :
  rm -rf "$root"
}
trap cleanup EXIT HUP INT TERM
mkdir -p "$root/config" "$root/state/kayla-alerts/checks" "$root/home"
chmod 0700 "$root/config" "$root/state"
ln -s "$release" "$root/current"
ln -s "$release/config" "$root/config-current"
cp -a "$release/alerts" "$root/test-alerts"
printf '%s\n' dry-run >"$root/test-alerts/MODE"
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
Q137_ALERT_AGENT_TIMER_UNIT=$agent.timer
Q137_ALERT_MANIFEST_FILE=$release/MANIFEST.json
Q137_ALERT_CONFIG_FILE=$release/config/rules.json
ALERTS_HOME=$root/test-alerts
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
cat >"$root/handler.sh" <<EOF
#!/bin/sh
set -eu
test -f "$root/go"
set -a
. "$envfile"
set +a
/usr/bin/python3 -I "$release/tools/q137_guard.py"
/usr/bin/python3 -I "$release/alerts/checks.py" run qrp-runtime
/usr/bin/python3 -I "$release/alerts/agent.py" run
printf 'NO_EGRESS canonical-agent-attempt\n' >>"$root/state/agent-attempts"
EOF
chmod 0700 "$root/handler.sh"

# A transient timer is active but never fires during the test. Its unique name
# is bound by the scratch env; the production default remains kayla-alert-agent.timer.
systemd-run --user --unit="$agent" --on-active=1h /bin/true >/dev/null

# Materialize the transient handler in failed state so OnFailure can restart
# the exact same command after the gate is opened.
systemd-run --user --unit="$handler" --property=Type=oneshot \
  --property=NoNewPrivileges=yes --property=PrivateTmp=yes \
  --property=ProtectSystem=strict --property=RestrictAddressFamilies=AF_UNIX \
  --property="ReadWritePaths=$root" "$root/handler.sh" >/dev/null 2>&1 || :
touch "$root/go"
systemd-run --user --unit="$failure" --property="OnFailure=$handler.service" /bin/false >/dev/null 2>&1 || :
for _ in 1 2 3 4 5 6 7 8 9 10; do
  test -f "$root/state/agent-attempts" && break
  sleep .2
done
test -f "$root/state/agent-attempts"
test "$(wc -l <"$root/state/agent-attempts")" -eq 1
test -f "$root/state/kayla-alerts/checks/qrp-runtime.json"
test -s "$root/state/kayla-alerts/dryrun-messages.jsonl"
grep -F 'NO_EGRESS' "$root/config/SENDER_AUTHORITY" >/dev/null
grep -F 'q137_dispatch.py' "$release/systemd/relay-alert@.service" >/dev/null
grep -F 'kayla-q137-alert-checks' "$release/tools/q137_dispatch.py" >/dev/null
grep -F 'kayla-q137-alert-agent-no-egress' "$release/tools/q137_dispatch.py" >/dev/null
printf '%s\n' Q137_ISOLATED_SYSTEMD_CHAIN_PASS
