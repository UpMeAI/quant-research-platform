"""Evaluators for the install-time cap proofs (AQ-17H on HK, AQ-17L on Linux). deploy/research-queue/cap-proof.sh gathers the measurements."""


def _need(m, keys):
    return ["%s missing" % k for k in keys if k not in m or m[k] is None]


def evaluate(host, m):
    """Return a list of failures (empty = pass). Missing evidence is a failure."""
    if host == "LINUX":
        errs = _need(m, ["cpu_seconds", "window_s", "quota_cpus", "burner_cpus", "oom_kill", "cgroup_parent_result"])
        if errs:
            return errs
        if m["cpu_seconds"] > 1.05 * m["quota_cpus"] * m["window_s"]:
            errs.append("cpu_seconds %.1f exceeds 1.05 x quota" % m["cpu_seconds"])
        if m["burner_cpus"] <= m["quota_cpus"]:
            errs.append("burner_cpus must exceed the quota to prove a cap")
        if m["oom_kill"] < 1:
            errs.append("oom_kill: the memory cap did not fire")
        return errs
    # HK. The burner and the memory bomb each run in their OWN child scope under research.slice (AQ_CAPPROOF_FIX, 11-30): cpu_seconds is that
    # scope's own cpu.stat delta (never the cumulative slice counter), oom_kill / peak_bytes are that scope's own memory.events / peak, and the
    # child limits are read back from the child's cgroup so they can be compared with the slice's. agent_tcp_connect_info is information only.
    errs = _need(m, ["cpu_seconds", "window_s", "burner_procs", "burner_cpu_quota_pct", "slice_cpu_quota_pct", "oom_kill", "peak_bytes",
                     "child_memory_max_bytes", "slice_memory_max_bytes", "sibling_active_before", "sibling_active_after", "pm2_restarts",
                     "new_error_lines", "load5", "agent_udp_sendto", "agent_af_inet_socket", "db_from_rq"])
    if errs:
        return errs
    if m["cpu_seconds"] <= 0:
        errs.append("cpu_seconds: no CPU use was measured in the burner scope")
    if m["cpu_seconds"] > 1.05 * m["window_s"]:
        errs.append("cpu_seconds %.1f exceeds 1.05 x window (1 CPU)" % m["cpu_seconds"])
    if m["burner_procs"] < 2:
        errs.append("burner_procs must be >= 2 so that demand exceeds the 1 CPU quota")
    if m["slice_cpu_quota_pct"] > 100:
        errs.append("slice_cpu_quota_pct %s exceeds 100 (1 CPU)" % m["slice_cpu_quota_pct"])
    if m["burner_cpu_quota_pct"] > m["slice_cpu_quota_pct"] or m["burner_cpu_quota_pct"] > 100:
        errs.append("burner_cpu_quota_pct %s must be <= the slice quota %s and <= 100" % (m["burner_cpu_quota_pct"], m["slice_cpu_quota_pct"]))
    if m["slice_memory_max_bytes"] > 512 * 2**20:
        errs.append("slice_memory_max_bytes %s exceeds 512 MiB" % m["slice_memory_max_bytes"])
    if m["child_memory_max_bytes"] > m["slice_memory_max_bytes"]:
        errs.append("child_memory_max_bytes %s must be <= the slice MemoryMax %s" % (m["child_memory_max_bytes"], m["slice_memory_max_bytes"]))
    if m["oom_kill"] < 1 or m["peak_bytes"] > 512 * 2**20:
        errs.append("oom_kill/peak_bytes: need the child scope's own oom_kill >= 1 with peak <= 512 MiB")
    if m["sibling_active_before"] == "active" and m["sibling_active_after"] != "active":
        errs.append("sibling_active_after is %s: a sibling service of research.slice did not survive the proof" % m["sibling_active_after"])
    if m["pm2_restarts"] != 0:
        errs.append("pm2_restarts must be 0")
    if m["new_error_lines"] != 0:
        errs.append("new_error_lines must be 0")
    if not m["load5"] < 3.0:
        errs.append("load5 must be < 3.0")
    # IPAddressDeny is a cgroup skb filter that drops silently: a TCP SYN is retransmitted and times out, so a TCP result proves nothing either way.
    # The deny is proven by UDP sendto (EPERM at once); the unit's RestrictAddressFamilies=AF_UNIX by AF_INET socket() (EAFNOSUPPORT).
    if m["agent_udp_sendto"] != "EPERM":
        errs.append("agent_udp_sendto must fail with EPERM (IPAddressDeny=any)")
    if m["agent_af_inet_socket"] != "EAFNOSUPPORT":
        errs.append("agent_af_inet_socket must fail with EAFNOSUPPORT (RestrictAddressFamilies=AF_UNIX)")
    if m["db_from_rq"] != "UNREACHABLE":
        errs.append("db_from_rq must be UNREACHABLE")
    return errs
