# Ops-coord install procedure — PROPOSED

Do not install until plan-coord has signed `JOIN_MAP_V1.proposed.json`, supplied
its exact SHA-256 and accepted the #159 PR. Codex does not run these commands.

The checked-in service is a template. Replace `@QRP_REVIEWED_SHA@` exactly once
with the accepted 40-lower-hex commit; never use a branch, tag, `current`, or a
symlink. The template path
`/srv/research-lane/research-queue/code/@QRP_REVIEWED_SHA@` renders to the
immutable tree for the exact reviewed QRP commit and is used for both
`WorkingDirectory` and `ExecStart`.

Before rendering, refuse unless the code root and every parent are real
directories, the root basename is the exact reviewed QRP commit, every tree
entry matches the independently approved tree manifest, and `sha256sum -c`
reports no missing or extra entry. Verify the reviewed owner and mode for every
entry (no group/world-writable entry), the manifest's executable bits, the
tree-manifest SHA-256, and its binding to the accepted commit. Render in a new
private staging directory; reject any remaining `@QRP_REVIEWED_SHA@` or
`/code/current`. Record the rendered unit's SHA-256, install those exact bytes,
then read back and verify the same SHA-256 before `daemon-reload`.

The runtime prerequisites remain fail-closed: the reviewed deploy commit must
replace every `PINS_NOT_SET`, bind the signed `JOIN_MAP_V1` SHA-256 and rev-F
freeze bytes, and pass rev-F T01 byte identity. The authoritative config must
still refuse before the QRP_VAR switch. A scratch-config `--check` against the
real frozen inputs must exit 0 with `NEW_REV` on a fresh root (the first revision after the frozen one); `NO_CHANGE`
holds only from the second run on, after one real service run has published that revision. No timer is enabled otherwise.

1. Copy the signed config bundle, `config/master-table/*` of the reviewed release tree (the deploy-pins commit), into a
   new staging directory under `/srv/research-lane/master-table/config.next`. The bundle is pinned twice: `pins.py` binds
   the frozen rev 102 JSON (`3a132b09…`), MD (`7743ca3d…`), the signed `JOIN_MAP_V1.json` (`5b5f38b5…`) and the T_start
   registry (`6deeae3f…`); `PINS_V1.json` lists every file's sha256 and role, and `SHA256SUMS` covers the rest (freeze
   manifest `7217b098…`, registry seed `ec27c0a3…`, config template). Verify it there with
   `sha256sum -c SHA256SUMS`; abort on any mismatch. Create `MASTER_TABLE_CONFIG_V1.json` from
   `MASTER_TABLE_CONFIG_V1.json.template` (set only `qrp_commit` to the release commit; keep `qrp_var_authoritative`
   false) and atomically rename the directory to the reviewed config directory only after all hashes pass.
1a. Seed the row registry before any run: copy `config/master-table/ROW_REGISTRY_V1.seed.jsonl` (sha256 `ec27c0a3…`, the
   `freeze/build_freeze.py` output `ROW_REGISTRY_V1.jsonl`; one `FROZEN_REV102` line per frozen row, empty joins) to
   `/srv/research-lane/master-table/state/ROW_REGISTRY_V1.jsonl` (mode 0644, directory `state` 0755).
   Check the line count equals the frozen row count (107 for rev 102) and the sha256. Do not seed from the
   proposed join map: a seed whose lines carry joins would hide records the signed map left unjoined. Without a seed
   the runner refuses with `ROW_REGISTRY_NOT_SEEDED` (exit 3) and writes nothing.
2. Copy `master-table.service` and `master-table.timer` to
   `~/.config/systemd/user/`, then run `systemctl --user daemon-reload`.
3. Keep `qrp_var_authoritative` false before the 2026-11-25 12:30 CST QRP_VAR
   switch. A pre-switch invocation must refuse `QRP_VAR_NOT_AUTHORITATIVE`.
4. From a scratch root, run `run_master_table.py --check --config <staged>`.
   Against the real frozen inputs it must exit 0 with `NEW_REV` (rev 103); inspect the
   proposed `run_status.json` and do not publish any file on failure. The generated Markdown must
   contain the frozen rev 102 MD (SHA-256 `7743ca3d…`) byte for byte between the `FROZEN_REV102_BEGIN` and `_END`
   markers; the runner's `SELF_CHECK_MD` enforces this on every new revision (rev 102 byte check).
5. After the 12:30 switch and all checks, set only
   `qrp_var_authoritative: true` in the reviewed install config, re-hash it,
   start one service run, and verify the live/rev bytes and `run_status.json` (`NEW_REV`); a second run must report
   `NO_CHANGE` and leave every file except `run_status.json` byte-identical.
6. Only then run `systemctl --user enable master-table.timer` followed by
   `systemctl --user start master-table.timer`. Verify the next trigger is at
   `:17`; verify the service has no secret environment and enforces offline
   operation with `RestrictAddressFamilies=AF_UNIX` and `IPAddressDeny=any`.

Rollback disables and stops the timer, restores the prior immutable config
directory, and leaves already-written 0444 revisions untouched for audit.

## F11: round disclosures and the review coverage join (opt-in, install after the master-table install)

- `post_round_root` (default `/srv/research-lane/rf1116-mining/post-round`, also in `allowed_roots`): a row whose ledger record
  carries `round_id` shows `<root>/<round_id>/PROMPT_DEFECT_*.json` in `ledgerOverlay.disclosures` and in the Markdown section N.
  An unreadable file shows `WAITING_DISCLOSURE`; the root absent shows `MISSING`. Read-only, no new unit.
- `review_coverage` `{ "week_file": <REVIEW_LOOP_WEEK_<week>.json on Linux>, "map_file": <REVIEW_COVERAGE_MAP_V1 json> }` (both under
  `allowed_roots`): `ledgerOverlay.reviewCoverage` and Markdown section O list, per loss-cause finding (F04 F05 F06 F07 F10 F13 F16 F18 F22),
  the covering rows or `NO_COVER`. No map file = `UNKNOWN: COVERAGE_MAP_ABSENT`. The map is a declaration:
  `{"schema":"REVIEW_COVERAGE_MAP_V1","rows":{"<row id>":{"ledgerIds":[strategy_ref...],"triggerIds":["F22",...]}}}`.
  Neither key set and no `round_id` in the ledgers: output is byte-identical to before.
