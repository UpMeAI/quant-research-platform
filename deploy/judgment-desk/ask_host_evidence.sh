#!/bin/bash
# AG-17 layer 3 host evidence for the ask agent (AGENT_SPEC FREEZE_1 section 8). Runs the ask CLI inside a transient unit with the same sandbox
# directives as qrp-ask.service, against scratch dirs, and records what the sandbox allows and refuses. Installs nothing; --collect leaves no
# unit behind; writes only under <scratch-dir>; deletes nothing. Connects to the gateway socket without sending a request (no model call).
#   ask_host_evidence.sh <repo-checkout> <scratch-dir> [node-binary]
#   SD_SCOPE=--system (as root, the Owner; the scope qrp-ask.service runs in; never calls sudo) | --user (default; the mount and IP checks are then INCONCLUSIVE:
#   on this host a --user manager does not apply ReadOnlyPaths / ProtectSystem / IPAddressDeny, measured 12-01)
# Exit 0 = every check passed; 1 = a check failed; 2 = no failure, but some checks INCONCLUSIVE (re-run with SD_SCOPE=--system).
set -u
REPO="${1:?repo checkout}"; S="${2:?scratch dir}"; NODE="${3:-/srv/research-lane/tools/node-v23.11.0-linux-x64/bin/node}"
SCOPE="${SD_SCOPE:---user}"
mkdir -p "$S/export" "$S/playbooks" "$S/archive"
SOCK=/run/user/1000/rq-gw.sock
PORT=18799
props=(-p ProtectSystem=strict -p "ReadOnlyPaths=$S/export $S/playbooks" -p "ReadWritePaths=$S/archive" -p ProtectHome=tmpfs -p "BindPaths=$SOCK"
       -p PrivateTmp=yes -p NoNewPrivileges=yes -p "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6"
       -p IPAddressDeny=any -p IPAddressAllow=localhost -p LockPersonality=yes -p RestrictNamespaces=yes -p UMask=0077)
envs=(-E "JD_EXPORT_DIR=$S/export" -E "JD_PLAYBOOK_STATE_DIR=$S/playbooks" -E "JD_ARCHIVE_DIR=$S/archive" -E "JD_GATEWAY_SOCKET=$SOCK" -E TZ=Asia/Shanghai)
if [ "$SCOPE" = --system ]; then
  [ "$(id -u)" = 0 ] || { echo "SD_SCOPE=--system must be run as root (this script never calls sudo)" >&2; exit 3; }
  props+=(-p CapabilityBoundingSet= -p User=kayla -p Group=kayla); RUN=(systemd-run --system)
else RUN=(systemd-run --user); fi
run() { "${RUN[@]}" --wait --collect --quiet --pipe --expand-environment=no "${props[@]}" "${envs[@]}" "$@"; }
FAIL=0; INC=0
say() { printf '%s %s\n' "$(TZ=Asia/Shanghai date +%FT%T+08:00)" "$*"; }
check() { # name, observed, expected, 1 = a --user run cannot prove it (mount / IP directives)
  if [ "$2" = "$3" ]; then say "PASS $1 ($2)"; elif [ "$4" = 1 ] && [ "$SCOPE" != --system ]; then say "INCONCLUSIVE $1 (observed $2; the --user manager does not apply it)"; INC=1; else say "FAIL $1 (observed $2, expected $3)"; FAIL=1; fi
}
probe=$(cat <<'JS'
const fs = require('fs'); const net = require('net'); const path = require('path');
const out = {};
const tryWrite = (d) => { try { fs.writeFileSync(path.join(d, '.probe_' + process.pid), 'x', { flag: 'wx' }); return 'WRITTEN'; } catch (e) { return 'REFUSED_' + e.code; } };
out.exportWrite = tryWrite(process.env.JD_EXPORT_DIR);
out.playbooksWrite = tryWrite(process.env.JD_PLAYBOOK_STATE_DIR);
out.archiveWrite = tryWrite(process.env.JD_ARCHIVE_DIR);
out.otherWrite = tryWrite('/srv');
out.homeVisible = String(fs.existsSync('/home/kayla/.config'));
const step = (fn) => new Promise((res) => fn(res));
(async () => {
  out.gatewaySocket = await step((res) => { const c = net.connect(process.env.JD_GATEWAY_SOCKET); c.on('connect', () => { c.destroy(); res('CONNECTED'); }); c.on('error', (e) => res('ERROR_' + e.code)); });
  out.udpOut = await step((res) => { const s = require('dgram').createSocket('udp4'); s.send('x', 9, '192.0.2.1', (e) => { s.close(); res(e ? 'REFUSED_' + e.code : 'SENT'); }); });
  out.loopback = await step((res) => { const srv = net.createServer((c) => c.end()); srv.listen(0, '127.0.0.1', () => { const c = net.connect(srv.address().port, '127.0.0.1'); c.on('connect', () => { c.destroy(); srv.close(); res('CONNECTED'); }); c.on('error', (e) => { srv.close(); res('ERROR_' + e.code); }); }); });
  process.stdout.write('PROBE ' + JSON.stringify(out) + '\n');
})();
JS
)
say "scope $SCOPE; systemd $(systemctl --version | head -1); repo $REPO; scratch $S"
P=$(run "$NODE" -e "$probe" | sed -n 's/^PROBE //p')
say "probe $P"
j() { printf '%s' "$P" | jq -r ".$1"; }
check export_dir_write_refused "$(j exportWrite)" REFUSED_EROFS 1
check playbooks_dir_write_refused "$(j playbooksWrite)" REFUSED_EROFS 1
check archive_dir_write_allowed "$(j archiveWrite)" WRITTEN 0
check other_path_write_refused "$(j otherWrite | cut -c1-8)" REFUSED_ 0
check home_hidden "$(j homeVisible)" false 1
check gateway_socket_reachable "$(j gatewaySocket)" CONNECTED 0
check outbound_udp_denied "$(j udpOut)" REFUSED_EPERM 1
check loopback_allowed "$(j loopback)" CONNECTED 0
OFF=$(run /bin/bash -c "
  env -u PWD -u OLDPWD -u SHLVL -u _ '$NODE' '$REPO/services/judgment-desk/ask/cli.js' serve --port $PORT --config '$REPO/config/ask_agent.v1.json' & pid=\$!
  for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.5; curl -s -o /dev/null http://127.0.0.1:$PORT/ && break; done
  curl -s -H 'Content-Type: application/json' --data-binary '{\"sessionId\":\"evidence\",\"question\":\"现在 A 股什么状态\"}' http://127.0.0.1:$PORT/ask
  kill \$pid 2>/dev/null" 2>&1 | tail -1)
check serve_off_reply_in_sandbox "$OFF" '{"status":"OFF"}' 1
KEYRUN=$(run -E DEEPSEEK_API_KEY=synthetic-not-a-key "$NODE" "$REPO/services/judgment-desk/ask/cli.js" ask --question x --config "$REPO/config/ask_agent.v1.json" 2>&1 | tail -1)
check start_refused_with_model_key "$(printf '%s' "$KEYRUN" | cut -c1-16)" JD_FORBIDDEN_ENV 0
check archive_records_after_off "$(find "$S/archive" -type f -name '*.json' | wc -l)" 0 0
[ $FAIL = 1 ] && { say "RESULT FAIL"; exit 1; }
[ $INC = 1 ] && { say "RESULT INCONCLUSIVE (re-run with SD_SCOPE=--system)"; exit 2; }
say "RESULT PASS"; exit 0
