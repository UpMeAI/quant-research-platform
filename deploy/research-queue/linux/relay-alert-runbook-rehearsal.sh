#!/bin/sh
# R5 rehearsal: executes the runbook's own sh blocks (extracted from
# relay-alert-runbook.md, never re-typed) against production unit bytes in the
# Linux user manager. Only these explicit remaps are applied:
#   * absolute production paths /opt/kayla-ops, /home/kayla, /srv/research-lane
#     and %h/%E move under PATH_PREFIX; %S/kayla-alerts moves to the replica's
#     canonical state tree (the same tree ALERTS_STATE names);
#   * the NO_EGRESS StateDirectory keeps REAL %S semantics under a rehearsal
#     name (StateDirectory= and every %h/.local/state/kayla-alerts-q137-no-egress
#     path are renamed together) and is removed by `systemctl --user clean`;
#   * canonical agent/observer unit names get a rehearsal tag; `sudo ` is
#     dropped; enable/disable become --runtime (no ~/.config symlinks), so the
#     exact readback "enabled" becomes "enabled-runtime";
#   * transport-health runs the real command under RestrictAddressFamilies=
#     AF_UNIX (it can never reach Feishu) and its PASS/FAIL is injected.
# Rehearsal-only drop-ins add RestrictAddressFamilies=AF_UNIX to the canonical
# agent and workload services; observer timers drive marker-touching stand-ins.
set -eu
release=${1:?usage: relay-alert-runbook-rehearsal.sh SUCCESSOR_RELEASE SCRATCH_ROOT}
root=${2:?usage: relay-alert-runbook-rehearsal.sh SUCCESSOR_RELEASE SCRATCH_ROOT}
case "$root" in /srv/research-lane/scratch/q137-rehearsal.*) ;; *) echo BAD_SCRATCH_ROOT >&2; exit 2;; esac
test -f "$release/MANIFEST.json"; test ! -e "$root"
runbook=$release/RUNBOOK.md
V13_RELEASE=/opt/kayla-ops/releases/release-v13-e2e4691ee19c
V13_CONFIG=/opt/kayla-ops/config/releases/config-bootstrap-v13-e2e4691ee19c
PREFIX=$root/replica
home=$PREFIX/home/kayla; ops=$PREFIX/opt/kayla-ops; cfg=$ops/config
state=$home/.local/state/kayla-alerts; markers=$home/.config/kayla-alerts
runtime_dir=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; unit_dir=$runtime_dir/systemd/user
real_state_home=${XDG_STATE_HOME:-$HOME/.local/state}
test "$real_state_home" = /home/kayla/.local/state
tag=$$; agent=q137-rehearsal-agent-$tag
obs_checks=q137-rehearsal-checks-$tag; obs_probe=q137-rehearsal-probe-$tag
ne_name=kayla-alerts-q137-no-egress-r$tag; ne_dir=$real_state_home/$ne_name
checks=kayla-q137-alert-checks.service; noegress=kayla-q137-alert-agent-no-egress.service
trigger=relay-alert@phase3-no-egress.service
all_units="$checks $noegress $trigger relay-linux.service relay-linux.timer trl-registrar-linux.service trl-registrar-linux.timer $agent.service $agent.timer $obs_checks.service $obs_checks.timer $obs_probe.service $obs_probe.timer"
cleanup() {
  rc=$?; trap - EXIT HUP INT TERM
  systemctl --user disable --runtime --now relay-linux.timer trl-registrar-linux.timer \
    "$agent.timer" "$obs_checks.timer" "$obs_probe.timer" 2>/dev/null || :
  systemctl --user stop $all_units 2>/dev/null || :
  systemctl --user reset-failed $all_units 2>/dev/null || :
  if test -e "$ne_dir"; then systemctl --user clean --what=state "$noegress" 2>/dev/null || :; fi
  for unit in $all_units; do rm -f "$unit_dir/$unit"; done
  rm -f "$unit_dir/relay-alert@.service"
  for unit in "$agent.service" relay-linux.service trl-registrar-linux.service; do
    rm -f "$unit_dir/$unit.d/q137-rehearsal.conf"; rmdir "$unit_dir/$unit.d" 2>/dev/null || :
  done
  systemctl --user daemon-reload 2>/dev/null || :; exit "$rc"
}
trap cleanup EXIT HUP INT TERM

