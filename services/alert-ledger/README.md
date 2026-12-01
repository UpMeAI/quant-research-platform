# Alert ledger

This is the single store for business-logic and data-quality alerts. It implements REQUIREMENT_ALERTS_ON_PAGES_V1 (sha256 `35c108d6`), acceptance AL1–AL9, under design §3 监控 and §0.1.

- Producers write each alert once, through this library (AL1).
- Feishu text, the desk and QRP `#strategies` read the same file and fold it with the same rules. None of them recomputes or re-decides an alert (AL1, AL5).

| File | Use |
|---|---|
| `index.js` | The Node library, for QRP research-api and the desk. |
| `alert_ledger.py` | The Python twin (standard library only, Python ≥ 3.8), for the q137 sender hook and Feishu text. |
| `tests/alert_ledger.test.js` | Holds both libraries to the same fixture and to each other's ledgers. |

## Runtime location (Linux)

The proposed directory is `/srv/qrp-var/alerts/`. Override it with `QRP_ALERT_LEDGER_DIR`. ops-coord confirms the path when the producers are installed.

| Path | Content |
|---|---|
| `/srv/qrp-var/alerts/ledger.jsonl` | Alert events. Append-only. |
| `/srv/qrp-var/alerts/heartbeat.jsonl` | Writer heartbeats: one line per producer run. Append-only. |

How each consumer reaches the files:
- **Writers** (q137 hook, freshness sweep, V6 checks, smartflow checks) need write access to this directory only.
- **QRP research-api** reads it read-only. Today the research web is served from a read-only mirror, so the al-qrp-strategies builder picks the mount or mirror path and passes it as `QRP_ALERT_LEDGER_DIR`.
- **The desk on HK** reads a copy brought over by the Linux→HK transport. That transport is a separate row. It must copy both files, and copy them append-safely: it only ever extends the copy, and never rewrites it in place.

Never edit, truncate or rotate the files in place. If a ledger has to be retired:
1. Move it aside as `ledger.jsonl.aside-<YYYYmmddTHHMMSS>`.
2. The next producer run starts a new one and re-fires whatever is still firing.

## Event line (`qrp.alert_ledger.event.v1`)

```json
{"schema":"qrp.alert_ledger.event.v1","event":"OPEN","id":"al_<20 hex>","at":"2026-12-02T03:55:00.000Z",
 "producer":"q137","check":"business.switch_contradicts_signed","subject":"crypto.c17.shadow_switch",
 "class":"business","severity":"critical","market":"CRYPTO",
 "affected":{"kind":"strategy","ids":["C17_SHADOW"]},
 "title":"Shadow switch is OFF but its signed value is ON","evidence":"q137/evidence/switch/20261202T0355Z.json"}
```

| Field | Rule |
|---|---|
| `event` | `OPEN` (first fire), `SEEN` (re-fire: refreshes last-seen) or `RESOLVED`. |
| `id` | `"al_" + sha256(check + "\n" + subject)[:20]`. It is deterministic, so a re-fire updates the alert instead of duplicating it. Readers recompute it and reject a mismatch. |
| `at` | ISO-8601 UTC with `Z` and at most milliseconds. |
| `producer` | Matches `[a-z0-9][a-z0-9._-]{0,63}`. |
| `check` | Matches `[a-z0-9][a-z0-9._:-]{0,127}`. Prefix it with the class, e.g. `data.export_late`. |
| `subject` | 1–256 characters, no newline. It is the thing the check fired on. |
| `class` | `business` or `data`. |
| `severity` | `critical`, `warning` or `info`. |
| `market` | `CN_A`, `US_EQUITY` or `CRYPTO` (the QRP adapter ids), or `MULTI` for cross-market or unattached. |
| `affected` | `{kind: strategy\|book\|none, ids: [...]}`. `ids` is non-empty unless `kind` is `none`. Pages attach the alert to these strategy rows or book cards. `none` goes to the "not tied to a strategy" list. |
| `title` | 1–200 characters. |
| `evidence` | A pointer of 1–1024 characters: a path or URL. |

`RESOLVED` lines carry only `schema, event, id, at, producer, check, subject`.

**Heartbeat line (`qrp.alert_ledger.heartbeat.v1`):** `{"schema":"qrp.alert_ledger.heartbeat.v1","producer":"q137","at":"…Z"}`.

## Writer API

The Node and Python calls match. In Python the names are snake_case and `producer`, `at`, `check` and `firing` are keyword arguments.

