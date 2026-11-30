# Judgment desk install notes (NOT installed; default OFF)

Spec: `JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1_FREEZE_1` (sha 0fbcbc0f) + `NOTE_1` (47af057a). Code: `services/judgment-desk/`. Config: `config/judgment_desk.v1.json` (shipped `enabled: false`).

This repo is PUBLIC. It holds code, config and synthetic fixtures only. The archive, fact packs, the Owner's questions and account holdings live in the QRP var on the desk host and never enter the repo.

## What ops sets at install (none of it is done by this change)

1. A system user `qrp-judgment-desk`; the repo checkout at the path `ExecStart` names (read-only for that user).
2. The three directories of `judgment-desk.service` (export, playbooks, archive). The export and playbooks dirs are filled by an rsync from the producers and are read-only on the receiving side; the archive dir is the only writable place.
3. `JD_GATEWAY_SOCKET`: the research-queue gateway socket. The desk system prompt must be admitted there: put `node -e "console.log(require('./services/judgment-desk/prompt').systemPromptSha256())"` into `gateway.flash.admission_sha256` of a COPY of the config, and register the purpose the config names. The pro tier (a second try after two failed validations) needs its own quality gate; leave `modelAttempts.pro` at 1 only if that gate is available, else set it to 0.
4. Class A needs no config: the PLAYBOOK_STATE_V1 files of V6 playbook A (NOTE_1 section 1) are synced to the playbooks dir. Classes B..I are lists of `JD_EXPORT_FACTS_V1` files under the export dir (`sources` in the config); a class with no file is MISSING with a named reason and the desk answers around it.
5. Switch ON is a separate step (`enabled: true` in the installed copy of the config) that waits for plan-coord.

## Host-side evidence for JD-8 layer 3

`deploy/judgment-desk/host_evidence.sh <repo-checkout> <scratch-dir>` applies the same directives as the unit through a transient user unit and records: a write into the read-only export dir and playbooks dir refused, a write into the archive allowed, a write anywhere else refused, a TCP connection refused with only AF_UNIX available, a start with a DB account or an exchange key in the env refused, a clean start inside the sandbox reaching OFF, and the same start outside the sandbox refused because the read-only dirs accept a write.

## Daily check

`services/judgment-desk/input-source-check.js` (`checkLedgerSources`): feed it each ledger's input-source list and the archive dir; an input source inside the archive is an alert. Ops wires the lists; the check is pure.

# M15 ask agent (minimal build; NOT installed; default OFF)

Spec: `AGENT_SPEC_FREEZE_1` (body sha256 f6f50d00) + `V5_REUSE_MAP_FREEZE_1` (f8108288). Code: `services/judgment-desk/ask/`. Config: `config/ask_agent.v1.json` (shipped `askEnabled: false`, no admission). Unit: `qrp-ask.service`.

## Install, OFF (ops-coord, by 12-04 18:00; nothing deploys from 12-04 18:00 until V6's first-day pass)

1. The Owner, as root, runs `OWNER_QRP_ASK_INSTALL.sh` (coordinator artifacts, `ops/owner-codex-queue/m14-m15-build-1201/`): `--check` (changes nothing), `--apply` (extracts the merged sha to `/srv/research-lane2/qrp-ask/code/<sha>`, copies the OFF config, creates `export/`, `playbooks/` and `archive/`, installs the unit to `/etc/systemd/system`, enables it, then reads back), `--readback` and `--rollback` (disable, stop, move aside; never deletes). The readback covers the unit sha, the `systemctl show` sandbox properties, a loopback ask answering `{"status":"OFF"}`, 0 archive records and the system-scope host evidence. `install_qrp_ask.sh` is superseded and only points there.
2. The unit is a **system** unit running as `kayla`. The gateway socket is kayla's `/run/user/1000/rq-gw.sock`, and on this host only the system manager applies the sandbox: a `--user` manager skips ReadOnlyPaths / ProtectSystem and does not enforce IPAddressDeny (measured 12-01). Without the sandbox the guard refuses to start, because the export dir accepts a write.
3. Host evidence (AG-17 layer 3): `SD_SCOPE=--system deploy/judgment-desk/ask_host_evidence.sh <code-dir> <scratch-dir>`, as root (it never calls sudo; `--apply` runs it). Exit 0 means every check passed. The `--user` run of 12-01 is INCONCLUSIVE by design (exit 2).

## Inputs ops names (each missing one is a named MISSING class; the rest still answers)

- `export/qrp/research_capital_v1.json`: `research-capital-export.service` (this dir, a template like `master-table.service`) runs the exporter on `/srv/research-lane/qrp/var/ledger/research` and the newest table in `/srv/research-lane/master-table/live`. It has no timer of its own: `master-table.service` starts it with `OnSuccess=`, so it follows each run of the existing hourly master-table timer (installed with that timer, per `deploy/master-table/INSTALL.md`). It keeps every row and trims fields by its stated TRIM_RULE; a missing required ledger stops it.
- `export/ashare-v6/ta_candle_facts_v1.json` (M14, m14-ta-build): `TA_CANDLE_FACTS_V1` {schema, asOf, dataCutoff, talibVersion, rows[{securityId, session, fn, nameZh, directionSign, confirmedAfterClose, talibVersion, inputBarSha}]}. Only HIT rows are read (a row without `status` counts as HIT).
- `export/ashare-v6/security_names_v1.json` (V6): `SECURITY_NAMES_V1` {schema, asOf, names[{tsCode, name}]}. Without it, 6-digit codes still resolve; names do not.
- Class B (market state): `export/ashare-v6/market_state_cn_v1.json`, the V6 MARKET_STATE_CN export (Ashare-V6 PR #179, `scripts/export-market-state-cn.js`, switch `V6_MARKET_STATE_EXPORT` default OFF; plan-coord ruling (a) 12-01). One fact per business_date, the row that was live (the earliest evening row); fields a row lacks are null with a reason and are never filled. `config/ask_agent.v1.json` lists it in `sources.B` (the desk's own `config/judgment_desk.v1.json` keeps `sources.B` empty, as the JD_SOURCES_E test pins it, until plan-coord rules on the desk); the agent packs the latest `stateSessions` (20) sessions and the program lists the latest session's null fields as 「数据缺失」. Class D (rule texts) is ops-coord's sync.

## Switch ON (12-05, ops-coord, only after V6's first Linux day passes)

1. The gateway admits the ask system prompt. Add an entry to `config/research_queue_prompt_admissions.v1.json`: prompt_id `RQ_PROMPT_ASK_AGENT_V1`, the sha from `askPromptSha256()`, purposes `["RQ_AGENT"]`, state `ADMITTED`, an `admission_basis`. Merge it, deploy it to the gateway's `code/current`, and restart the gateway.
2. Make a new copy of the installed config with `askEnabled: true` and `gateway.flash.admission_sha256` set to that sha (the config refuses any other sha). Then run `sudo systemctl restart qrp-ask.service`. `modelAttempts.pro` stays 0 until the RQ_AGENT_PRO_FALLBACK quality gate is available.
3. Run the live smoke: 5 questions, one per class, with `qrp-ask "<问题>"`. Then run `cli.js retry-stats` over the archive (AG-21 on live outputs).

The `ask` and `retry-stats` subcommands, when run outside the unit, must be started with `env -u PWD`: the shared guard refuses a variable named `PWD`.
