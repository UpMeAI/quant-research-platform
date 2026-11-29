#!/bin/sh
# R4 rehearsal of actual runbook commands and production unit bytes. Only
# absolute production paths are remapped under the explicit PREFIX.
set -eu
release=${1:?usage: relay-alert-runbook-rehearsal.sh SUCCESSOR_RELEASE SCRATCH_ROOT}
root=${2:?usage: relay-alert-runbook-rehearsal.sh SUCCESSOR_RELEASE SCRATCH_ROOT}
case "$root" in /srv/research-lane/scratch/q137-rehearsal.*) ;; *) echo BAD_SCRATCH_ROOT >&2; exit 2;; esac
test -f "$release/MANIFEST.json"; test ! -e "$root"
PREFIX=$root/replica
home=$PREFIX/home/kayla; ops=$PREFIX/opt/kayla-ops; cfg=$ops/config
state=$home/.local/state/kayla-alerts; markers=$home/.config/kayla-alerts
runtime_dir=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; unit_dir=$runtime_dir/systemd/user
tag=$$; agent=q137-rehearsal-agent-$tag
checks=kayla-q137-alert-checks.service; noegress=kayla-q137-alert-agent-no-egress.service
trigger=relay-alert@phase3-no-egress.service
cleanup() {
  rc=$?; trap - EXIT HUP INT TERM
  systemctl --user disable --runtime --now relay-linux.timer trl-registrar-linux.timer "$agent.timer" 2>/dev/null || :
  systemctl --user stop "$checks" "$noegress" "$trigger" relay-linux.service trl-registrar-linux.service "$agent.service" 2>/dev/null || :
  systemctl --user reset-failed "$checks" "$noegress" "$trigger" relay-linux.service trl-registrar-linux.service "$agent.service" 2>/dev/null || :
  rm -f "$unit_dir/$checks" "$unit_dir/$noegress" "$unit_dir/relay-alert@.service" \
    "$unit_dir/relay-linux.service" "$unit_dir/relay-linux.timer" \
    "$unit_dir/trl-registrar-linux.service" "$unit_dir/trl-registrar-linux.timer" \
    "$unit_dir/$agent.service" "$unit_dir/$agent.timer"
  systemctl --user daemon-reload 2>/dev/null || :; exit "$rc"
}
trap cleanup EXIT HUP INT TERM
prod_before=$( { readlink /opt/kayla-ops/current; readlink /opt/kayla-ops/config/current;
  systemctl --user show kayla-alert-agent.timer -p FragmentPath -p UnitFileState -p ActiveState;
  find /home/kayla/.config/kayla-alerts -maxdepth 1 -printf '%f|%y|%m|%s\n' 2>/dev/null || :; } | sha256sum | awk '{print $1}')
printf 'REHEARSAL_ROOT=%s\nPATH_PREFIX=%s\nPRODUCTION_BEFORE_SHA256=%s\n' "$root" "$PREFIX" "$prod_before"
for unit in "$checks" "$noegress" "$trigger" relay-linux.service relay-linux.timer trl-registrar-linux.service trl-registrar-linux.timer; do
  test -z "$(systemctl --user show "$unit" -p FragmentPath --value 2>/dev/null || :)"
done
mkdir -p "$ops/releases/v13" "$cfg/releases/v13" "$ops/releases/q137" \
  "$cfg/releases/q137-dry" "$cfg/releases/q137-live" "$state/checks" "$markers" \
  "$home/.config/ops-alerts" "$home/.config/research-queue" "$unit_dir" \
  "$PREFIX/srv/research-lane/ops-logs/kayla-alerts" \
  "$PREFIX/srv/research-lane/ops-logs/research-queue-relay" \
  "$PREFIX/srv/research-lane/research-queue" "$PREFIX/srv/research-lane/qrp/var"
