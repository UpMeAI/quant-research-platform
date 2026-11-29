#!/bin/sh
# Full forward/rollback rehearsal in scratch using unique runtime user units.
# It reproduces the observed V13 relative pointers and user-unit precedence and
# refuses any production path as its replica root.
set -eu
release=${1:?usage: relay-alert-runbook-rehearsal.sh SUCCESSOR_RELEASE}
root=${2:?usage: relay-alert-runbook-rehearsal.sh SUCCESSOR_RELEASE SCRATCH_ROOT}
case "$root" in /srv/research-lane/scratch/q137-rehearsal.*) ;; *) echo BAD_SCRATCH_ROOT >&2; exit 2;; esac
test -f "$release/MANIFEST.json"
test ! -e "$root"
mkdir -m 0700 "$root"
replica=$root/replica
home=$replica/home/kayla
ops=$replica/opt/kayla-ops
cfg=$ops/config
state=$home/.local/state/kayla-alerts
markers=$home/.config/kayla-alerts
user_units=$home/.config/systemd/user
lower_units=$replica/etc/systemd/user
runtime_dir=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
runtime_units=$runtime_dir/systemd/user
tag=$$
agent=q137-rehearsal-agent-$tag
workload=q137-rehearsal-workload-$tag
cleanup() {
  rc=$?
  trap - EXIT HUP INT TERM
  systemctl --user disable --runtime --now "$workload.timer" "$agent.timer" 2>/dev/null || :
  systemctl --user stop "$workload.service" "$agent.service" 2>/dev/null || :
  systemctl --user reset-failed "$workload.service" "$agent.service" 2>/dev/null || :
  rm -f "$runtime_units/$workload.timer" "$runtime_units/$workload.service" \
    "$runtime_units/$agent.timer" "$runtime_units/$agent.service"
  systemctl --user daemon-reload 2>/dev/null || :
  exit "$rc"
}
trap cleanup EXIT HUP INT TERM

prod_before=$( { readlink /opt/kayla-ops/current; readlink /opt/kayla-ops/config/current;
  systemctl --user show kayla-alert-agent.timer -p FragmentPath -p UnitFileState -p ActiveState;
  find /home/kayla/.config/kayla-alerts -maxdepth 1 -printf '%f|%y|%m|%s\n' 2>/dev/null || :; } | sha256sum | awk '{print $1}')
printf 'REHEARSAL_ROOT=%s\nPRODUCTION_BEFORE_SHA256=%s\n' "$root" "$prod_before"

mkdir -p "$ops/releases/v13/alerts/systemd" "$cfg/releases/v13" \
  "$ops/releases/q137" "$cfg/releases/q137-dry" "$cfg/releases/q137-live" \
  "$state/checks" "$markers" "$user_units" "$lower_units" "$runtime_units"
cp -a "$release"/. "$ops/releases/q137"/
cp "$release/config/rules.json" "$cfg/releases/q137-dry/rules.json"
cp "$release/config-live/rules.json" "$cfg/releases/q137-live/rules.json"
cp /home/kayla/.config/systemd/user/kayla-alert-agent.service "$user_units/"
cp /home/kayla/.config/systemd/user/kayla-alert-agent.timer "$user_units/"
printf '[Service]\nExecStart=/bin/false\n' >"$lower_units/kayla-alert-agent.service"
ln -s releases/v13 "$ops/current"
ln -s releases/v13 "$cfg/current"
test "$(readlink "$ops/current")" = releases/v13
test "$(readlink "$cfg/current")" = releases/v13
test -f "$user_units/kayla-alert-agent.service"
test -f "$lower_units/kayla-alert-agent.service"
printf 'V13_LAYOUT=user-unit-precedes-etc relative-pointers state=%s\n' "$state"

tools=$ops/releases/q137/tools/q137_runtime_tools.py
guard=$ops/releases/q137/tools/q137_guard.py
pointer=$markers/Q137_POINTER_STATE
python3 -I "$tools" pointer-state-create "$pointer" "$ops/current" "$cfg/current"
test "$(python3 -I "$tools" pointer-target "$pointer" release)" = releases/v13
test "$(python3 -I "$tools" pointer-target "$pointer" config)" = releases/v13