prod_digest() {
  { readlink /opt/kayla-ops/current || :; readlink /opt/kayla-ops/config/current || :
    systemctl --user show kayla-alert-agent.timer kayla-alert-checks.timer kayla-five-machine-probe.timer \
      -p FragmentPath -p UnitFileState -p ActiveState || :
    find /home/kayla/.config/kayla-alerts -maxdepth 1 -printf '%f|%y|%m|%s\n' 2>/dev/null | sort || :
    find /home/kayla/.config/systemd/user -maxdepth 2 -printf '%P|%y|%l\n' 2>/dev/null | sort || :
    find /home/kayla/.local/state -maxdepth 1 -printf '%f|%y|%m\n' 2>/dev/null | sort || :
    find /home/kayla/.local/state/kayla-alerts /home/kayla/.local/state/kayla-alerts-q137-no-egress \
      -printf '%P|%y|%m|%s\n' 2>/dev/null | sort || :
  } | sha256sum | awk '{print $1}'
}
real_ne_state() { if test -e /home/kayla/.local/state/kayla-alerts-q137-no-egress; then echo present; else echo absent; fi; }
prod_before=$(prod_digest)
printf 'REHEARSAL_ROOT=%s\nPATH_PREFIX=%s\nPRODUCTION_BEFORE_SHA256=%s\n' "$root" "$PREFIX" "$prod_before"
printf 'REAL_NO_EGRESS_STATE_DIR_BEFORE=%s\n' "$(real_ne_state)"
test ! -e "$ne_dir"
test ! -e /home/kayla/.config/ops-alerts/feishu.env
for unit in $all_units; do
  test -z "$(systemctl --user show "$unit" -p FragmentPath --value 2>/dev/null || :)"
done

# --- Replica of the real V13 host layout (Phase-1 state) -----------------
mkdir -p "$ops/releases/v13" "$cfg/releases/v13" "$state/checks" "$markers" \
  "$home/.config/ops-alerts" "$home/.config/research-queue" "$unit_dir" "$root/blocks" \
  "$PREFIX/srv/research-lane/ops-logs/kayla-alerts" \
  "$PREFIX/srv/research-lane/ops-logs/research-queue-relay" \
  "$PREFIX/srv/research-lane/research-queue" "$PREFIX/srv/research-lane/qrp/var"
cp -a "$V13_RELEASE"/. "$ops/releases/v13"/
cp -a "$V13_CONFIG"/. "$cfg/releases/v13"/
chmod -R u+w "$ops/releases/v13" "$cfg/releases/v13"
ln -s releases/v13 "$ops/current"; ln -s releases/v13 "$cfg/current"
# Runbook "Install": the reviewed successor and its two configs.
RELEASE=$ops/releases/q137; CONFIG_DRY=$cfg/releases/q137-dry; CONFIG_LIVE=$cfg/releases/q137-live
mkdir "$RELEASE" "$CONFIG_DRY" "$CONFIG_LIVE"
cp -a "$release"/. "$RELEASE"/
cp "$RELEASE/config/rules.json" "$CONFIG_DRY/rules.json"
cp "$RELEASE/config-live/rules.json" "$CONFIG_LIVE/rules.json"
tools=$RELEASE/tools/q137_runtime_tools.py
remap_unit() {  # absolute paths first: a replacement is never re-matched later
  sed -e "s|/srv/research-lane|$PREFIX/srv/research-lane|g" \
      -e "s|/opt/kayla-ops|$ops|g" -e "s|/home/kayla|$home|g" \
      -e "s|%S/kayla-alerts|$home/.local/state/kayla-alerts|g" \
      -e "s|^StateDirectory=kayla-alerts-q137-no-egress\$|StateDirectory=$ne_name|" \
      -e "s|%h/.local/state/kayla-alerts-q137-no-egress|%S/$ne_name|g" \
      -e "s|%h|$home|g" -e "s|%E|$home/.config|g" "$1" >"$2"
}
remap_unit "$RELEASE/systemd/$checks" "$unit_dir/$checks"
remap_unit "$RELEASE/systemd/$noegress" "$unit_dir/$noegress"
remap_unit "$RELEASE/systemd/relay-alert@.service" "$unit_dir/relay-alert@.service"
for unit in relay-linux.service relay-linux.timer trl-registrar-linux.service trl-registrar-linux.timer; do
  remap_unit "$RELEASE/q137-units/$unit" "$unit_dir/$unit"
done
remap_unit "$V13_RELEASE/alerts/systemd/kayla-alert-agent.service" "$unit_dir/$agent.service"
sed -e "s|Unit=kayla-alert-agent.service|Unit=$agent.service|" \
  "$V13_RELEASE/alerts/systemd/kayla-alert-agent.timer" >"$unit_dir/$agent.timer"
# Observers: real timer bytes; the stand-in services only record that the
# runbook's recovery restarted them (the real checks/probe reach other hosts).
sed -e "s|Unit=kayla-alert-checks.service|Unit=$obs_checks.service|" \
  "$V13_RELEASE/alerts/systemd/kayla-alert-checks.timer" >"$unit_dir/$obs_checks.timer"
sed -e "s|Unit=kayla-five-machine-probe.service|Unit=$obs_probe.service|" \
  "$V13_RELEASE/alerts/systemd/kayla-five-machine-probe.timer" >"$unit_dir/$obs_probe.timer"
printf '[Service]\nType=oneshot\nExecStart=/usr/bin/touch %s\n' "$root/observer-checks.ran" >"$unit_dir/$obs_checks.service"
printf '[Service]\nType=oneshot\nExecStart=/usr/bin/touch %s\n' "$root/observer-probe.ran" >"$unit_dir/$obs_probe.service"
for unit in "$agent.service" relay-linux.service trl-registrar-linux.service; do
  mkdir -p "$unit_dir/$unit.d"
  printf '[Service]\nRestrictAddressFamilies=AF_UNIX\n' >"$unit_dir/$unit.d/q137-rehearsal.conf"
