"""AQ_CAPPROOF_FIX: the HK branch of deploy/research-queue/cap-proof.sh, run against a fake systemd-run / systemctl / pm2 on PATH (no real units, no cgroup writes)."""
import json, os, pathlib, stat, subprocess, tempfile, unittest
from helpers import *  # noqa

SCRIPT = ROOT / "deploy" / "research-queue" / "cap-proof.sh"

FAKE_SYSTEMD_RUN = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
a = sys.argv[1:]
open(os.environ["FAKE_LOG"], "a").write(json.dumps(["systemd-run"] + a) + "\n")
E = os.environ.get
if "--scope" in a:
    unit = [x for x in a if x.startswith("--unit=")]
    unit = unit[0] if unit else ""
    if "cpu" in unit:
        if E("FAKE_EXEC"):
            i = a.index("python3")
            sys.exit(subprocess.call([sys.executable] + a[i + 1:]))
        print(E("FAKE_CPU_JSON", json.dumps({"cpu_usec_start": 1165000000, "cpu_usec_end": 1284000000, "cpu_seconds": 119.0, "burner_procs": 2, "burner_cpu_quota_pct": 100})))
    elif "mem" in unit:
        if E("FAKE_KILL_SIBLING"):
            open(os.environ["FAKE_SIB"], "w").write("failed")
        print(E("FAKE_MEM_JSON", json.dumps({"oom_kill": 1, "peak_bytes": 268435456, "child_memory_max_bytes": 268435456})))
    else:
        sys.exit(9)
else:
    code = " ".join(a)
    if "--uid=rq-agent" in a and "RestrictAddressFamilies=AF_UNIX" in a:
        print(E("FAKE_AF", "EAFNOSUPPORT"))
    elif "--uid=rq-agent" in a and "SOCK_DGRAM" in code:
        print(E("FAKE_UDP", "EPERM"))
    elif "--uid=rq-agent" in a:
        print(E("FAKE_TCP", "TIMEOUT"))
    elif "--uid=research-queue" in a:
        print(E("FAKE_DB", "EPERM"))
    else:
        sys.exit(9)