python3 -c 'import json,sys,datetime; s={"schema":"ALERT_AGENT_STATE_V1","incidents":{},"held":{},"history":[],"lastAlertAt":{},"knownFailures":{},"runs":0,"sourceAt":{}}; w={"schema":"Q137_FINAL_STATE_SNAPSHOT_V1","capturedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"macSenderAbsent":True,"capturedAfterBootout":True,"macBootoutReadbackSha256":"d"*64,"transportReceiptSha256":"e"*64,"agentState":s}; open(sys.argv[1],"w").write(json.dumps(w)+"\n")' "$root/final-snapshot.json"
chmod 0600 "$root/final-snapshot.json"
python3 -I "$tools" final-reconcile "$root/final-snapshot.json" "$state"
ln -s "$ops/releases/q137" "$ops/.q137-current-new"
mv -Tf "$ops/.q137-current-new" "$ops/current"
ln -s "$cfg/releases/q137-dry" "$cfg/.q137-current-new"
mv -Tf "$cfg/.q137-current-new" "$cfg/current"

manifest_sha=$(sha256sum "$ops/releases/q137/MANIFEST.json" | awk '{print $1}')
dry_sha=$(sha256sum "$cfg/releases/q137-dry/rules.json" | awk '{print $1}')
live_sha=$(sha256sum "$cfg/releases/q137-live/rules.json" | awk '{print $1}')
envfile=$markers/q137-alert-release.env
cat >"$envfile" <<EOF
Q137_ALERT_CURRENT=$ops/current
Q137_ALERT_CONFIG_CURRENT=$cfg/current
Q137_ALERT_EXPECTED_RELEASE=$ops/releases/q137
Q137_ALERT_EXPECTED_DRY_CONFIG=$cfg/releases/q137-dry
Q137_ALERT_EXPECTED_LIVE_CONFIG=$cfg/releases/q137-live
Q137_ALERT_RUNNER_READY=$markers/RUNNER_READY
Q137_ALERT_RELEASE_READY=$markers/Q137_RELEASE_READY
Q137_ALERT_SENDER_AUTHORITY=$markers/SENDER_AUTHORITY
Q137_ALERT_EXPECTED_MANIFEST_SHA256=$manifest_sha
Q137_ALERT_EXPECTED_DRY_CONFIG_SHA256=$dry_sha
Q137_ALERT_EXPECTED_LIVE_CONFIG_SHA256=$live_sha
Q137_ALERT_ENV_FILE=$envfile
Q137_ALERT_AGENT_TIMER_UNIT=$agent.timer
Q137_ALERT_MANIFEST_FILE=$ops/current/MANIFEST.json
Q137_ALERT_CONFIG_FILE=$cfg/current/rules.json
EOF
chmod 0600 "$envfile"
env_sha=$(sha256sum "$envfile" | awk '{print $1}')
printf '{"schema":"KAYLA_ALERT_RUNNER_READY_V1","release":"v13","config":"v13"}\n' >"$markers/RUNNER_READY"
chmod 0600 "$markers/RUNNER_READY"
python3 -I "$tools" release-marker-create "$markers/Q137_RELEASE_READY" \
  "$ops/releases/q137/MANIFEST.json" "$cfg/releases/q137-dry/rules.json" \
  "$cfg/releases/q137-live/rules.json" "$envfile"
test "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["envSha256"])' "$markers/Q137_RELEASE_READY")" = "$env_sha"

cat >"$runtime_units/$agent.service" <<EOF
[Service]
Type=oneshot
ExecStart=/bin/true
EOF
cat >"$runtime_units/$agent.timer" <<EOF
[Timer]
OnActiveSec=1h
Unit=$agent.service
[Install]
WantedBy=timers.target
EOF
cat >"$runtime_units/$workload.service" <<EOF
[Service]
Type=oneshot
EnvironmentFile=$envfile
ExecCondition=/usr/bin/python3 -I $guard --workload
ExecStart=/bin/true
EOF
cat >"$runtime_units/$workload.timer" <<EOF
[Timer]
OnActiveSec=1h
Unit=$workload.service
[Install]
WantedBy=timers.target
EOF
chmod 0600 "$runtime_units/$agent.service" "$runtime_units/$agent.timer" \
  "$runtime_units/$workload.service" "$runtime_units/$workload.timer"