done
grep -q "^Environment=ALERTS_FEISHU_ENV=$home/.config/ops-alerts/feishu.env\$" "$unit_dir/$agent.service"
grep -q "^StateDirectory=$ne_name\$" "$unit_dir/$noegress"
grep -q "^ReadWritePaths=$home/.local/state/kayla-alerts\$" "$unit_dir/$checks"
if grep -Eq '%S/kayla-alerts-q137-no-egress$|(^|[= ])/home/kayla' "$unit_dir/$noegress" "$unit_dir/$checks"; then
  echo UNREMAPPED_PRODUCTION_PATH >&2; exit 1
fi
printf '%s\n' "MAIN_MAC_SSH_TARGET=rehearsal.invalid" "MAIN_MAC_SSH_KEY=$root/no-key" \
  "QRP_DATA_DIR=$PREFIX/srv/research-lane/qrp/var" >"$markers/runner.env"
chmod 0600 "$markers/runner.env"
python3 -I "$tools" runner-ready-create "$markers/RUNNER_READY" "$ops/releases/v13" "$cfg/releases/v13"
# Test-only credential file at a path the agent never reads.
FEISHU_ENV=$root/rehearsal-feishu.env
printf '%s\n' "FEISHU_ALERT_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/q137-rehearsal-not-a-token" \
  "FEISHU_ALERT_SIGN_SECRET=q137-rehearsal-not-a-secret" >"$FEISHU_ENV"
