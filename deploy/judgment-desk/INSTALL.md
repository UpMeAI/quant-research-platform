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