systemctl --user daemon-reload
systemctl --user enable --runtime --now "$agent.timer" >/dev/null
test "$(systemctl --user is-enabled "$agent.timer")" = enabled-runtime
test "$(systemctl --user is-active "$agent.timer")" = active
printf '{"schema":"Q137_MAC_SENDER_OBSERVATION_V1","observedAt":"%s","macSenders":0,"stdoutSha256":"%064d"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" 0 >"$markers/mac.json"
chmod 0600 "$markers/mac.json"
python3 -I "$tools" sender-readback-create "$markers/readback.json" "$markers/mac.json" --agent-timer "$agent.timer"
python3 -I "$tools" sender-authority-create "$markers/SENDER_AUTHORITY" "$state/agent-state.json" "$markers/readback.json" --mode NO_EGRESS
sh "$ops/releases/q137/tests/relay-alert-isolated-systemd-test.sh" "$ops/releases/q137"
printf 'FORWARD_NO_EGRESS=PASS\n'

systemctl --user stop "$agent.timer"
python3 -I "$tools" sender-authority-promote "$markers/SENDER_AUTHORITY" "$state/agent-state.json" \
  "$markers/readback.json" "$markers/Q137_RELEASE_READY" "$cfg/releases/q137-live/rules.json" --suffix abc123
ln -s "$cfg/releases/q137-live" "$cfg/.q137-live-new"
mv -Tf "$cfg/.q137-live-new" "$cfg/current"
set -a; . "$envfile"; set +a
python3 -I "$guard" --workload
systemctl --user start "$agent.timer"
python3 -I "$guard"
systemctl --user enable --runtime --now "$workload.timer" >/dev/null
test "$(systemctl --user is-active "$workload.timer")" = active
systemctl --user start "$workload.service"
test "$(systemctl --user show "$workload.service" -p Result --value)" = success
printf 'FORWARD_LIVE=PASS\n'

systemctl --user disable --runtime --now "$workload.timer" >/dev/null
test "$(systemctl --user is-active "$workload.timer" || true)" = inactive
python3 -I "$tools" marker-retire "$markers/SENDER_AUTHORITY" def456
systemctl --user disable --runtime --now "$agent.timer" >/dev/null
old_release=$(python3 -I "$tools" pointer-target "$pointer" release)
old_config=$(python3 -I "$tools" pointer-target "$pointer" config)
ln -s "$old_release" "$ops/.q137-rollback-current"
mv -Tf "$ops/.q137-rollback-current" "$ops/current"
ln -s "$old_config" "$cfg/.q137-rollback-current"
mv -Tf "$cfg/.q137-rollback-current" "$cfg/current"
test "$(readlink "$ops/current")" = releases/v13
test "$(readlink "$cfg/current")" = releases/v13
python3 -I "$tools" marker-retire "$markers/Q137_RELEASE_READY" fed789
test ! -e "$markers/SENDER_AUTHORITY"
test ! -e "$markers/Q137_RELEASE_READY"
printf 'ROLLBACK=PASS relative-pointers-restored=yes\n'

prod_after=$( { readlink /opt/kayla-ops/current; readlink /opt/kayla-ops/config/current;
  systemctl --user show kayla-alert-agent.timer -p FragmentPath -p UnitFileState -p ActiveState;
  find /home/kayla/.config/kayla-alerts -maxdepth 1 -printf '%f|%y|%m|%s\n' 2>/dev/null || :; } | sha256sum | awk '{print $1}')
test "$prod_before" = "$prod_after"
printf 'PRODUCTION_AFTER_SHA256=%s\nPRODUCTION_MUTATION=ZERO\nQ137_FULL_REHEARSAL_PASS\n' "$prod_after"
