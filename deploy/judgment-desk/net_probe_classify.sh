# Classifier for the outbound probe of host_evidence.sh (sourced; defines classify_net and classify_udp). Prints one line:
#   PASS                    every AF_INET / AF_INET6 attempt was refused IMMEDIATELY by a local error (EPERM, EACCES, EAFNOSUPPORT), AF_UNIX is available,
#                           and (when the sourcing script has a sandbox runner) a UDP sendto under IPAddressDeny=any returned EPERM
#   FAIL NOT_DENIED_LOCALLY an attempt timed out or ended in any other error: the packet may have left the host, so the deny did not work
#   FAIL CONNECTED          a connection was established
#   FAIL UDP_NOT_DENIED     the UDP sendto under IPAddressDeny=any was SENT: the deny did not work
#   FAIL UNEXPECTED         the output has no recognisable shape
# AQ_CAPPROOF_FIX: IPAddressDeny is a cgroup skb filter that drops packets silently and TCP retransmits the dropped SYN, so a TCP timeout proves nothing
# and EAFNOSUPPORT only proves RestrictAddressFamilies. The deny itself is proven by UDP sendto to TEST-NET-1 returning EPERM at once (the same design as
# deploy/research-queue/cap-proof.sh). The UDP probe runs here, not in host_evidence.sh, so that script (and its pinned sha) stays as it is: it is
# a separate systemd-run WITHOUT RestrictAddressFamilies (with AF_UNIX only, socket() fails before the filter is reached).
NET_UDP_PROBE_PY='import socket,sys,errno
def nm(e): return errno.errorcode.get(e.errno,"E%s"%e.errno)
try: s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
except OSError as e:
    print(nm(e)); sys.exit(0)
try: s.sendto(b"x",("192.0.2.1",9)); print("SENT")
except OSError as e: print(nm(e))'
# last line of the UDP probe under the deny only; overridable (tests). SCOPE comes from host_evidence.sh (--user or --system).
net_udp_probe() { systemd-run "${SCOPE:---user}" --wait --pipe --quiet -p IPAddressDeny=any python3 -c "$NET_UDP_PROBE_PY" 2>&1 | tail -1; }
classify_udp() {
  case "$1" in
    EPERM) echo "PASS";;
    SENT) echo "FAIL UDP_NOT_DENIED";;
    *) echo "FAIL UNEXPECTED";;
  esac
}
_classify_tcp_part() {
  local out="$1"
  case "$out" in
    *CONNECTED*) echo "FAIL CONNECTED"; return;;
    *NOT_DENIED_LOCALLY*) echo "FAIL NOT_DENIED_LOCALLY"; return;;
    "AF_INET LOCAL_REFUSED errno="*" | AF_INET6 LOCAL_REFUSED errno="*" | AF_UNIX allowed") echo "PASS"; return;;
  esac
  echo "FAIL UNEXPECTED"
}
classify_net() {
  local v; v=$(_classify_tcp_part "$1")
  if [ "$v" = PASS ] && declare -F run >/dev/null 2>&1; then v=$(classify_udp "$(net_udp_probe)"); fi
  echo "$v"
}
