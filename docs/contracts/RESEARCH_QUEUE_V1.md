# RESEARCH_QUEUE_V1 (queue core, PR Q1)

Implements the queue core of `AUTONOMOUS_RESEARCH_QUEUE_V1` (design rev 4, frozen by `AUTONOMOUS_RESEARCH_QUEUE_V1_FREEZE_1.md`). Python 3 stdlib only, no network, no database server. Code: `services/research-queue/rq/`. Tests: `tests/research_queue/` (run by `tests/research_queue.test.js`). Units: `deploy/research-queue/{linux,hk}`. QRP is public: no desk facts, hosts or secrets here.

## Pinned artifacts

| Artifact | Pin |
|---|---|
| Queue DDL | schema.sql sha256: c7b6376e8d1d31a7a5b692902bb32fdbc1c19ca6f4e06ddadce31b3962a7cfff |
| Template registry | `config/research_queue_templates.v1.json` (Q3b NET templates plus the unpinned `T-HEAVY-Q0-LANE-V1-LINUX` and `T-HEAVY-LAB-E2E-V1-LINUX`; a template is never admissible without its exact pin) + pins `config/research_queue_template_pins.v1.json` (`template_sha256` = `rq.templates.template_sha256`, the sha256 of the canonical template with no sha field inside; `frozen_page_sha256` is null until the coordinator's freeze page exists) |
| Blackout calendar | `config/rq-blackouts.v1.json` (placeholders; ops-coord fills exact times) |

`migrate` creates the schema in an empty database and refuses any database whose schema differs from `schema.sql`.

## Scope of Q1

In: DDL, atomic claim, lease/fencing/adoption, states, idempotent admission, producer (request files, `REVIEW_AI_FACT_PACK_V1` intake, re-evaluation of waiting tasks), consumer (launch, heartbeat, finalize, outcome classes), pause hooks and blackouts, status and receipts, path/secret guards, install-manifest check, units, cap-proof script, `SELF_VALIDATED` completion.
Out (later PRs): gateway, agent, validators (Q2); K2 freeze program (Q3); `RUN_GATE_V1` and HOLD re-checks (gate-and-check completion); `mining_status` and the MINING/K2 templates; desk work.

## Tasks and states

One row per task (`task`), one per attempt (`attempt`), append-only hash-chained `event`. A state change and its event are written in one `BEGIN IMMEDIATE` transaction.
`PROPOSED -> ADMITTED -> READY -> CLAIMED -> RUNNING <-> PAUSED -> EVIDENCE_WRITTEN -> (GATE_PASS | GATE_FAIL) -> CHECK_PENDING -> (CHECK_CONSISTENT | CHECK_HOLD) -> COMPLETE`, plus `REFUSED_ADMISSION`, `WAITING_FREEZE`, `WAITING_EXTERNAL` (reason = code), `WAITING_QUOTA`, `WAITING_PROVIDER`, `WAITING_CREDENTIAL`, `WAITING_VERDICT_READING`, `BLOCKED_DETERMINISTIC`, `SAFETY_STOP`, `CANCELLED`. There is no cost-cap state (RQ4).

Authority: only actor `rq-complete` writes `COMPLETE`; only `coordinator` cancels, clears `SAFETY_STOP` or resets a circuit. A consumer write to a leased task needs the current lease token (`LeaseTokenStale` otherwise).

## Claim, lease, idempotency

- Claim: one `BEGIN IMMEDIATE` transaction; order `priority, created_at, task_id`; NET tasks are claimed on `agent_host`, others on `host`; HK claims NET only. Slots: Linux one HEAVY (W2 or LANE1_DB), one LIGHT, one NET; HK one NET.
- Lease TTL 10 min, heartbeat 60 s. A consumer that finds an expired lease with a live runtime adopts it (same attempt, new token, event `ADOPTED`); a dead runtime ends the attempt as T1; a claim whose runtime never started goes back to READY without counting an attempt.
- `idem_key` = sha256 of canonical `{template_id, template_sha256, subject, params}`. Same key and same request returns the same task; same key and a different request returns `IDEM_CONFLICT`. A refusal is stored as a `REFUSED_ADMISSION` task under a key that includes the refusal code, so the same request can be admitted once its cause is fixed (for example after the template is pinned).
- Runtime: a detached wrapper per attempt writes `run.pid`, `child.pid`, `exit.json`; liveness and exit are read from those files, so any consumer can adopt. Task environment is an allowlist; secret-looking names never pass.

## Outcome classes (section 3.7)

T1 interruption: back to READY after 10 min, budget `transient_budget`; non-idempotent templates resume through `recovery_argv` (never the original argv), at most `recovery_max` times (`RECOVERY_EXHAUSTED`), none declared means `NO_RECOVERY_PATH`. T2 OOM: BLOCKED. T3 provider: 1 min to 1 h, 6 tries, then `WAITING_PROVIDER`; `Retry-After` is honoured. Q 402: `WAITING_QUOTA`. A 401/403 or absent key: `WAITING_CREDENTIAL` (one P1 alert). D structured refusal, exit 64/65/66, `error.json` class D, any other non-zero exit: BLOCKED at once, never retried. E: `WAITING_EXTERNAL:<code>`. S: `SAFETY_STOP`, host stops claiming. Template circuit: the same D code twice. Host circuit: any `SAFETY_STOP` or three T1 in an hour.
Task protocol: exit 0 plus `result.json`; failures write `error.json` `{class, code, http_status, retry_after_s}`.

## Pause (section 3.5, replaces rf1116-window-pause)

`rq-pause` every minute: Linux windows Mon-Fri 06:30-08:00, 09:15-15:30, 18:10-21:30 (IO tasks also 00:15-01:15); HK tasks only 10:45-21:45; blackout calendar (`FREEZE` or `STOP`); brakes (Linux IO await > 10 ms, MemAvailable < 24 GiB, lane1 free < 200 GiB; HK load5 > 3.0, MemAvailable < 1.5 GiB, pm2 restart in 10 min, disk < 20 GiB, 10 clear minutes to resume). UNKNOWN sensor values close claims but do not freeze. A configured blackout file is fail-closed: missing, unreadable, invalid JSON, or the wrong schema refuses new claims with `BLACKOUTS_FILE_UNUSABLE`. PAUSED is written and the lease extended before any freeze. `COOPERATIVE_FILE` heavy tasks are never frozen by systemd; the pauser touches the attempt's `PAUSE` file so the pinned driver stops at a session boundary. Only allowlisted names are touched: `rq-task-*`, `rq-agent*`, `rq-consumer.service`, and on Linux `rf1116-generate-*`, `rf1116-resume`, `rf1116-score`, `rf1116-rescore`.

## Heavy-run completion

The two Linux heavy templates use one `HEAVY` slot and the `HEAVY_MATRIX` completion authority. A request contains only `spec_sha256`; the queue verifies `inbox/heavy-specs/<sha>.json`, programmatic preconditions, the sealed run-plan/input/tree/image/driver/comparator pins, the 200 GiB claim brake and a 150 GiB plus declared-peak launch floor. The transient unit is constrained by `Nice=19`, `IOSchedulingClass=idle`, `CPUAffinity=0-7 16-23`, `CPUQuota=600%` and `MemoryMax=24G`.

The driver writes its immutable `driver-result.json`; the supervisor retains the evidence and never trusts a driver-authored verdict. For database-reading runs, `PGOPTIONS` alone is not proof: before the gate writer and the driver start, the supervisor runs its own read-only probe in a one-shot container (the pinned image, the DB network, `PGOPTIONS=-c default_transaction_read_only=on`, the spec's pinned probe argv), which must report the engine's actual role/source, `default_transaction_read_only=on`, `transactionReadOnly=true`, and rejected write SQLSTATE `25006`. Any failure writes `ro-probe.json` (`FAIL`) and ends the attempt as class D `INVALID_RO_PROBE` (exit 65, `BLOCKED_DETERMINISTIC`, not retried); the driver is never started. The only exception is a pinned waiver record (NOTE_2), recorded as `WAIVED`. While the driver runs, the supervisor waits at most `DRIVER_TIMEOUT_S` and every 30 s reads the disk (below 150 GiB or unreadable: touch `PAUSE`, never kill; the driver's exit 3 is `STOPPED_BY_GUARD`) and inspects this task's prefixed containers (a DB container without the read-only `PGOPTIONS` is stopped by exact name and the attempt is `INVALID_RW_DB_CONTAINER`). Past the timeout it touches `PAUSE`, waits a 30-minute stop grace, then kills the driver (`INVALID_DRIVER_TIMEOUT`). `rq-complete` rehashes `SHA256SUMS` and alone writes `EVIDENCE_MATRIX.json`, `HEAVY_RESULT_V1.json` and `COMPLETE`/`GATE_FAIL`/`BLOCKED_DETERMINISTIC`. Missing evidence remains `MISSING` and is `INVALID`, never a negative finding or a pass.

## Status and receipts

`status.json` (`RQ_STATUS_V1`): counts, oldest age per state, SLA breaches, consumer heartbeat, pauses and brakes, circuits, event-chain head, CST-month spend per key read from the gateway ledger if present, alerts (`RQ_STUCK`, `RQ_BLOCKED_DETERMINISTIC`, `RQ_SAFETY_STOP`, `RQ_CONSUMER_DOWN`, `RQ_CREDENTIAL`, `RQ_HOLD`; all `dry_run` for the first 7 days). `RUN_RECEIPT_V1` per attempt (`receipt.json`, sha in `attempt.receipt_sha256`). `guard.scan_secrets` is the AQ-21 scan.

## Acceptance covered by Q1

AQ-01 to 09, 10, 11 (core), 13 (authority and self-validated path), 14, 16, 17H/17L (static plus evaluator; the real proofs run at install with `cap-proof.sh`), 18, 19 (as written; `research_ro` is not built), 20 to 22, 24 to 28, 36 (routing). Not covered: AQ-12, 15, 23, 29 to 35, 37 onward (Q2/Q3, or pending real observation).

## Q3b/Q3c: templates, agent seam, HK spool

- The producer picks the fact-pack card template by market and host (`producer.card_template`: kind `AI_REVIEW_CARD`, the pack's market, preferring a template that runs on this host); admission still refuses a wrong-host route. Four NET templates are pinned (Linux: `RQ_TEMPLATES_V1_FREEZE_1` page sha in `frozen_page_sha256`; HK: null until a FREEZE_2 page). `T-AI-PREREG-V1` stays an unpinned placeholder.
- Fact pack header (`rq/packshape.py`): the desk writes `contract` and `weekId`; the queue's own packs `schema` and `week` / `week_id`. `contract` is an alias of `schema` with the same value check (`REVIEW_AI_FACT_PACK_V1`), `weekId` / `week_id` aliases of `week`; every alias that is present must agree, otherwise the pack is refused by the relay (`SCHEMA`) and counted `unreadable` by the producer. The desk has no `code_counts`: `facts.js codeCounts()` derives `<subject>:<code>` counts from the pack's COUNT facts for the card validator and the prompt.
- One card task per (market, weekId) (plan-coord ruling 11-23 13:35): the first admitted pack wins; a later revision pack of the same market and week (`..._R1` after the base pack, or the reverse) is skipped by `producer.tick` while a card task of that market and week exists in any state except BLOCKED_DETERMINISTIC, CANCELLED, GATE_FAIL and REFUSED_* (every other state holds the week; plan-coord correction 13:41) (`revision_skipped` and `revision_skipped_log` with reason `REVISION_OF_CARDED_WEEK` in the tick stats; `revision_skipped[]` with the pack sha256 in `status.json`). Re-evaluated every tick, so a card that fails later admits the revision. A skipped pack takes no lab feedback; the relay still ships it and W05 still marks it. Idea ids stay `FI-<market>-<week>-<n>`.
- **Staging (both hosts).** Before launching an `AI_REVIEW_CARD` or `AI_CHECK` attempt the consumer runs `cli.js stage` (read-only code, its own short-lived node process): it re-hashes the admitted input file, then writes `attempt/in/task.json` (the Q2 seam columns) and `attempt/in/bundle.json` (card: the fact pack wrapped as `RQ_AGENT_BUNDLE_V1` with the market's registry view; check: the bundle itself). A changed input is `STAGE_INPUT_SHA_MISMATCH`, no node is `STAGE_UNAVAILABLE`, both BLOCKED_DETERMINISTIC.
- **Result mapping.** An `RQ_AGENT_RESULT_V1` result.json (exit 0) is mapped by `agentseam.map_result`: DONE is SUCCESS; WAITING with `WAITING_CREDENTIAL|WAITING_QUOTA|WAITING_EXTERNAL` is class A|Q|E; RETRY is T3 (with `retry_after_s`); DEFER is READY again after 30 min without spending a budget; BLOCKED_DETERMINISTIC is D (remediation file); anything else is D `RESULT_STATUS_INVALID`.
- **Completion.** `rq-complete` completes `AI_REVIEW_CARD` and `AI_CHECK` tasks only on the consumer's own re-validation: `cli.js validate` re-runs the agent's deterministic validators (card, idea records, check report, pack firewall, prompt admission, model, shas) over the result against the staged task and bundle. The `validator` block the agent may have written is never read. A missing node, a crash, a timeout or unparseable output is BLOCKED_DETERMINISTIC `VALIDATOR_UNAVAILABLE`; an invalid result is `VALIDATOR_NOT_OK`. Not re-checked by the consumer: the per-call ledger match (EM-04), which needs the gateway ledger.
- **HK spool.** The HK task process is `spool-client.sh`, a child of `rq-consumer.service` (User=research-queue): it copies `in/` into `/var/lib/rq-spool/in/<task>-a<n>` and waits for `out/<task>-a<n>`. `rq-agent.service` (User=rq-agent, `IPAddressDeny=any`, AF_UNIX only, `TemporaryFileSystem=/var/lib:ro` with only the spool's `in` read-only and `out` writable) is a oneshot started by `rq-agent.timer` (hours 10 to 21, every 5 minutes); each run drains the spool and exits. `rq-agent` is not in group `rq` and has no path to the queue database or its state; the gateway socket belongs to group `rq-agent`. No polkit, no sudo. Pause: the root pause tick freezes `rq-consumer.service` and `rq-agent.service` and writes `in/.pause`, which stops a drain. A spool timeout is a T1 interruption (`SPOOL_TIMEOUT`), an agent crash is D `AGENT_EXIT_<n>`.
- Linux launches `run-agent.sh` (rootless container) with the same staged `in/`; it publishes `result.json` to the attempt directory.
