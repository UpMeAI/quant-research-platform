# Classifier for the outbound probe of host_evidence.sh (sourced; defines classify_net only). Prints one line:
#   PASS                    every AF_INET / AF_INET6 attempt was refused IMMEDIATELY by a local error (EPERM, EACCES, EAFNOSUPPORT) and AF_UNIX is available
#   FAIL NOT_DENIED_LOCALLY an attempt timed out or ended in any other error: the packet may have left the host, so the deny did not work
#   FAIL CONNECTED          a connection was established
#   FAIL UNEXPECTED         the output has no recognisable shape
classify_net() {
  local out="$1"
  case "$out" in
    *CONNECTED*) echo "FAIL CONNECTED"; return;;
    *NOT_DENIED_LOCALLY*) echo "FAIL NOT_DENIED_LOCALLY"; return;;
    "AF_INET LOCAL_REFUSED errno="*" | AF_INET6 LOCAL_REFUSED errno="*" | AF_UNIX allowed") echo "PASS"; return;;
  esac
  echo "FAIL UNEXPECTED"
}
