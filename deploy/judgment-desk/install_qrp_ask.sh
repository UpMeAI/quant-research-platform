#!/bin/bash
# Install + readback of the M15 ask agent, OFF (AGENT_SPEC FREEZE_1 section 7). For ops-coord. Run on the Linux research host as kayla;
# the unit is a SYSTEM unit (User=kayla), so the unit steps use sudo (the sandbox needs the system manager; see the unit header).
#   install_qrp_ask.sh <qrp-git-dir> <merged-full-sha> [--check]
# --check prints what would happen and changes nothing.
# It installs with askEnabled=false and refuses an installed config that says otherwise. It deletes nothing;
# an existing code dir for the same sha is reused, an existing installed config or unit is moved aside with a timestamp before the new copy.
# Deploy window: nothing deploys between 12-04 18:00 CST and ops-coord's V6 first-day pass on 12-05; this script refuses inside that window
# unless QRP_ASK_WINDOW_OVERRIDE=<ops-coord ruling id> is set.
set -euo pipefail
GIT_DIR_IN="${1:?qrp git dir}"; SHA="${2:?merged full sha}"; MODE="${3:-install}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "sha must be 40 hex" >&2; exit 2; }
ROOT=/srv/research-lane2/qrp-ask
UNIT_DIR=/etc/systemd/system
NODE=/srv/research-lane/tools/node-v23.11.0-linux-x64/bin/node
PORT=18765
TS=$(TZ=Asia/Shanghai date +%Y%m%dT%H%M%S)
say() { echo "[qrp-ask install $TS] $*"; }

now=$(TZ=Asia/Shanghai date +%Y%m%d%H%M)
if [ "$now" -ge 202612041800 ] && [ -z "${QRP_ASK_WINDOW_OVERRIDE:-}" ] && [ ! -f "$ROOT/V6_FIRST_DAY_PASSED" ]; then
  echo "refused: inside the #73 no-deploy window (12-04 18:00 until ops-coord's V6 first-day pass; mark the pass with $ROOT/V6_FIRST_DAY_PASSED or set QRP_ASK_WINDOW_OVERRIDE)" >&2; exit 5
fi
avail=$(df -B1 --output=avail /srv/research-lane2 | tail -1 | tr -d ' ')
[ "$avail" -gt 10000000000 ] || { echo "refused: less than 10 GB free on /srv/research-lane2" >&2; exit 6; }
git -C "$GIT_DIR_IN" cat-file -e "$SHA^{commit}" || { echo "sha $SHA not in $GIT_DIR_IN" >&2; exit 2; }

if [ "$MODE" = "--check" ]; then
  say "CHECK: would extract $SHA to $ROOT/code/$SHA, point $ROOT/code/current at it, copy config/ask_agent.v1.json (askEnabled=false) to $ROOT/config/,"
  say "CHECK: create $ROOT/{export,playbooks,archive}, sudo-install deploy/judgment-desk/qrp-ask.service to $UNIT_DIR, enable --now, and read back (the sandbox props, an OFF loopback reply, 0 archive records)"
  exit 0
fi

mkdir -p "$ROOT/code" "$ROOT/config" "$ROOT/export" "$ROOT/playbooks" "$ROOT/archive" "$ROOT/readback"
if [ ! -d "$ROOT/code/$SHA" ]; then
  mkdir "$ROOT/code/$SHA.partial-$TS"
  git -C "$GIT_DIR_IN" archive "$SHA" | tar -x -C "$ROOT/code/$SHA.partial-$TS"
  mv "$ROOT/code/$SHA.partial-$TS" "$ROOT/code/$SHA"
  chmod -R a-w "$ROOT/code/$SHA"
fi
ln -sfn "$SHA" "$ROOT/code/current"

src_cfg="$ROOT/code/$SHA/config/ask_agent.v1.json"
[ "$(jq -r '.askEnabled' "$src_cfg")" = "false" ] || { echo "refused: the config at $SHA is not askEnabled=false" >&2; exit 7; }
[ -e "$ROOT/config/ask_agent.v1.json" ] && mv "$ROOT/config/ask_agent.v1.json" "$ROOT/config/ask_agent.v1.json.aside-$TS"
install -m 0444 "$src_cfg" "$ROOT/config/ask_agent.v1.json"

[ -e "$UNIT_DIR/qrp-ask.service" ] && sudo mv "$UNIT_DIR/qrp-ask.service" "$ROOT/readback/qrp-ask.service.aside-$TS"
sudo install -o root -g root -m 0644 "$ROOT/code/$SHA/deploy/judgment-desk/qrp-ask.service" "$UNIT_DIR/qrp-ask.service"
install -m 0755 "$ROOT/code/$SHA/deploy/judgment-desk/qrp-ask" "$ROOT/qrp-ask"
sudo systemctl daemon-reload
sudo systemctl enable --now qrp-ask.service
sleep 3

# ---- readback ----
RB="$ROOT/readback/install-$TS.json"
active=$(systemctl show qrp-ask.service -p ActiveState --value)
props=$(systemctl show qrp-ask.service -p ExecStart -p ReadOnlyPaths -p ReadWritePaths -p ProtectSystem -p IPAddressDeny -p IPAddressAllow -p RestrictAddressFamilies -p NoNewPrivileges | tr '\n' ' ')
reply=$(printf '{"sessionId":"install-readback","question":"现在 A 股什么状态"}' | curl -sS --max-time 10 -H 'Content-Type: application/json' --data-binary @- "http://127.0.0.1:$PORT/ask" || echo CURL_FAILED)
cfg_enabled=$(jq -r '.askEnabled' "$ROOT/config/ask_agent.v1.json")
archive_files=$(find "$ROOT/archive" -type f | wc -l)
jq -n --arg ts "$TS" --arg sha "$SHA" --arg active "$active" --arg props "$props" --arg reply "$reply" --arg cfg "$cfg_enabled" --arg arch "$archive_files" \
  --arg unit_sha "$(sha256sum "$UNIT_DIR/qrp-ask.service" | cut -c1-64)" --arg cfg_sha "$(sha256sum "$ROOT/config/ask_agent.v1.json" | cut -c1-64)" \
  --arg prompt_sha "$(cd "$ROOT/code/current" && "$NODE" -e "process.stdout.write(require('./services/judgment-desk/ask/prompt').askPromptSha256())")" \
  '{schema:"QRP_ASK_INSTALL_READBACK_V1", at:$ts, codeSha:$sha, activeState:$active, unitProps:$props, offReply:$reply, askEnabled:$cfg, archiveFiles:($arch|tonumber), unitSha256:$unit_sha, configSha256:$cfg_sha, askPromptSha256:$prompt_sha}' > "$RB"
cat "$RB"
ok=1
[ "$active" = active ] || { echo "READBACK FAIL: unit not active ($active)" >&2; ok=0; }
[ "$cfg_enabled" = false ] || { echo "READBACK FAIL: askEnabled is not false" >&2; ok=0; }
[ "$reply" = '{"status":"OFF"}' ] || { echo "READBACK FAIL: the loopback ask did not answer OFF: $reply" >&2; ok=0; }
[ "$archive_files" = 0 ] || { echo "READBACK FAIL: OFF wrote $archive_files archive file(s)" >&2; ok=0; }
[ $ok = 1 ] && say "INSTALLED_OFF readback=$RB" || { say "READBACK_FAILED readback=$RB (unit left as installed; stop it with: sudo systemctl disable --now qrp-ask.service)"; exit 8; }
