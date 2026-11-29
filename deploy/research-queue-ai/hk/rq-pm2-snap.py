"""Read-only pm2 snapshot for the HK research-queue PM2_RESTART brake (schema RQ_PM2_SNAPSHOT_V1; ruling HK_AQ_PM2_BRAKE_RULING_20261129, 1be51c54).

Run by rq-pm2-snap@<owner>.service, one instance per real pm2 daemon. It never starts a pm2 daemon. It calls `pm2 jlist` only if
$PM2_HOME/pm2.pid names a live process (kill -0) whose /proc cmdline contains "PM2" and this PM2_HOME, owned by the same uid as this
writer, and $PM2_HOME/rpc.sock is a socket. Otherwise it writes state DAEMON_ABSENT and does not call pm2. Any pm2 client failure
writes state ERROR (the brake reads UNKNOWN) and exits 2.

The output is a projection: per process only name, pm_id, status, pm_uptime, restart_time, unstable_restarts, plus two booleans
autorestart and cron (cron_restart is set; the expression is not written). Nothing else from pm2_env (it carries the trading
processes' environment, which holds secrets). Python stdlib only; run with python3 -I.
"""
import datetime as dt
import hashlib
import json
import os
import pathlib
import stat
import subprocess
import sys

SCHEMA = "RQ_PM2_SNAPSHOT_V1"
OWNERS = {"root": "/root/.pm2", "admin": "/home/admin/.pm2"}
KEEP = (("name", str), ("pm_id", int), ("status", str), ("pm_uptime", int), ("restart_time", int), ("unstable_restarts", int))
TIMEOUT_S = 20


def writer_sha256():
    return hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest()


def live_daemon(home):
    """(pid, None) for a live pm2 God daemon of this home owned by our euid, else (None, reason). Never runs pm2."""
    pidfile = os.path.join(home, "pm2.pid")
    try:
        if not stat.S_ISREG(os.lstat(pidfile).st_mode):
            return None, "PID_FILE_NOT_REGULAR"
        with open(pidfile) as f:
            pid = int(f.read().strip())
    except (OSError, ValueError):
        return None, "PID_FILE_ABSENT"
    if pid <= 1:
        return None, "PID_INVALID"
    try:
        os.kill(pid, 0)
    except PermissionError:
        return None, "DAEMON_NOT_OURS"
    except OSError:
        return None, "PID_DEAD"
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            cmd = f.read().replace(b"\0", b" ")
        uid = os.stat("/proc/%d" % pid).st_uid
    except OSError:
        return None, "PID_DEAD"
    if b"PM2" not in cmd or os.fsencode(home.rstrip("/")) not in cmd:
        return None, "PID_NOT_PM2_OF_THIS_HOME"
    if uid != os.geteuid():
        return None, "DAEMON_NOT_OURS"
    try:
        if not stat.S_ISSOCK(os.lstat(os.path.join(home, "rpc.sock")).st_mode):
            return None, "RPC_SOCK_ABSENT"
    except OSError:
        return None, "RPC_SOCK_ABSENT"
    return pid, None


def project(procs):
    out = []
    for p in procs:
        if not isinstance(p, dict):
            raise ValueError("process entry is not an object")
        env = p.get("pm2_env") if isinstance(p.get("pm2_env"), dict) else {}
        row = {}
        for key, typ in KEEP:
            v = p.get(key) if key in ("name", "pm_id") else env.get(key)
            row[key] = v if isinstance(v, typ) and not isinstance(v, bool) else None
        if isinstance(row["name"], str):
            row["name"] = row["name"][:200]
        # two non-secret booleans (ops-coord 11-29): never the cron expression itself
        row["autorestart"] = env.get("autorestart") if isinstance(env.get("autorestart"), bool) else None
        c = env.get("cron_restart")
        row["cron"] = isinstance(c, str) and c.strip() not in ("", "0")
        out.append(row)
    return out


def jlist(home):
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PM2_HOME": home, "HOME": os.environ.get("HOME", "/"), "LANG": "C"}
    r = subprocess.run(["pm2", "jlist"], capture_output=True, text=True, env=env, timeout=TIMEOUT_S, stdin=subprocess.DEVNULL)
    if r.returncode != 0:
        raise RuntimeError("PM2_CLIENT_FAILED:rc=%d" % r.returncode)
    for line in reversed(r.stdout.splitlines()):
        if line.startswith("["):
            doc = json.loads(line)
            if isinstance(doc, list):
                return doc
    raise RuntimeError("PM2_OUTPUT_UNPARSEABLE")


def snapshot(owner, home):
    doc = {"schema": SCHEMA, "owner": owner, "pm2Home": home, "takenAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
           "daemonPid": None, "state": None, "reason": None, "processes": [], "writerSha256": writer_sha256()}
    pid, why = live_daemon(home)
    if pid is None:
        doc.update(state="DAEMON_ABSENT", reason=why)
        return doc
    doc["daemonPid"] = pid
    try:
        doc["processes"] = project(jlist(home))
        doc["state"] = "OK"
    except subprocess.TimeoutExpired:
        doc.update(state="ERROR", reason="PM2_CLIENT_TIMEOUT")
    except (RuntimeError, OSError, ValueError) as e:
        code = str(e) if isinstance(e, RuntimeError) else "PM2_CLIENT_FAILED:" + type(e).__name__
        doc.update(state="ERROR", reason=code, processes=[])
    return doc


def write_atomic(path, doc):
    path = pathlib.Path(path)
    tmp = path.with_name("." + path.name + ".%d.tmp" % os.getpid())
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    try:
        os.write(fd, (json.dumps(doc, sort_keys=True) + "\n").encode())
        os.fchmod(fd, 0o644)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(str(tmp), str(path))


def main(argv):
    if len(argv) < 2 or argv[1] not in OWNERS:
        sys.stderr.write("usage: rq-pm2-snap.py {%s} [--pm2-home DIR --out FILE]\n" % "|".join(sorted(OWNERS)))
        return 64
    owner, home, out = argv[1], OWNERS[argv[1]], "/run/rq-pm2-%s/pm2-state.json" % argv[1]
    rest = argv[2:]
    while rest:  # test seams only; the units pass the owner alone
        if rest[0] == "--pm2-home" and len(rest) > 1:
            home, rest = rest[1], rest[2:]
        elif rest[0] == "--out" and len(rest) > 1:
            out, rest = rest[1], rest[2:]
        else:
            sys.stderr.write("bad argument %r\n" % rest[0])
            return 64
    doc = snapshot(owner, home)
    write_atomic(out, doc)
    sys.stderr.write("RQ_PM2_SNAPSHOT owner=%s state=%s reason=%s processes=%d\n" % (owner, doc["state"], doc["reason"], len(doc["processes"])))
    return 2 if doc["state"] == "ERROR" else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