'''
FAKE_SYSTEMCTL = '''#!/bin/sh
echo "systemctl $*" >> "$FAKE_LOG"
case "$1" in is-active) cat "$FAKE_SIB";; esac
exit 0
'''
FAKE_PM2 = '''#!/bin/sh
echo '[{"name":"main-app","pm2_env":{"restart_time":3,"pm_err_log_path":"/nonexistent"}}]'
'''


class HKScript(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="capproof-"))
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        for name, body in (("systemd-run", FAKE_SYSTEMD_RUN), ("systemctl", FAKE_SYSTEMCTL), ("pm2", FAKE_PM2)):
            p = self.bin / name
            p.write_text(body)
            p.chmod(p.stat().st_mode | stat.S_IXUSR)
        self.cg = self.tmp / "cg" / "research.slice"
        self.cg.mkdir(parents=True)
        (self.cg / "memory.max").write_text("536870912\n")
        (self.cg / "cpu.max").write_text("100000 100000\n")
        (self.tmp / "loadavg").write_text("0.10 0.20 0.30 1/100 1\n")
        (self.tmp / "sib").write_text("active")
        self.log = self.tmp / "log"
        self.env = dict(os.environ, PATH="%s:%s" % (self.bin, os.environ["PATH"]), FAKE_LOG=str(self.log), FAKE_SIB=str(self.tmp / "sib"),
                        CAP_CGROOT=str(self.tmp / "cg"), CAP_PROOF_LOADAVG=str(self.tmp / "loadavg"), CAP_PROOF_WINDOW="120",
                        PYTHONPATH=str(ROOT / "services" / "research-queue"))

    def run_hk(self, **env):
        r = subprocess.run(["bash", str(SCRIPT), "HK"], env=dict(self.env, **env), capture_output=True, text=True, timeout=60)
        out = r.stdout.strip().splitlines()[-1] if r.stdout.strip() else "{}"
        return r.returncode, json.loads(out), r.stderr

    def calls(self):
        return [json.loads(l) for l in self.log.read_text().splitlines() if l.startswith("[")]

    def test_pass_and_new_json_fields(self):
        rc, j, err = self.run_hk()
        self.assertEqual((rc, j["failures"]), (0, []), err)

    def test_scopes_are_children_with_their_own_caps_and_never_the_slice_counter(self):
        self.run_hk()
        scopes = [c for c in self.calls() if c[0] == "systemd-run" and "--scope" in c]
        self.assertEqual(len(scopes), 2)
        units = set()
        for c in scopes:
            self.assertIn("--slice=research.slice", c)
            joined = " ".join(c)
            self.assertIn("CPUQuota=100%", joined)
            self.assertRegex(joined, r"MemoryMax=\d+[MG]")
            self.assertIn("MemorySwapMax=0", joined)
            self.assertIn("OOMPolicy=continue", joined)  # the scope must survive its own OOM kill long enough to report
            units.update(x for x in c if x.startswith("--unit="))
        self.assertEqual(len(units), 2)
        for u in units:
            self.assertNotIn("research.slice", u)
        flat = self.log.read_text()  # systemd-run and systemctl calls alike
        self.assertNotIn("CPUUsageNSec", flat)  # 11-30: the cumulative slice counter must not be read
        self.assertNotIn("MemoryPeak", flat)

    def test_cpu_is_the_burner_scope_delta_not_the_slice_counter(self):
        rc, j, _ = self.run_hk(FAKE_CPU_JSON=json.dumps({"cpu_usec_start": 1165000000, "cpu_usec_end": 1165000000 + 400000000, "cpu_seconds": 400.0,
                                                          "burner_procs": 2, "burner_cpu_quota_pct": 100}))
        self.assertEqual(rc, 1)
        self.assertTrue(any("cpu_seconds" in f for f in j["failures"]), j)
        rc, j, _ = self.run_hk()
        self.assertEqual(j["cpu_seconds"], 119.0)  # a 1165 s cumulative slice counter does not matter

    def test_slice_and_child_limits_are_recorded_and_checked(self):
        _, j, _ = self.run_hk()
        self.assertEqual((j["slice_memory_max_bytes"], j["slice_cpu_quota_pct"], j["child_memory_max_bytes"]), (536870912, 100, 268435456))
        (self.cg / "memory.max").write_text("134217728\n")  # slice smaller than the child: the child would not be proving the slice
        rc, j, _ = self.run_hk()
        self.assertEqual(rc, 1)
        self.assertTrue(any("child_memory_max_bytes" in f for f in j["failures"]), j)

    def test_network_probes_use_real_unit_settings_and_testnet_only(self):
        rc, j, _ = self.run_hk()
        self.assertEqual((j["agent_udp_sendto"], j["agent_af_inet_socket"], j["db_from_rq"]), ("EPERM", "EAFNOSUPPORT", "UNREACHABLE"))
        svc = [c for c in self.calls() if c[0] == "systemd-run" and "--scope" not in c]
        real = [c for c in svc if "--uid=rq-agent" in c and "-p" in c and "IPAddressDeny=any" in c and "RestrictAddressFamilies=AF_UNIX" in c]
        self.assertEqual(len(real), 1)
        self.assertLess(real[0].index("--uid=rq-agent"), real[0].index("IPAddressDeny=any"))
        flat = "\n".join(" ".join(c) for c in self.calls())
        self.assertIn("192.0.2.1", flat)
        self.assertNotIn("1.1.1.1", flat)
        self.assertNotIn("1.1.1.1", SCRIPT.read_text())

    def test_tcp_connect_is_information_only(self):
        for tcp in ("TIMEOUT", "OK", "CONNECTED", "ECONNREFUSED"):
            rc, j, _ = self.run_hk(FAKE_TCP=tcp)
            self.assertEqual((rc, j["failures"]), (0, []), tcp)
            self.assertEqual(j["agent_tcp_connect_info"], tcp)

    def test_udp_not_denied_fails(self):
        rc, j, _ = self.run_hk(FAKE_UDP="SENT")
        self.assertEqual(rc, 1)
        self.assertTrue(any("agent_udp_sendto" in f for f in j["failures"]), j)

    def test_af_inet_socket_must_be_eafnosupport(self):
        rc, j, _ = self.run_hk(FAKE_AF="EPERM")
        self.assertEqual(rc, 1)
        self.assertTrue(any("agent_af_inet_socket" in f for f in j["failures"]), j)

    def test_db_from_rq_uses_udp_eperm_not_tcp_timeout(self):
        for tok in ("SENT", "ETIMEDOUT", "ECONNREFUSED"):
            rc, j, _ = self.run_hk(FAKE_DB=tok)
            self.assertEqual(rc, 1, tok)
            self.assertNotEqual(j["db_from_rq"], "UNREACHABLE")
        probes = [c for c in self.calls() if "--uid=research-queue" in c]
        self.assertTrue(probes and all("SOCK_DGRAM" in " ".join(c) and "SOCK_STREAM" not in " ".join(c) for c in probes))

    def test_sibling_service_killed_is_a_failure(self):
        rc, j, _ = self.run_hk(FAKE_KILL_SIBLING="1")
        self.assertEqual(rc, 1)
        self.assertTrue(any("sibling_active_after" in f for f in j["failures"]), j)

    def test_missing_child_scope_output_is_a_failure(self):
        rc, j, _ = self.run_hk(FAKE_MEM_JSON="")
        self.assertEqual(rc, 1)
        self.assertTrue(any("oom_kill" in f for f in j["failures"]), j)

    def test_cpu_wrapper_reads_the_scope_own_cgroup_delta(self):
        cgp = pathlib.Path("/proc/self/cgroup")
        if not (cgp.exists() and any(l.startswith("0::") for l in cgp.read_text().splitlines())):
            self.skipTest("no cgroup v2")
        path = [l for l in cgp.read_text().splitlines() if l.startswith("0::")][0][3:]
        if not (pathlib.Path("/sys/fs/cgroup" + path) / "cpu.stat").exists() or not (pathlib.Path("/sys/fs/cgroup" + path) / "cpu.max").exists():
            self.skipTest("cpu.stat / cpu.max not readable here")
        _, j, _ = self.run_hk(FAKE_EXEC="1", CAP_PROOF_WINDOW="2", CAP_CGROOT="/sys/fs/cgroup")
        self.assertEqual(j["window_s"], 2)
        self.assertGreater(j["cpu_usec_end"], j["cpu_usec_start"])
        self.assertGreater(j["cpu_seconds"], 1.0)  # two burners x 2 s in an unlimited cgroup


if __name__ == "__main__":
    unittest.main()