| Call | Effect |
|---|---|
| `fire(dir, alert, {producer, at})` | Writes `OPEN` when the id is not open, otherwise `SEEN`. |
| `resolve(dir, {check, subject}, {producer, at})` | Writes `RESOLVED` only when the id is open, and returns whether it wrote. |
| `reconcile(dir, {producer, check, at, firing})` | The normal producer call: one call per check run. It fires everything in `firing` (all of the same `check`), resolves every open alert of that check that is not in `firing` (AL7), then stamps. |
| `stamp(dir, {producer, at})` | Appends a heartbeat. It also creates an empty ledger, so "fresh, nothing open" is readable. |

How each line is written:
- one `open(O_WRONLY|O_APPEND|O_CREAT)`, then one `write` of the whole line (at most 16 KiB), then `fsync`;
- no rewrite, no temp-file rename.

Invalid input throws `ALERT_LEDGER_INVALID:<field>`, and nothing is written.

**Concurrent producers:** two writers can race and both append `OPEN`. The fold treats the second one as a refresh, so the alert is not duplicated.

## Fold rules

Lines are folded in file order.

| Event | Id is not open | Id is open |
|---|---|---|
| `OPEN` / `SEEN` | Starts a new episode: `first_seen = last_seen = at`. | Refresh. If `at` ≥ `last_seen`, then `last_seen = at` and the descriptive fields come from this event. An older `at` is ignored. |
| `RESOLVED` | Ignored, and counted in `ignored_resolves`. | The episode gets `state = RESOLVED` and `resolved_at = at`, and moves to history. |

- A resolved id that fires again opens a new episode with the same id.
- **Malformed line:** any complete line that is not a valid event (bad JSON, bad schema or field, or an id mismatch) makes the whole ledger `UNREADABLE` with `LEDGER_MALFORMED_LINE:<n>`. This fails closed, per §0.1.
- **Partial last line:** a trailing line with no newline is a write still in progress. It is skipped and reported as `partial_tail: true`.

## Reader API

The call is `readLedger(dir, opts)` or `readLedgerFiles({ledger, heartbeat}, opts)`. The options are:

| Option | Default | Meaning |
|---|---|---|
| `now` | — | Pass it explicitly in tests. |
| `staleLimitMinutes` | 30 | |
| `historyDays` | 7 | Values below 7 are refused (AL7 requires ≥ 7 days). |
| `expectedProducers` | null | With a non-empty list, the age is that of the **oldest** last stamp among them, and a listed producer with no stamp makes the view `UNREADABLE`. With `null`, the age is that of the newest stamp of any producer. |

It returns `qrp.alert_ledger.view.v1`:

| status | reason | age_minutes | open / history | can_say_none |
|---|---|---|---|---|
| `FRESH` | `null` | int ≤ limit | Lists. Open is newest `first_seen` first; history is newest `resolved_at` first, within `historyDays`. | `true` only when open is `[]` |
| `STALE` | `STALE_OVER_LIMIT` | int > limit | The lists as last written. The page shows them under a 「告警源 N 分钟未更新」 banner. | `false` |
| `UNREADABLE` | `LEDGER_MISSING`, `HEARTBEAT_MISSING`, `LEDGER_MALFORMED_LINE:n`, `HEARTBEAT_MALFORMED_LINE:n`, `NO_STAMP_FOR_PRODUCER:p`, `NO_STAMPS`, `*_READ_ERROR` | `null` | `null` (never `[]`) | `false` |

A page may say "no open alerts" only when `can_say_none` is true (AL6).

Every record has these fields: `id, check, subject, class, severity, market, affected, title, evidence, producer, first_seen, last_seen, state, resolved_at`.

`consumerView(view)` and `consumer_view(view)` reduce a view to the status, `[id, state]` for open alerts and `[id, state, resolved_at]` for history. That is what AL5 compares across Feishu, the desk and QRP.

## AL5 fixture

The fixture lives in `tests/fixtures/alert-ledger/al5-v1/`. Pin it by the QRP commit sha plus `SHA256SUMS` in that directory, which covers every file there. It contains:
- `ledger.jsonl` and its variants (`_corrupt`, `_partial_tail`, `_all_resolved`);
- `heartbeat.jsonl`;
- `expected.json`: nine cases, each with its input, the expected view (records by key from `records`) and the expected `consumer` output.

The desk, QRP and Feishu-text builders each add a test that renders every case and asserts these two things:
1. The ids and states shown equal `consumer`.
2. An `UNREADABLE` or `STALE` case is never rendered as "no alerts".

## Out of scope here

The following are separate rows:
- the producers: the q137 sender hook, freshness-sweep, V6 checks and smartflow checks;
- the Linux→HK transport;
- the desk panel;
- the QRP `#strategies` panel.
