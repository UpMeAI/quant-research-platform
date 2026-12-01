# relay-README.md erratum 1: what NO_EGRESS means for the canonical sender (q137-authority-enforce)

- **Status:** versioned erratum. `relay-README.md` is left unedited; where they differ, this file wins.
- **Ruling:** plan-coord, 2026-12-01.
- **Scope:** the text of `relay-README.md` that starts "The trigger's manifest-bound dispatcher rechecks the guard and routes by the create-only authority mode" (L80–84 at QRP cca56b88).

## The conflict

`relay-README.md` L80–84 says:
- `NO_EGRESS` invokes the canonical agent with `--dry-run` inside an AF_UNIX-only unit;
- "`LIVE` alone may invoke the normal canonical agent service".

Read literally, the canonical sender must not egress before LIVE. The reviewed runbook (`relay-alert-runbook.md`) does the opposite:
- **Serialized Phase 2 handoff:** creates the authority as `NO_EGRESS` **and** enables `kayla-alert-agent.timer`, the normal canonical sender.
- **Post-switch first natural delivery readback:** requires a natural `mode=live, ok=true` delivery from that sender before promotion.
- **Deterministic LIVE promotion:** refuses until that readback is OK.

The literal README reading would make LIVE unreachable. The runbook is the operative design.

## Resolution: the exact meaning of each mode

| | Canonical sender `kayla-alert-agent.service` | `kayla-q137-alert-agent-no-egress.service` (acceptance) | `q137_dispatch.py` (relay-alert@ / ops-notify@) |
|---|---|---|---|
| **NO_EGRESS** | **Sends for real, in the dry config**, while `q137_guard.validated_context()` passes, i.e. `config/current` is the pinned **dry** config. Rules that carry a rule-level `dryRun` (incl. the 3 `qrp-*` rules and the `qrp-runtime` source, dry only in this config) never reach Feishu | `agent.py run --dry-run`, private state, AF_UNIX only | starts checks + the no-egress unit |
| **LIVE** | Sends for real, **in the live config**, while `validated_context()` passes (`config/current` is the pinned **live** config) | not used | starts checks + the canonical agent service |
| **no / retired / invalid authority, or `config/current` not the config of the mode** | Sends **exactly one** fixed P1 notice `Q137_AUTHORITY_MISMATCH` per episode, nothing else; the unit fails (exit 78), so it shows failed/degraded, never silently stopped. `heartbeat.json` is not refreshed, so the stale rules keep their meaning | refused by its `ExecCondition` guard | refused (exit 78) |

So L80–84 describes the dispatch path only. "`LIVE` alone may invoke the normal canonical agent service" applies to `q137_dispatch.py`, not to the canonical timer.

## How it is enforced

From the 12-08 Linux release, `tools/q137_sender_gate.py` becomes the `ExecStart` of the canonical unit, through the drop-in `systemd/kayla-alert-agent.service.d/q137-authority.conf`.
- **When `validated_context()` passes:** it execs `python3 -I $ALERTS_HOME/agent.py run` unchanged.
- **When it does not pass:**
  - **Notice:** it sends the single `Q137_AUTHORITY_MISMATCH` notice (through the agent's own `feishu.py`, honouring `MODE`) and records a `kind: AUTHORITY` row in `messages.jsonl`.
  - **Episode marker:** after a delivered notice it writes the create-only marker `q137-authority-mismatch.json`, then exits 78. A failed delivery leaves no marker, so the next cycle retries.
  - **Recovery:** when the guard passes again, the marker is renamed to `q137-authority-mismatch.resolved-<UTC>.json` and the agent runs normally. A later mismatch is a new episode.
- **Installation:** only inside the runbook's "Sender authority enforcement (12-08 release block)", in this order: precondition (`sha256sum -c relay-SHA256SUMS` all OK), quiesce, release flip + re-pin, promote (`--handoff-snapshot`), drop-in, start.
- **Before 12-08** nothing installs it, so the Wed 12-02 cutover and the NO_EGRESS period deliver in the dry config as before.