cp -a "$release"/. "$ops/releases/q137"/
cp "$release/config/rules.json" "$cfg/releases/q137-dry/rules.json"
cp "$release/config-live/rules.json" "$cfg/releases/q137-live/rules.json"
ln -s releases/v13 "$ops/current"; ln -s releases/v13 "$cfg/current"
tools=$ops/releases/q137/tools/q137_runtime_tools.py; guard=$ops/releases/q137/tools/q137_guard.py
pointer=$markers/Q137_POINTER_STATE
python3 -I "$tools" pointer-state-create "$pointer" "$ops/current" "$cfg/current"
remap_unit() {
  sed -e "s|%h|$home|g" -e "s|%E|$home/.config|g" \
      -e "s|/home/kayla|$home|g" -e "s|/opt/kayla-ops|$ops|g" \
      -e "s|/srv/research-lane|$PREFIX/srv/research-lane|g" "$1" >"$2"
}
remap_unit "$ops/releases/q137/systemd/$checks" "$unit_dir/$checks"
remap_unit "$ops/releases/q137/systemd/$noegress" "$unit_dir/$noegress"
remap_unit "$ops/releases/q137/systemd/relay-alert@.service" "$unit_dir/relay-alert@.service"
remap_unit "$ops/releases/q137/q137-units/relay-linux.service" "$unit_dir/relay-linux.service"
remap_unit "$ops/releases/q137/q137-units/relay-linux.timer" "$unit_dir/relay-linux.timer"
remap_unit "$ops/releases/q137/q137-units/trl-registrar-linux.service" "$unit_dir/trl-registrar-linux.service"
remap_unit "$ops/releases/q137/q137-units/trl-registrar-linux.timer" "$unit_dir/trl-registrar-linux.timer"
remap_unit "$ops/releases/q137/alerts/systemd/kayla-alert-agent.service" "$unit_dir/$agent.service"
sed -e "s|Unit=kayla-alert-agent.service|Unit=$agent.service|" \
  "$ops/releases/q137/alerts/systemd/kayla-alert-agent.timer" >"$unit_dir/$agent.timer"
chmod 0600 "$unit_dir/$checks" "$unit_dir/$noegress" "$unit_dir/relay-alert@.service" \
  "$unit_dir/relay-linux.service" "$unit_dir/relay-linux.timer" "$unit_dir/trl-registrar-linux.service" \
  "$unit_dir/trl-registrar-linux.timer" "$unit_dir/$agent.service" "$unit_dir/$agent.timer"
manifest_sha=$(sha256sum "$ops/releases/q137/MANIFEST.json" | awk '{print $1}')
dry_sha=$(sha256sum "$cfg/releases/q137-dry/rules.json" | awk '{print $1}')
live_sha=$(sha256sum "$cfg/releases/q137-live/rules.json" | awk '{print $1}')
envfile=$markers/q137-alert-release.env
printf '%s\n' "Q137_ALERT_CURRENT=$ops/current" "Q137_ALERT_CONFIG_CURRENT=$cfg/current" \
  "Q137_ALERT_EXPECTED_RELEASE=$ops/releases/q137" "Q137_ALERT_EXPECTED_DRY_CONFIG=$cfg/releases/q137-dry" \
  "Q137_ALERT_EXPECTED_LIVE_CONFIG=$cfg/releases/q137-live" "Q137_ALERT_RUNNER_READY=$markers/RUNNER_READY" \
  "Q137_ALERT_RELEASE_READY=$markers/Q137_RELEASE_READY" "Q137_ALERT_SENDER_AUTHORITY=$markers/SENDER_AUTHORITY" \
  "Q137_ALERT_EXPECTED_MANIFEST_SHA256=$manifest_sha" "Q137_ALERT_EXPECTED_DRY_CONFIG_SHA256=$dry_sha" \
  "Q137_ALERT_EXPECTED_LIVE_CONFIG_SHA256=$live_sha" "Q137_ALERT_ENV_FILE=$envfile" \
  "Q137_ALERT_AGENT_TIMER_UNIT=$agent.timer" "Q137_ALERT_MANIFEST_FILE=$ops/current/MANIFEST.json" \
  "Q137_ALERT_CONFIG_FILE=$cfg/current/rules.json" >"$envfile"
printf '%s\n' "ALERTS_HOME=$ops/current/alerts" "ALERTS_RULES_FILE=$cfg/current/rules.json" \
  "ALERTS_STATE=$state" "MAIN_MAC_SSH_TARGET=rehearsal.invalid" \
  "MAIN_MAC_SSH_KEY=$root/no-key" "QRP_DATA_DIR=$PREFIX/srv/research-lane/qrp/var" >"$markers/runner.env"
