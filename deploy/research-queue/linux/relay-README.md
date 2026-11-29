# Linux research-queue relay and TRL registrar

Files-only #137 delivery.  Nothing in this directory installs, enables,
switches, or deploys a unit.

The relay moves Linux fact packs locally, marks them through the QRP W05 front
door first, sends HK packs through the #132 forced-command gate, and returns
Linux/HK queue results to the one authoritative QRP var.  The registrar scans
only `<run>/outbox/trl-requests/<sha>.json`, invokes the pinned QRP CLI, and
publishes the matching sibling `inbox/trl-receipts/<sha>.json` create-only.

Both runners distinguish the migrated var root
`/srv/research-lane/qrp/var` from the ledger front-door data directory
`/srv/research-lane/qrp/var/ledger`.  Before a live pass they require the
authority marker, equal full-var manifests, a Mac-read-only proof, and one
writable Linux var.  Named refusals are `QRP_VAR_DUAL_WRITABLE` and
`QRP_VAR_MANIFEST_MISMATCH`.

Ops-coord installs one names-only env file from `relay-env.example` mode 0600.
The QRP checkout is exactly `/srv/research-lane/qrp/code/<pinned-sha>` where
`pinned-sha` is the full 40-lowercase-hex Git SHA-1 commit; its actual Git HEAD
must equal that pin and its tracked worktree must be clean. SHA-256 evidence
and content identities remain full 64-lowercase-hex values.
The HK target is exactly `root@smartflow-hk`.  No secret is in the examples.
`RQ_SEEN_MARK_QRP_ROOT` is empty and removed from the marker's environment;
the relay alone calls `review_pack_seen.js`.

The production authority marker, the two var manifests, and the Mac-mode proof
are fixed to the paths in `relay-env.example`.  They and all critical queue
files are opened through nonsymlink directory file descriptors with
`O_NOFOLLOW` and inode checks.  The proof binds the exact Mac var path, not a
caller-provided path.  An existing TRL receipt never bypasses the registrar:
the idempotent CLI runs and its exact bytes must match the existing receipt.

Read-only/pre-switch modes:

Amendments 5 and 6 route both units' failure events through the single
`relay-alert@.service` trigger into the canonical #122/#126 checks and agent.
The trigger has no sender, secret, network call, or business decision. Both
jobs retain only the old #122/#126 `RUNNER_READY` staging condition and their
native QRP authority checks; sender maintenance cannot silently skip either
business workload and `OnFailure=` remains attached. The trigger refuses unless
the separate create-only `Q137_RELEASE_READY` and `SENDER_AUTHORITY` are
descriptor-safe regular files; the successor release/config/env hashes match;
the Mac/Linux sender count is zero/one; the agent timer is active; and mode is
explicitly `NO_EGRESS` or `LIVE`. A disabled timer or an enabled timer whose
service has never run is `NOT_APPLICABLE`, including while inactive; a prior
failure remains alerting.
`relay-alert-successor.py` builds a complete immutable canonical successor;
the projection, rules, guard, state tool, units, tests, runbook and all input
and output modes/hashes are part of one deterministic manifest rather than a
post-build overlay. Its scoped canonical check also emits the persistent
`infra/self/q137-alert-wiring` finding when an installed `OnFailure=` target is
missing or an enabled #137 timer has no frozen rule. Status JSON is accepted
only with the exact producer field set; missing, unknown, malformed, or
future-time values fail closed.
The self-audit finding uses the separate frozen `qrp-alert-self-audit` rule, so
removing either runtime rule cannot suppress the wiring incident in the
canonical agent. `relay-alert-integration-test.py` binds the actual pre-overlay
rules, secret-sentinel no-egress path, and Mac-state reconcile-to-agent replay.
The final reconcile happens only after Mac bootout and all Linux state writers
are quiesced, and atomically exchanges a fresh tree at the canonical state
path before the successor agent or pointers become live. Checks, five-machine
probe and sender therefore keep one namespace. NO_EGRESS refreshes a private
copy and never advances live sender state. Divergence/watchlist records use one stable ID per episode
with bounded count/bytes. The transient
Linux harness runs OnFailure → scoped checks → the real canonical agent with a
scratch `dry-run` MODE and AF_UNIX-only service sandbox.

Host sandbox limit (measured 2026-11-29 on the Linux V6 host, Ubuntu 24.04,
systemd 255, `kernel.apparmor_restrict_unprivileged_userns=1`): the user
manager cannot build the mount namespace for user units, so the units'
`ProtectSystem`, `ProtectHome`, `ReadWritePaths` and `PrivateTmp` lines are
not enforced on this host (a write outside the RW paths succeeded). Keep them
only as defense in depth. NO_EGRESS rests on seccomp
`RestrictAddressFamilies=AF_UNIX` (enforced; an `AF_INET` socket is refused)
plus `agent.py run --dry-run`; live-state isolation rests on `ALERTS_STATE`
and on `prepare-no-egress-state` writing only under its StateDirectory.

The trigger's manifest-bound dispatcher rechecks the guard and routes by the
create-only authority mode: `NO_EGRESS` invokes the canonical agent with
`--dry-run` inside an AF_UNIX-only unit, while `LIVE` alone may invoke the
normal canonical agent service. The successor binds distinct dry-run and LIVE
config identities, both QRP timers, executable readback/promotion tools and
exact prior-pointer rollback evidence.

```text
relay-run.py --dry-run
relay-run.py --shadow-root /srv/research-lane/scratch/q137-shadow/<cycle> --no-upload
```

The first only inventories names/hashes and W05 settings.  The second pulls HK
and copies Linux returns to the stated scratch root; it never marks or uploads.
Compare its JSON with the Mac snapshot using `relay-compare.py`.  Compare direct
Mac and isolated-Linux registrar fixture receipts using
`trl-registrar-compare.py`; bytes must be identical.

Live status files have closed schemas with `lastOkAt`, `rc`, counts and an
error.  Logs are fixed under `/srv/research-lane/ops-logs/`.  `rc != 0` is an
alert and never triggers a permissive fallback.

Deterministic acceptance is described in the task's frozen acceptance and
amendments.  Run it only on Linux/old MBP.  The real-rsync form capture is
`relay-capture-forms.py`; its two captured commands are frozen in
`FORMS_FROM_137.md` for #132.

## ops-notify@.service (Monday-chain F1, plan-coord ruling 0ca8b36b)

`ops-notify@.service` is the `OnFailure=ops-notify@%n.service` target used by the
#131 weekly review-loop unit and the #133 research-web origin/tunnel units. It is a
thin template with the same canonical command and env file as `relay-alert@.service`
(guarded `q137_dispatch.py`: NO_EGRESS shadow before the #137 switch, LIVE after), so
there is one sender and no new channel. It has no `Condition*=` and no `-` prefixes:
a missing env file or dispatcher is a loud unit failure, never a silent skip. No
`OnFailure=` (no loops), no `[Install]`. Install as a plain user unit next to
`relay-alert@.service`. Acceptance: `python3 -m unittest ops-notify-test` (unit
syntax, static OnFailure wiring, no-network dry run: one dispatch record per failing
unit; missing dispatcher fails loudly).
