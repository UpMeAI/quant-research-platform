#!/bin/bash
# AQ-17H / AQ-17L cap proof (run once at install by ops-coord; prints JSON and exits non-zero on any failure).
# usage: cap-proof.sh HK|LINUX    HK: run 14:00-16:00 CST, 120 s burner. LINUX: safe burner in a 1-CPU / 1 GiB child scope of research.slice.
# HK (AQ_CAPPROOF_FIX, after the 11-30 FAIL): the burner and the memory bomb each run in their OWN child scope under research.slice (quota and
# memory cap at or below the slice's), so the proof can never OOM-kill a sibling such as rq-consumer.service. CPU is the burner scope's own cpu.stat
# delta, the OOM is counted in the child's own memory.events. The network proof is UDP sendto (EPERM) and AF_INET socket() (EAFNOSUPPORT), never a
# TCP timeout: IPAddressDeny drops packets silently and TCP retransmits, so a TCP result is recorded as information only.
set -u
HOST="${1:?HK|LINUX}"; WIN="${CAP_PROOF_WINDOW:-120}"
PYPATH="${PYTHONPATH:-$(dirname "$0")/../../services/research-queue}"
eval_json() { PYTHONPATH="$PYPATH" python3 -c 'import sys,json;from rq import capproof;m=json.load(sys.stdin);e=capproof.evaluate(sys.argv[1],m);print(json.dumps(dict(m,host=sys.argv[1],failures=e)));sys.exit(1 if e else 0)' "$HOST"; }
mem='b=[]
while True: b.append(bytearray(64*2**20))'
if [ "$HOST" = HK ]; then
  CG="${CAP_CGROOT:-/sys/fs/cgroup}"; LOADAVG="${CAP_PROOF_LOADAVG:-/proc/loadavg}"
  TESTNET=192.0.2.1   # TEST-NET-1 (RFC 5737): non-routable; no real public address is used anywhere
  CHILD_MEM=256M      # child scope caps: at or below the slice (CPUQuota 100%, MemoryMax 512M); the evaluator compares them with the slice values read back
  CHILD_PROPS="-p CPUQuota=100% -p MemoryMax=$CHILD_MEM -p MemorySwapMax=0 -p CPUAccounting=yes -p MemoryAccounting=yes -p OOMPolicy=continue"
  SC="systemd-run --scope --quiet --slice=research.slice $CHILD_PROPS"
  pm2_restarts() { pm2 jlist 2>/dev/null | python3 -c 'import sys,json;t=sys.stdin.read();print(sum(p["pm2_env"]["restart_time"] for p in json.loads(t[t.index("["):])))' ; }
  errlines() { pm2 jlist 2>/dev/null | python3 -c 'import sys,json;t=sys.stdin.read()
n=0
for p in json.loads(t[t.index("["):]):
  if p["name"] in ("main-app","strategy-worker"):
    try: n+=sum(1 for l in open(p["pm2_env"]["pm_err_log_path"]) if "error" in l.lower())
    except OSError: pass
print(n)'; }
  sibling() { systemctl is-active rq-consumer.service 2>/dev/null | head -1; }
  # merge: {json objects} and k=string / k:=json-literal arguments into one JSON object (an unparsable object or literal becomes missing evidence)
  jmerge() { python3 -c 'import sys,json
d={}
for a in sys.argv[1:]:
    if a.startswith("{"):
        try: d.update(json.loads(a))
        except ValueError: pass
        continue
    k,_,v=a.partition("=")
    if k.endswith(":"):
        try: d[k[:-1]]=json.loads(v)
        except ValueError: d[k[:-1]]=None
    else: d[k]=v
print(json.dumps(d))' "$@"; }
  # in-scope wrappers: they read their OWN cgroup (/proc/self/cgroup) before the scope disappears, and print one JSON line
  cpuw='import json,os,subprocess,sys
W,N=int(sys.argv[1]),int(sys.argv[2])
d=os.environ.get("CAP_CGROOT","/sys/fs/cgroup")+[l.strip()[3:] for l in open("/proc/self/cgroup") if l.startswith("0::")][0]
def usec():
    for l in open(d+"/cpu.stat"):
        if l.startswith("usage_usec "): return int(l.split()[1])
q,p=open(d+"/cpu.max").read().split()
a=usec()
ps=[subprocess.Popen([sys.executable,"-c","import time\nt=time.time()+%d\nwhile time.time()<t: pass"%W]) for _ in range(N)]
for x in ps: x.wait()
b=usec()
print(json.dumps({"cpu_usec_start":a,"cpu_usec_end":b,"cpu_seconds":round((b-a)/1e6,1),"burner_procs":N,"burner_cpu_quota_pct":None if q=="max" else int(q)*100//int(p)}))'
  memw='import json,os,subprocess,sys,time
d=os.environ.get("CAP_CGROOT","/sys/fs/cgroup")+[l.strip()[3:] for l in open("/proc/self/cgroup") if l.startswith("0::")][0]
def num(f):
    v=open(d+"/"+f).read().strip()
    return None if v=="max" else int(v)
b=subprocess.Popen([sys.executable,"-c",sys.argv[1]],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
peak=0;end=time.time()+60
while b.poll() is None and time.time()<end:
    try: peak=max(peak,num("memory.current"))
    except (OSError,ValueError): pass
    time.sleep(0.02)
if b.poll() is None: b.kill()
oom=0
for l in open(d+"/memory.events"):
    if l.startswith("oom_kill "): oom=int(l.split()[1])
try: pk=num("memory.peak") or 0
except (OSError,ValueError): pk=0
print(json.dumps({"oom_kill":oom,"peak_bytes":max(peak,pk),"child_memory_max_bytes":num("memory.max")}))'
  # probes run as the real unit users with the unit directives; sockets are DGRAM for the deny proof (EPERM at once), STREAM only for the info line
  udp='import socket,sys,errno
def nm(e): return errno.errorcode.get(e.errno,"E%s"%e.errno)
try: s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
except OSError as e:
    print(nm(e)); sys.exit(0)
try: s.sendto(b"x",(sys.argv[1],int(sys.argv[2]))); print("SENT")
except OSError as e: print(nm(e))'
  tcp='import socket,sys,errno
try:
    s=socket.socket(socket.AF_INET,socket.SOCK_STREAM); s.settimeout(3); s.connect((sys.argv[1],int(sys.argv[2]))); print("CONNECTED")
except socket.timeout: print("TIMEOUT")
except OSError as e: print(errno.errorcode.get(e.errno,"E%s"%e.errno))'
  r0=$(pm2_restarts); e0=$(errlines); sib0=$(sibling)
  cpu_json=$($SC --unit="cap-proof-cpu-$$" python3 -c "$cpuw" "$WIN" 2 2>/dev/null | tail -1)
  mem_json=$($SC --unit="cap-proof-mem-$$" python3 -c "$memw" "$mem" 2>/dev/null | tail -1)
  r1=$(pm2_restarts); e1=$(errlines); sib1=$(sibling)
  load5=$(cut -d' ' -f2 "$LOADAVG")
  sm=$(cat "$CG/research.slice/memory.max" 2>/dev/null); case "${sm:-max}" in max) sm=null;; esac
  sq=; sp=1; { read -r sq sp < "$CG/research.slice/cpu.max"; } 2>/dev/null || true
  case "${sq:-max}" in max) scpu=null;; *) scpu=$(( sq * 100 / sp ));; esac
  NS="systemd-run --quiet --wait --pipe"
  agent_udp=$($NS --uid=rq-agent -p IPAddressDeny=any python3 -c "$udp" $TESTNET 9 2>&1 | tail -1)
  # the real rq-agent unit settings: AF_INET socket() itself must be refused
  agent_af=$($NS --uid=rq-agent -p IPAddressDeny=any -p RestrictAddressFamilies=AF_UNIX python3 -c "$udp" $TESTNET 9 2>&1 | tail -1)
  agent_tcp=$($NS --uid=rq-agent -p IPAddressDeny=any python3 -c "$tcp" $TESTNET 443 2>&1 | tail -1)   # information only: never decides pass or fail
  # db_from_rq: the research-queue user under IPAddressDeny=any must be refused at once on UDP sendto to the DB port (a TCP refusal or timeout proves nothing)
  db_port=3306
  rqdb_tok=$($NS --uid=research-queue -p IPAddressDeny=any python3 -c "$udp" 127.0.0.1 $db_port 2>&1 | tail -1)
  if [ "$rqdb_tok" = EPERM ]; then rqdb=UNREACHABLE; else rqdb="NOT_DENIED:$rqdb_tok"; fi
  jmerge "$cpu_json" "$mem_json" window_s:="$WIN" slice_memory_max_bytes:="${sm:-null}" slice_cpu_quota_pct:="${scpu:-null}" \
    sibling_active_before="$sib0" sibling_active_after="$sib1" pm2_restarts:="$((r1-r0))" new_error_lines:="$((e1-e0))" load5:="${load5:-null}" \
    agent_udp_sendto="$agent_udp" agent_af_inet_socket="$agent_af" agent_tcp_connect_info="$agent_tcp" db_from_rq="$rqdb" | eval_json
else
  SC="systemd-run --user --scope --quiet --slice=research.slice -p CPUQuota=100% -p MemoryMax=1G -p MemorySwapMax=0"
  # four busy processes in a 1-CPU child scope: CPU use must stay near 1 CPU x window (proves cpu controller delegation), then a 2 GiB allocation must be OOM-killed
  $SC python3 -c "
import multiprocessing as m,time
def f():
  t=time.time()+$WIN
  while time.time()<t: pass
ps=[m.Process(target=f) for _ in range(4)]
[p.start() for p in ps];[p.join() for p in ps]"
  cpu=$(cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/research.slice/cpu.stat 2>/dev/null | awk '/usage_usec/{printf "%.1f",$2/1e6}')
  $SC python3 -c "$mem" >/dev/null 2>&1
  oom=$(cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/research.slice/memory.events 2>/dev/null | awk '/^oom_kill /{print $2}')
  cgp=$(DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock" docker run --rm --cgroup-parent=research.slice --network none node:22-bookworm-slim true 2>&1 | head -1)
  [ -z "$cgp" ] && cgp=OK || cgp="REFUSED:$cgp"
  printf '{"cpu_seconds":%s,"window_s":%s,"quota_cpus":1,"burner_cpus":4,"oom_kill":%s,"cgroup_parent_result":"%s"}' "${cpu:-0}" "$WIN" "${oom:-0}" "$cgp" | eval_json
fi
