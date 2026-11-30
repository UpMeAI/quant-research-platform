# QRP monthly pause re-check user timer

This package ships `qrp-pause-recheck.service` and
`qrp-pause-recheck.timer`. Ops-coord installs them only after Packages A and B
are reviewed and merged. The service runs as the existing `kayla` user; it is
not installed or enabled by this change.

## Paths and ownership

- Code: `/srv/research-lane/research-queue/code/current`
- Data root: the reviewed `QRP_DATA_DIR`
- Environment file: `%h/.config/research-queue/pause-recheck.env`
- User units: `qrp-pause-recheck.service` and `qrp-pause-recheck.timer`

Before enabling the timer, ops-coord creates these empty directories below
`QRP_DATA_DIR`, owned by `kayla:kayla` and mode `0750`:

```text
research/promotion/results
research/promotion/terms
research/promotion/observed
research/pause-recheck
```

For example, after independently confirming the reviewed value of
`QRP_DATA_DIR`:

```sh
install -d -m 0750 -o kayla -g kayla "$QRP_DATA_DIR/research/promotion/results"
install -d -m 0750 -o kayla -g kayla "$QRP_DATA_DIR/research/promotion/terms"
install -d -m 0750 -o kayla -g kayla "$QRP_DATA_DIR/research/promotion/observed"
install -d -m 0750 -o kayla -g kayla "$QRP_DATA_DIR/research/pause-recheck"
```

Create `%h/.config/research-queue/pause-recheck.env` as `kayla`, mode `0600`.
It contains reviewed paths only, including `QRP_DATA_DIR`, the queue inbox and
state directories, and the frozen template id and sha256. It contains no
provider credential.

The observed-file producer is intentionally outside this package. When a
paused row has no current-month observed file, the program records
`OBSERVED_MISSING`, does not call the promotion engine for that row, and does
not treat the unknown state as a failed re-check. The per-market monthly
research-budget values are also not frozen here; a budget-dependent row stays
`OBSERVED_MISSING` until an authoritative producer supplies them.

## Install and verify

Run only after the merged code tree, reviewed data directories, and environment
file are present:

```sh
install -m 0644 deploy/research-lane/pause-recheck/qrp-pause-recheck.service ~/.config/systemd/user/
install -m 0644 deploy/research-lane/pause-recheck/qrp-pause-recheck.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemd-analyze --user verify ~/.config/systemd/user/qrp-pause-recheck.service ~/.config/systemd/user/qrp-pause-recheck.timer
systemctl --user enable --now qrp-pause-recheck.timer
systemctl --user status qrp-pause-recheck.timer
```

The PR performs none of these operations. Runtime verification is separate
from static unit acceptance and remains pending until ops-coord installs the
reviewed Package A program and observes a real monthly slot.

## Manual pauses (MANUAL_PAUSE_V1)

A pause ruled by hand has no PROMOTION_RESULT_V1 record. It is listed from
`$QRP_DATA_DIR/research/pause/manual/*.json` (strict `MANUAL_PAUSE_V1`: exactly
`schema`, `row_id`, `ruling_path`, `ruling_sha256`, `reasons[]`, `trigger
{kind, condition}`, `paused_at`; any other shape is reported as
`INPUT_INVALID:MANUAL_*`, never skipped). `ruling_path` is relative to
`$QRP_DATA_DIR/research/pause/rulings/` (on Linux
`/srv/research-lane/qrp/var/ledger/research/pause/rulings/`); the monthly run hashes
that file and reports `RULING_FILE_UNREADABLE` when it is absent and
`INPUT_INVALID:RULING_SHA_MISMATCH` when the hash differs. Valid entries are
listed each month as source `MANUAL`, state `MANUAL_PAUSE_STANDING`, with the
trigger condition. The program never resumes a manual pause; resuming is a
ruling, and the entry file is moved aside by ops-coord when that ruling is made.
Ruling text stays in var, never in this public repository.

Install of the first entry (`ie-shadow-e1`), run by ops-coord only:

```sh
install -d -m 0750 -o kayla -g kayla "$QRP_DATA_DIR/research/pause/rulings"
install -d -m 0750 -o kayla -g kayla "$QRP_DATA_DIR/research/pause/manual"
# copy both ruling files byte for byte, then verify before installing the entry
cd "$QRP_DATA_DIR/research/pause/rulings"
echo 'e288f079af391192ba1529eb3be7736b28fabaaf5c2ae3bfece3ce6236b0c11e  IE_STUDY_RULING_20261130_NOTE_1.md' | sha256sum -c -
echo 'df8a60ecd42f2051defbe310218f3496fc8de376d0be6b68495c5dd0bf2898c8  IE_STUDY_RULING_20261130.md' | sha256sum -c -
install -m 0640 -o kayla -g kayla deploy/research-lane/pause-recheck/manual-pause/ie-shadow-e1.json "$QRP_DATA_DIR/research/pause/manual/ie-shadow-e1.json"
```

The parent ruling `IE_STUDY_RULING_20261130.md` is copied and verified as
evidence beside the note; the entry binds the note only. `paused_at` records
the NOTE_1 freeze time (2026-11-30T12:11:53+08:00).