chmod 0600 "$FEISHU_ENV"
git init -q "$root/qrp"
git -C "$root/qrp" -c user.name=q137-rehearsal -c user.email=rehearsal@invalid commit -q --allow-empty -m rehearsal
systemctl --user daemon-reload
for unit in $all_units; do
  fragment=$(systemctl --user show "$unit" -p FragmentPath --value)
  case "$fragment" in "$unit_dir"/*) ;; *) echo "BAD_FRAGMENT:$unit:$fragment" >&2; exit 1;; esac
  printf 'UNIT=%s FragmentPath=%s\n' "$unit" "$fragment"
done
systemctl --user start "$obs_checks.timer" "$obs_probe.timer"

# --- Runbook text execution helpers ---------------------------------------
runbook_block() {  # HEADING [INDEX] -> the INDEX-th ```sh block under HEADING
  awk -v h="$1" -v n="${2:-1}" '
    index($0, h) == 1 { f = 1; next }
    f && /^## / { exit }
    f && /^```sh$/ { c++; if (c == n) { p = 1 }; next }
    p && /^```$/ { exit }
    p { print }' "$runbook"
}
remap_text() {
  sed -e 's|sudo ||g' -e "s|/opt/kayla-ops|$ops|g" -e "s|/home/kayla|$home|g" \
      -e "s|kayla-alert-agent\\.|$agent.|g" -e "s|kayla-alert-checks\\.|$obs_checks.|g" \
      -e "s|kayla-five-machine-probe\\.|$obs_probe.|g" \
      -e 's|enable --now|enable --runtime --now|g' -e 's|disable --now|disable --runtime --now|g' \
      -e 's|)" = enabled$|)" = enabled-runtime|' \
      -e 's|python3 -I "$RELEASE/tools/q137_runtime_tools.py" transport-health|rehearsal_transport_health|'
}
helpers='rehearsal_transport_health() {
  out=$(systemd-run --user --wait --pipe --quiet -p RestrictAddressFamilies=AF_UNIX \
    -p NoNewPrivileges=true /usr/bin/python3 -I "$RELEASE/tools/q137_runtime_tools.py" \
    transport-health "$1" 2>&1) && rc=0 || rc=$?
  if test "$rc" = 0 || test "$out" != "ValueError:TRANSPORT_UNREACHABLE"; then
    echo "REHEARSAL_TRANSPORT_UNEXPECTED:$rc" >&2; return 2
  fi
  return "$REHEARSAL_TRANSPORT_RC"
}
rehearsal_seed_delivery() {
  printf "{\"at\":\"%s\",\"mode\":\"live\",\"kind\":\"incident\",\"level\":\"P1\",\"keys\":[\"rehearsal\"],\"ok\":%s,\"transport\":\"direct\",\"error\":null,\"text\":\"rehearsal\"}\n" \
    "$(date -u +%Y-%m-%dT%H:%M:%S+00:00)" "$REHEARSAL_DELIVERY_OK" >>"$FINAL_STATE/messages.jsonl"
}'
# build NAME PART... ; PART is "@HEADING[^INDEX]", "+INJECT_AFTER_REGEX|COMMAND" or "!SHELL_LINE"
build() {
  out=$root/blocks/$1.sh; shift
  printf '%s\n' "$helpers" >"$out"
  inject_re=; inject_cmd=
  for part in "$@"; do
    case "$part" in
      +*) inject_re=${part#+}; inject_cmd=${inject_re#*|}; inject_re=${inject_re%%|*} ;;
      !*) printf '%s\n' "${part#!}" >>"$out" ;;
      @*) spec=${part#@}; heading=${spec%^*}; index=1
          case "$spec" in *^*) index=${spec##*^} ;; esac
          text=$(runbook_block "$heading" "$index")
          test -n "$text"
          if test -n "$inject_re"; then
            printf '%s\n' "$text" | grep -q -- "$inject_re"
            text=$(printf '%s\n' "$text" | awk -v r="$inject_re" -v c="$inject_cmd" '{ print } !d && index($0, r) { print c; d = 1 }')
          fi
          printf '%s\n' "$text" | remap_text >>"$out"; inject_re= ;;
    esac
  done
  printf '%s\n' "$out"
}
run_block() {  # SCRIPT -> rc; transcript in SCRIPT.log
  set +e
  ( export RELEASE CONFIG_DRY CONFIG_LIVE POINTER_STATE FINAL_STATE FINAL_STATE_SNAPSHOT \
      Q137_READY AUTH ENV FEISHU_ENV READBACK MAC_SENDER_OBSERVATION LIVE_MAC_SENDER_OBSERVATION \
      USER_UNIT_DIR MANIFEST_SHA DRY_CONFIG_SHA LIVE_CONFIG_SHA QRP_ROOT QRP_HEAD \
      REHEARSAL_TRANSPORT_RC REHEARSAL_DELIVERY_OK
    exec sh -eu "$1" ) >"$1.log" 2>&1
  block_rc=$?
  set -e
}
snapshot() {
  FINAL_STATE_SNAPSHOT=$root/final-snapshot-$1.json
  python3 -c 'import json,sys,datetime; s={"schema":"ALERT_AGENT_STATE_V1","incidents":{},"held":{},"history":[],"lastAlertAt":{},"knownFailures":{},"runs":0,"sourceAt":{}}; w={"schema":"Q137_FINAL_STATE_SNAPSHOT_V1","capturedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"macSenderAbsent":True,"capturedAfterBootout":True,"macBootoutReadbackSha256":"d"*64,"transportReceiptSha256":"e"*64,"agentState":s}; open(sys.argv[1],"w").write(json.dumps(w)+"\n")' "$FINAL_STATE_SNAPSHOT"
  chmod 0600 "$FINAL_STATE_SNAPSHOT"
}
mac_observation() {
  printf '{"schema":"Q137_MAC_SENDER_OBSERVATION_V1","observedAt":"%s","macSenders":0,"stdoutSha256":"%064d"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" 0 >"$1"
  chmod 0600 "$1"
}
wait_agent_idle() {  # no canonical agent invocation in flight (runbook precondition)
  i=0
  while :; do
    s=$(systemctl --user is-active "$agent.service" || :)
    case "$s" in inactive|failed) break ;; esac
    i=$((i + 1)); test "$i" -lt 120; sleep 1
  done
  # Also clears the timer's start-rate counter (the rehearsal restarts it often).
  systemctl --user reset-failed "$agent.service" "$agent.timer" 2>/dev/null || :
}
quiesce_agent() { systemctl --user stop "$agent.timer"; wait_agent_idle; }
expect() { if test "$1" != "$2"; then echo "EXPECT_FAILED:$3:$1!=$2" >&2; cat "$4.log" >&2; exit 1; fi; }
POINTER_STATE=$markers/Q137_POINTER_STATE; Q137_READY=$markers/Q137_RELEASE_READY
AUTH=$markers/SENDER_AUTHORITY; ENV=$markers/q137-alert-release.env
USER_UNIT_DIR=$unit_dir; QRP_ROOT=$root/qrp; QRP_HEAD=$(git -C "$QRP_ROOT" rev-parse HEAD)
MANIFEST_SHA=$(sha256sum "$RELEASE/MANIFEST.json" | awk '{print $1}')
DRY_CONFIG_SHA=$(sha256sum "$CONFIG_DRY/rules.json" | awk '{print $1}')
LIVE_CONFIG_SHA=$(sha256sum "$CONFIG_LIVE/rules.json" | awk '{print $1}')
FINAL_STATE=$state; FINAL_STATE_SNAPSHOT=; READBACK=; MAC_SENDER_OBSERVATION=
LIVE_MAC_SENDER_OBSERVATION=; REHEARSAL_TRANSPORT_RC=1; REHEARSAL_DELIVERY_OK=false
# The switch time is never exported: blocks read the handoff's create-only marker.
switch_marker=$markers/Q137_SWITCH_AT
# The executed blocks must still carry every command the R4 rehearsal re-typed.
for command in pointer-state-create create-env audit-runtime final-reconcile \
    release-marker-create sender-readback-create sender-authority-create \
    sender-authority-promote sender-authority-rollback marker-retire --workload delivery-readback; do
  grep -q -- "$command" "$runbook"
done

# --- Runbook: pointer state, real create-env, audit-runtime, verify -------
script=$(build pointers "@## Bound inputs and staging^3")
run_block "$script"; expect "$block_rc" 0 POINTERS_ENV_AUDIT "$script"
grep -q '^Q137_RUNTIME_IDENTITY_OK$' "$script.log"
# Path remap of the create-env output, same rule as the units.
sed -e "s|=/opt/kayla-ops/|=$ops/|" -e "s|=/home/kayla/|=$home/|" -e "s|=kayla-alert-agent\\.|=$agent.|" \
  "$ENV" >"$root/env.remapped"
cat "$root/env.remapped" >"$ENV"
test "$(stat -c %a "$ENV")" = 600
if grep -q '=/opt/kayla-ops\|=/home/kayla' "$ENV"; then echo ENV_UNREMAPPED >&2; exit 1; fi
printf 'RUNBOOK_POINTERS_CREATE_ENV_AUDIT=PASS\n'

# --- Runbook: Phase 2 preflight (both injected transport outcomes) -------
REHEARSAL_TRANSPORT_RC=0
script=$(build preflight-pass "@## Phase 2 credential and transport preflight")
run_block "$script"; expect "$block_rc" 0 PREFLIGHT_PASS "$script"
REHEARSAL_TRANSPORT_RC=1
script=$(build preflight-fail "@## Phase 2 credential and transport preflight")
run_block "$script"; expect "$block_rc" 1 PREFLIGHT_FAIL "$script"
printf 'RUNBOOK_PREFLIGHT=PASS transport-offline=TRANSPORT_UNREACHABLE\n'

retreat="@## Linux sender retreat and Mac restore"
handoff="@## Serialized Phase 2 handoff"
check_restored_mac_branch() {  # SCRIPT NAME
  grep -q '^Q137_RESTORE_MAC_SENDER_REQUIRED$' "$1.log" || { cat "$1.log" >&2; exit 1; }
  expect "$(systemctl --user is-enabled "$agent.timer" || :)" disabled "$2-enabled" "$1"
  expect "$(systemctl --user is-active "$agent.timer" || :)" inactive "$2-active" "$1"
  expect "$(readlink "$ops/current")" releases/v13 "$2-release" "$1"
  expect "$(readlink "$cfg/current")" releases/v13 "$2-config" "$1"
  test ! -e "$AUTH"; test ! -e "$Q137_READY"; test ! -e "$switch_marker"
  expect "$(systemctl --user is-active "$obs_checks.timer")" active "$2-observers" "$1"
}

# S1: TERM during the handoff (before reconcile) -> the runbook's handoff_recovery.
systemctl --user stop "$obs_checks.timer" "$obs_probe.timer"
rm -f "$root/observer-checks.ran" "$root/observer-probe.ran"
FINAL_STATE=$state; snapshot s1; READBACK=$markers/readback-s1.json
MAC_SENDER_OBSERVATION=$markers/mac-s1.json; mac_observation "$MAC_SENDER_OBSERVATION"
script=$(build handoff-signal "$retreat" '+is-active "kayla-five-machine-probe.service"|kill -TERM $$' "$handoff")
run_block "$script"; expect "$block_rc" 143 HANDOFF_SIGNAL "$script"
expect "$(readlink "$ops/current")" releases/v13 HANDOFF_SIGNAL-release "$script"
expect "$(readlink "$cfg/current")" releases/v13 HANDOFF_SIGNAL-config "$script"
expect "$(systemctl --user is-active "$agent.timer")" active HANDOFF_SIGNAL-agent "$script"
expect "$(systemctl --user is-active "$obs_checks.timer")" active HANDOFF_SIGNAL-checks "$script"
expect "$(systemctl --user is-active "$obs_probe.timer")" active HANDOFF_SIGNAL-probe "$script"
test ! -e "$state/.q137-final-reconcile"
printf 'HANDOFF_SIGNAL_RECOVERY=PASS\nHANDOFF_RECOVERY=PASS runbook-handoff_recovery\n'
# The re-runnable delivery block refuses (exit 2, no Mac restore) without a marker.
test ! -e "$switch_marker"
script=$(build delivery-no-marker "$retreat" "@## Post-switch first natural delivery readback")
run_block "$script"; expect "$block_rc" 2 DELIVERY_NO_MARKER "$script"
grep -q '^Q137_SWITCH_AT_MISSING$' "$script.log"
if grep -q 'Q137_RESTORE_MAC_SENDER_REQUIRED' "$script.log"; then echo WRONG_RESTORE >&2; exit 1; fi
expect "$(systemctl --user is-active "$agent.timer")" active DELIVERY_NO_MARKER-agent "$script"
printf 'DELIVERY_REFUSES_WITHOUT_SWITCH_AT=PASS\n'

# SX: failure after the marker write (enable readback) -> the runbook's
# handoff_recovery retires the marker.
quiesce_agent
FINAL_STATE=$home/.local/state/kayla-alerts-sx; snapshot sx; READBACK=$markers/readback-sx.json
MAC_SENDER_OBSERVATION=$markers/mac-sx.json; mac_observation "$MAC_SENDER_OBSERVATION"
REHEARSAL_TRANSPORT_RC=0
script=$(build handoff-exit-after-marker "$retreat" '+is-active "kayla-alert-agent.timer")" = active|false' "$handoff")
run_block "$script"; expect "$block_rc" 1 HANDOFF_EXIT_AFTER_MARKER "$script"
test ! -e "$switch_marker"
ls "$switch_marker".retired-* >/dev/null
expect "$(readlink "$ops/current")" releases/v13 HANDOFF_EXIT_AFTER_MARKER-release "$script"
expect "$(systemctl --user is-active "$agent.timer")" active HANDOFF_EXIT_AFTER_MARKER-agent "$script"
printf 'HANDOFF_EXIT_AFTER_MARKER_RETIRES_MARKER=PASS\n'
# Re-entry housekeeping (fail-closed create-only state): the trap kept the prior
# Linux sender running; disable it and retire this attempt's release marker.
systemctl --user disable --runtime --now "$agent.timer" >/dev/null 2>&1 || :
wait_agent_idle
python3 -I "$tools" marker-retire "$Q137_READY" "$(printf '%x' "$(date -u +%s)")"

# S2: post-enable credential/transport gate fails -> restore_mac_recovery.
quiesce_agent
FINAL_STATE=$home/.local/state/kayla-alerts-s2; snapshot s2; READBACK=$markers/readback-s2.json
MAC_SENDER_OBSERVATION=$markers/mac-s2.json; mac_observation "$MAC_SENDER_OBSERVATION"
REHEARSAL_TRANSPORT_RC=1
script=$(build handoff-gate-fail "$retreat" "$handoff")
run_block "$script"; expect "$block_rc" 1 HANDOFF_GATE_FAIL "$script"
check_restored_mac_branch "$script" HANDOFF_GATE_FAIL
printf 'HANDOFF_GATE_FAIL_RESTORE_MAC=PASS\n'

# S3: switch succeeds, first natural delivery fails -> restore_mac_recovery.
sleep 1; quiesce_agent
FINAL_STATE=$home/.local/state/kayla-alerts-s3; snapshot s3; READBACK=$markers/readback-s3.json
MAC_SENDER_OBSERVATION=$markers/mac-s3.json; mac_observation "$MAC_SENDER_OBSERVATION"
REHEARSAL_TRANSPORT_RC=0; REHEARSAL_DELIVERY_OK=false
script=$(build delivery-fail "$retreat" "$handoff" "!rehearsal_seed_delivery" \
  "@## Post-switch first natural delivery readback")
run_block "$script"; expect "$block_rc" 1 DELIVERY_FAIL "$script"
grep -q '^ValueError:FIRST_LIVE_DELIVERY_FAILED$' "$script.log"
check_restored_mac_branch "$script" DELIVERY_FAIL
printf 'DELIVERY_FAIL_RESTORE_MAC=PASS\n'

# S4: the real forward handoff into the canonical replica state.
sleep 1; quiesce_agent
FINAL_STATE=$state; snapshot s4; READBACK=$markers/REVIEWED_SENDER_READBACK.json
MAC_SENDER_OBSERVATION=$markers/mac-s4.json; mac_observation "$MAC_SENDER_OBSERVATION"
REHEARSAL_TRANSPORT_RC=0
script=$(build handoff-forward "$retreat" "$handoff")
run_block "$script"; expect "$block_rc" 0 HANDOFF_FORWARD "$script"
expect "$(readlink "$ops/current")" "$RELEASE" HANDOFF_FORWARD-release "$script"
expect "$(readlink "$cfg/current")" "$CONFIG_DRY" HANDOFF_FORWARD-config "$script"
expect "$(systemctl --user is-enabled "$agent.timer")" enabled-runtime HANDOFF_FORWARD-enabled "$script"
grep -q '"mode":"NO_EGRESS"' "$AUTH"
test "$(stat -c %a "$switch_marker")" = 600
printf 'FORWARD_HANDOFF=PASS switch-marker=%s\n' "$(cat "$switch_marker")"
# Without the retreat function the delivery block refuses instead of exit 127.
script=$(build delivery-no-retreat "@## Post-switch first natural delivery readback")
run_block "$script"; expect "$block_rc" 2 DELIVERY_NO_RETREAT "$script"
grep -q '^Q137_RETREAT_FUNCTION_UNDEFINED$' "$script.log"
expect "$(systemctl --user is-enabled "$agent.timer")" enabled-runtime DELIVERY_NO_RETREAT-sender "$script"
printf 'DELIVERY_REFUSES_WITHOUT_RETREAT=PASS\n'
# First-delivery readback outcomes 3 (pending) and 0 (ok) on seeded copies,
# with the switch time read from the handoff's marker by the block itself.
FINAL_STATE=$root/delivery-pending; mkdir -p "$FINAL_STATE"
script=$(build delivery-pending "$retreat" "@## Post-switch first natural delivery readback")
run_block "$script"; expect "$block_rc" 3 DELIVERY_PENDING "$script"
FINAL_STATE=$root/delivery-ok; mkdir -p "$FINAL_STATE"; REHEARSAL_DELIVERY_OK=true
script=$(build delivery-ok "$retreat" "!rehearsal_seed_delivery" "@## Post-switch first natural delivery readback")
run_block "$script"; expect "$block_rc" 0 DELIVERY_OK "$script"
expect "$(systemctl --user is-enabled "$agent.timer")" enabled-runtime DELIVERY_OK-sender "$script"
FINAL_STATE=$state
printf 'FIRST_DELIVERY_READBACK=PASS pending=3 ok=0 failed=restore-mac\n'

# --- Runbook: scoped no-egress chain --------------------------------------
script=$(build no-egress "@## Scoped no-egress chain")
run_block "$script"; expect "$block_rc" 0 NO_EGRESS_CHAIN "$script"
test "$(systemctl --user show "$noegress" -p Result --value)" = success
test -f "$ne_dir/state/agent-state.json"
test ! -L "$ne_dir/state"
printf 'NO_EGRESS_STATE_DIRECTORY=%s (real %%S, StateDirectory=%s)\n' "$ne_dir" "$ne_name"
printf 'FORWARD_NO_EGRESS=PASS\n'
# A second run exchanges the existing private copy (RENAME_EXCHANGE path).
systemctl --user start "$noegress"
test "$(systemctl --user show "$noegress" -p Result --value)" = success
printf 'NO_EGRESS_SECOND_RUN_EXCHANGE=PASS\n'

# --- Sandbox enforcement probe with the loaded unit's own sandbox lines ---
probe_out=$root/enforcement; mkdir -p "$probe_out"
props=$(grep -E '^(NoNewPrivileges|PrivateTmp|ProtectSystem|ProtectHome|RestrictAddressFamilies|StateDirectory|StateDirectoryMode)=' \
  "$unit_dir/$noegress" | sed 's/^/-p /' | tr '\n' ' ')
printf 'ENFORCEMENT_PROBE_PROPERTIES=%s\n' "$props"
since=$(date +%s)
# shellcheck disable=SC2086
systemd-run --user --wait --collect --quiet $props /bin/sh -c "
  if touch '$probe_out/outside-write' 2>/dev/null; then echo SUCCEEDED; else echo FAILED; fi >'$ne_dir/probe-outside'
  if touch '$ne_dir/probe-inside' 2>/dev/null; then echo SUCCEEDED; else echo FAILED; fi >'$ne_dir/probe-inside-result'
  if /usr/bin/python3 -I -c 'import socket; socket.socket(socket.AF_INET)' 2>/dev/null; then echo ALLOWED; else echo DENIED; fi >'$ne_dir/probe-inet'
"
outside=$(cat "$ne_dir/probe-outside"); inside=$(cat "$ne_dir/probe-inside-result"); inet=$(cat "$ne_dir/probe-inet")
printf 'WRITE_OUTSIDE_RW_PATHS=%s\nWRITE_INSIDE_STATE_DIRECTORY=%s\n' "$outside" "$inside"
if test "$outside" = FAILED; then printf 'FS_SANDBOX_ENFORCED=YES\n'; else printf 'FS_SANDBOX_ENFORCED=NO\n'; fi
denials=$(journalctl -k --since "@$since" --no-pager 2>/dev/null | grep -c 'apparmor="DENIED" operation="capable".*profile="unprivileged_userns"' || :)
printf 'APPARMOR_UNPRIVILEGED_USERNS_CAPABLE_DENIALS=%s kernel.apparmor_restrict_unprivileged_userns=%s\n' \
  "$denials" "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo unknown)"
test "$inside" = SUCCEEDED
if test "$inet" != DENIED; then echo INET_SOCKET=ALLOWED >&2; exit 1; fi
printf 'INET_SOCKET=DENIED\n'
systemd-analyze security --user "$noegress" >"$root/analyze-security.txt" 2>&1 || :
grep -E 'ProtectSystem=|ProtectHome=|RestrictAddressFamilies=|PrivateNetwork=|Overall exposure' \
  "$root/analyze-security.txt" | sed 's/^/ANALYZE_SECURITY: /'
printf 'ANALYZE_SECURITY_SHA256=%s\n' "$(sha256sum "$root/analyze-security.txt" | awk '{print $1}')"

# --- Runbook: LIVE promotion (EXIT abort, TERM abort, forward) -----------
promotion="@## Deterministic LIVE promotion and workload enable"
live_switch='mv -Tf /opt/kayla-ops/config/.q137-live-new /opt/kayla-ops/config/current'
live_readback=$markers/REVIEWED_SENDER_READBACK_LIVE.json
promote() {  # NAME EXPECTED_RC [INJECT]
  sleep 2; wait_agent_idle
  LIVE_MAC_SENDER_OBSERVATION=$markers/mac-live-$1.json; mac_observation "$LIVE_MAC_SENDER_OBSERVATION"
  if test -n "${3:-}"; then script=$(build "promotion-$1" "+$live_switch|$3" "$promotion")
  else script=$(build "promotion-$1" "$promotion"); fi
  run_block "$script"; expect "$block_rc" "$2" "PROMOTION_$1" "$script"
  sleep 1
}
promotion_aborted() {
  expect "$(readlink "$cfg/current")" "$CONFIG_DRY" "PROMOTION_$1-config" "$script"
  expect "$(systemctl --user is-active "$agent.timer")" active "PROMOTION_$1-agent" "$script"
  grep -q '"mode":"NO_EGRESS"' "$AUTH"
  mv "$live_readback" "$root/live-readback-$1.json"
}
# Without a first natural delivery OK the promotion block refuses before any
# change (the rehearsal agent has no credential, so it cannot deliver).
sleep 2; wait_agent_idle
LIVE_MAC_SENDER_OBSERVATION=$markers/mac-live-refused.json; mac_observation "$LIVE_MAC_SENDER_OBSERVATION"
script=$(build promotion-refused "$promotion")
run_block "$script"; expect "$block_rc" 1 PROMOTION_REFUSED "$script"
grep -q '^Q137_PROMOTION_REQUIRES_FIRST_DELIVERY_OK$' "$script.log"
test ! -e "$live_readback"
expect "$(readlink "$cfg/current")" "$CONFIG_DRY" PROMOTION_REFUSED-config "$script"
expect "$(systemctl --user is-active "$agent.timer")" active PROMOTION_REFUSED-agent "$script"
grep -q '"mode":"NO_EGRESS"' "$AUTH"
printf 'PROMOTION_REFUSED_WITHOUT_FIRST_DELIVERY=PASS\n'
# Stand-in for the natural first delivery: an ok live row at the marker time,
# placed first so it is the earliest attempt.
{ printf '{"at":"%s","mode":"live","kind":"digest","level":"P3","keys":["rehearsal"],"ok":true,"transport":"direct","error":null,"text":"rehearsal"}\n' \
    "$(sed 's/Z$/+00:00/' "$switch_marker")"; cat "$state/messages.jsonl" 2>/dev/null || :; } >"$root/messages.seeded"
cat "$root/messages.seeded" >"$state/messages.jsonl"
promote exit 1 false; promotion_aborted exit
printf 'PROMOTION_EXIT_RECOVERY=PASS\n'
promote signal 143 'kill -TERM $$'; promotion_aborted signal
printf 'PROMOTION_SIGNAL_RECOVERY=PASS\n'
promote forward 0
expect "$(readlink "$cfg/current")" "$CONFIG_LIVE" PROMOTION_FORWARD-config "$script"
grep -q '"mode":"LIVE"' "$AUTH"
expect "$(systemctl --user is-enabled relay-linux.timer)" enabled-runtime PROMOTION_FORWARD-relay "$script"
expect "$(systemctl --user is-enabled trl-registrar-linux.timer)" enabled-runtime PROMOTION_FORWARD-trl "$script"
printf 'FORWARD_LIVE=PASS\n'

# --- Runbook: rollback ----------------------------------------------------
sleep 2; wait_agent_idle
script=$(build rollback "@## Rollback")
run_block "$script"; expect "$block_rc" 0 ROLLBACK "$script"
expect "$(systemctl --user is-enabled "$agent.timer")" disabled ROLLBACK-enabled "$script"
expect "$(systemctl --user is-active "$agent.timer" || :)" inactive ROLLBACK-active "$script"
printf 'ROLLBACK_AGENT_DISABLED=PASS\n'
expect "$(readlink "$ops/current")" releases/v13 ROLLBACK-release "$script"
expect "$(readlink "$cfg/current")" releases/v13 ROLLBACK-config "$script"
test ! -e "$AUTH"; test ! -e "$Q137_READY"
printf 'ROLLBACK=PASS relative-pointers-restored=yes\n'
test ! -e "$switch_marker"
printf 'ROLLBACK_RETIRES_SWITCH_MARKER=PASS\n'
printf 'RESTORE_MAC_BLOCK=NOT_EXECUTED (Mac-only launchctl; no Mac access in this rehearsal)\n'

# --- Remove the rehearsal StateDirectory through systemd, then digest -----
systemctl --user stop "$noegress" 2>/dev/null || :
systemctl --user clean --what=state "$noegress"
test ! -e "$ne_dir"
printf 'REHEARSAL_STATE_DIRECTORY_CLEANED=%s\n' "$ne_dir"
for f in "$root"/blocks/*.sh; do
  printf 'BLOCK %s sha256=%s\n' "${f##*/}" "$(sha256sum "$f" | awk '{print $1}')"
done
systemctl --user disable --runtime --now relay-linux.timer trl-registrar-linux.timer \
  "$agent.timer" "$obs_checks.timer" "$obs_probe.timer" 2>/dev/null || :
prod_after=$(prod_digest)
printf 'REAL_NO_EGRESS_STATE_DIR_AFTER=%s\n' "$(real_ne_state)"
test "$prod_before" = "$prod_after"
printf 'PRODUCTION_AFTER_SHA256=%s\nPRODUCTION_MUTATION=ZERO\nQ137_FULL_REHEARSAL_PASS\n' "$prod_after"
