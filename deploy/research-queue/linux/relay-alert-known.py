"""#122 Phase 2: a visible, dated, digest-only registration for one Owner-deferred fault.

Installed by relay-alert-successor.py as alerts/q137_known.py and wrapped around the
five-machine flags check.  While the rule's `known.recheckOn` day (CST) has not begun,
the finding for `known.key` is re-ruled to `five-machine-known-deferred`: P3, digestOnly
(the engine never sends it on its own), titled with `known.marker`.  It stays an open,
confirmed incident, so the daily digest shows it every day.  It is NOT a suppression:
on and after `recheckOn` the finding is returned unchanged under a new key
(<key>/known-expired-<recheckOn>), so it is a fresh P1 incident again and the old
digest-only incident closes silently.
"""
from datetime import datetime, timedelta, timezone

RULE = "five-machine-known-deferred"
CST = timezone(timedelta(hours=8))


def _config(rules):
    rule = rules.get("rules", {}).get(RULE)
    known = rule.get("known") if isinstance(rule, dict) else None
    if (not isinstance(known, dict) or set(known) != {"key", "marker", "recheckOn"} or
            any(not isinstance(known[k], str) or not known[k] for k in known)):
        return None
    try:
        day = datetime.strptime(known["recheckOn"], "%Y-%m-%d")
    except ValueError:
        return None
    return known, day.replace(tzinfo=CST)


def apply(findings, rules, now):
    cfg = _config(rules)
    if cfg is None:
        return findings
    known, deadline = cfg
    expired = now >= deadline
    out = []
    for item in findings:
        if item.get("key") != known["key"]:
            out.append(item)
            continue
        item = dict(item)
        if expired:
            item["key"] = known["key"] + "/known-expired-" + known["recheckOn"]
            item["detail"] = dict(item.get("detail") or {}, knownExpiredOn=known["recheckOn"])
        else:
            item["rule"] = RULE
            item["title"] = "%s：%s（Owner 暂缓 Mac 远程登录，复查日 %s）" % (
                known["marker"], item.get("title", ""), known["recheckOn"])
            item["detail"] = dict(item.get("detail") or {}, known=known["marker"],
                                  recheckOn=known["recheckOn"])
        out.append(item)
    # five_machine_findings clears prior dynamic keys it no longer sees; the
    # re-keyed expired finding must not be shadowed by that stale clear row.
    live = {i["key"] for i in out if i.get("active") is not False}
    return [i for i in out if i.get("active") is not False or i["key"] not in live]


def wrap(check):
    def run(ctx):
        return apply(check(ctx), ctx.rules, ctx.now)
    run.__name__ = getattr(check, "__name__", "check")
    return run