chmod 0600 "$envfile" "$markers/runner.env"
python3 -I "$tools" runner-ready-create "$markers/RUNNER_READY" "$ops/releases/v13" "$cfg/releases/v13"
python3 -I "$tools" release-marker-create "$markers/Q137_RELEASE_READY" \
  "$ops/releases/q137/MANIFEST.json" "$cfg/releases/q137-dry/rules.json" \
  "$cfg/releases/q137-live/rules.json" "$envfile"
systemctl --user daemon-reload
for unit in "$checks" "$noegress" "$trigger" relay-linux.service relay-linux.timer trl-registrar-linux.service trl-registrar-linux.timer "$agent.service" "$agent.timer"; do
  fragment=$(systemctl --user show "$unit" -p FragmentPath --value)
  case "$fragment" in "$unit_dir"/*) ;; *) echo "BAD_FRAGMENT:$unit:$fragment" >&2; exit 1;; esac
  printf 'UNIT=%s FragmentPath=%s\n' "$unit" "$fragment"
done
python3 -c 'import json,sys,datetime; s={"schema":"ALERT_AGENT_STATE_V1","incidents":{},"held":{},"history":[],"lastAlertAt":{},"knownFailures":{},"runs":0,"sourceAt":{}}; w={"schema":"Q137_FINAL_STATE_SNAPSHOT_V1","capturedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"macSenderAbsent":True,"capturedAfterBootout":True,"macBootoutReadbackSha256":"d"*64,"transportReceiptSha256":"e"*64,"agentState":s}; open(sys.argv[1],"w").write(json.dumps(w)+"\n")' "$root/final-snapshot.json"
chmod 0600 "$root/final-snapshot.json"
python3 -I "$tools" final-reconcile "$root/final-snapshot.json" "$state"
ln -s "$ops/releases/q137" "$ops/.q137-current-new"; mv -Tf "$ops/.q137-current-new" "$ops/current"
ln -s "$cfg/releases/q137-dry" "$cfg/.q137-current-new"; mv -Tf "$cfg/.q137-current-new" "$cfg/current"
systemctl --user enable --runtime --now "$agent.timer" >/dev/null
printf '{"schema":"Q137_MAC_SENDER_OBSERVATION_V1","observedAt":"%s","macSenders":0,"stdoutSha256":"%064d"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" 0 >"$markers/mac.json"
chmod 0600 "$markers/mac.json"
python3 -I "$tools" sender-readback-create "$markers/readback.json" "$markers/mac.json" --agent-timer "$agent.timer"
python3 -I "$tools" sender-authority-create "$markers/SENDER_AUTHORITY" "$state/agent-state.json" "$markers/readback.json" --mode NO_EGRESS
systemctl --user start "$trigger"
test "$(systemctl --user show "$noegress" -p Result --value)" = success
printf 'FORWARD_NO_EGRESS=PASS\n'
set +e
(
  handoff_recovery() { systemctl --user start "$agent.timer"; }
  trap handoff_recovery EXIT
  trap 'trap - EXIT HUP INT TERM; handoff_recovery; exit 143' HUP INT TERM
  systemctl --user stop "$agent.timer"
  false
)
handoff_rc=$?
set -e
test "$handoff_rc" -ne 0
test "$(systemctl --user is-active "$agent.timer")" = active
printf 'HANDOFF_RECOVERY=PASS\n'

exercise_promotion_abort() {
  abort_suffix=$1; abort_kind=$2
  set +e
  (
    promotion_rollback() {
      set +e
      systemctl --user disable --runtime --now relay-linux.timer trl-registrar-linux.timer >/dev/null 2>&1
      ln -s "$cfg/releases/q137-dry" "$cfg/.q137-dry-rollback"
      mv -Tf "$cfg/.q137-dry-rollback" "$cfg/current"
      python3 -I "$tools" sender-authority-rollback "$markers/SENDER_AUTHORITY" --suffix "$abort_suffix"
      systemctl --user start "$agent.timer"
    }
    trap promotion_rollback EXIT
    trap 'trap - EXIT HUP INT TERM; promotion_rollback; exit 143' HUP INT TERM
    systemctl --user stop "$agent.timer"
    python3 -I "$tools" sender-authority-promote "$markers/SENDER_AUTHORITY" "$state/agent-state.json" \
      "$markers/readback.json" "$markers/Q137_RELEASE_READY" "$cfg/releases/q137-live/rules.json" --suffix "$abort_suffix"
    ln -s "$cfg/releases/q137-live" "$cfg/.q137-live-new"; mv -Tf "$cfg/.q137-live-new" "$cfg/current"
    if test "$abort_kind" = EXIT; then false; fi
    shell_pid=$(python3 -c 'import os; print(os.getppid())')
    kill -TERM "$shell_pid"
  )
  abort_rc=$?
  set -e
  test "$abort_rc" -ne 0
  test "$(readlink "$cfg/current")" = "$cfg/releases/q137-dry"
  test "$(systemctl --user is-active "$agent.timer")" = active
}
exercise_promotion_abort e11111 EXIT
printf 'PROMOTION_EXIT_RECOVERY=PASS\n'
exercise_promotion_abort e22222 SIGNAL
printf 'PROMOTION_SIGNAL_RECOVERY=PASS\n'

systemctl --user stop "$agent.timer"
python3 -I "$tools" sender-authority-promote "$markers/SENDER_AUTHORITY" "$state/agent-state.json" \
  "$markers/readback.json" "$markers/Q137_RELEASE_READY" "$cfg/releases/q137-live/rules.json" --suffix abc123
ln -s "$cfg/releases/q137-live" "$cfg/.q137-live-new"; mv -Tf "$cfg/.q137-live-new" "$cfg/current"
set -a; . "$envfile"; set +a; python3 -I "$guard" --workload
systemctl --user start "$agent.timer"; python3 -I "$guard"
systemctl --user enable --runtime --now relay-linux.timer trl-registrar-linux.timer >/dev/null
printf 'FORWARD_LIVE=PASS\n'
systemctl --user disable --runtime --now relay-linux.timer trl-registrar-linux.timer >/dev/null
ln -s "$cfg/releases/q137-dry" "$cfg/.q137-dry-rollback"; mv -Tf "$cfg/.q137-dry-rollback" "$cfg/current"
python3 -I "$tools" sender-authority-rollback "$markers/SENDER_AUTHORITY" --suffix abc123
systemctl --user start "$agent.timer"
python3 -I "$tools" marker-retire "$markers/SENDER_AUTHORITY" def456
systemctl --user disable --runtime --now "$agent.timer" >/dev/null
test "$(systemctl --user is-enabled "$agent.timer")" = disabled
test "$(systemctl --user is-active "$agent.timer" || true)" = inactive
printf 'ROLLBACK_AGENT_DISABLED=PASS\n'
old_release=$(python3 -I "$tools" pointer-target "$pointer" release)
old_config=$(python3 -I "$tools" pointer-target "$pointer" config)
ln -s "$old_release" "$ops/.q137-rollback-current"; mv -Tf "$ops/.q137-rollback-current" "$ops/current"
ln -s "$old_config" "$cfg/.q137-rollback-current"; mv -Tf "$cfg/.q137-rollback-current" "$cfg/current"
python3 -I "$tools" marker-retire "$markers/Q137_RELEASE_READY" fed789
printf 'ROLLBACK=PASS relative-pointers-restored=yes\n'
prod_after=$( { readlink /opt/kayla-ops/current; readlink /opt/kayla-ops/config/current;
  systemctl --user show kayla-alert-agent.timer -p FragmentPath -p UnitFileState -p ActiveState;
  find /home/kayla/.config/kayla-alerts -maxdepth 1 -printf '%f|%y|%m|%s\n' 2>/dev/null || :; } | sha256sum | awk '{print $1}')
test "$prod_before" = "$prod_after"
printf 'PRODUCTION_AFTER_SHA256=%s\nPRODUCTION_MUTATION=ZERO\nQ137_FULL_REHEARSAL_PASS\n' "$prod_after"
