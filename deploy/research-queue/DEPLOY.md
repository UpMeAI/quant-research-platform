# Research queue install (AUTONOMOUS_RESEARCH_QUEUE_V1, Q1)

For ops-coord. Nothing here is installed by the PR. Template admission remains governed by the SHA-pinned entries in `config/research_queue_template_pins.v1.json`. Contract: `docs/contracts/RESEARCH_QUEUE_V1.md`.

## Linux (user units, kayla, linger)

1. Code: `git archive <sha> | tar -x -C /srv/research-lane/research-queue/code/<sha>/` and `ln -sfn <sha> /srv/research-lane/research-queue/code/current`. The full tree is required because the consumer CLI loads `services/`, `independent-verifier/`, `adapters/`, `packages/`, `schemas/` and `config/` from the same SHA.
2. Config `~/.config/research-queue/rq.json` (host `LINUX`, `env_allowlist` must carry `RQ_AGENT_IMAGE`, `XDG_RUNTIME_DIR` and `DOCKER_HOST` for the agent launcher; on both hosts `node_bin` (HK: `/opt/node22/bin/node`) is used by the consumer to stage inputs and to re-validate results, and HK sets `spool_dir` `/var/lib/rq-spool`, `root` `/srv/research-lane/research-queue`, `state_dir` `~/.local/state/research-queue`, `templates_path`, `pins_path`, `blackouts_path` under `code/current/config/`). Production must set `blackouts_path`; a missing, unreadable, invalid, or non-`RQ_BLACKOUTS_V1` file refuses claims with `BLACKOUTS_FILE_UNUSABLE` instead of falling back to no blackouts. `python3 -m rq --config <file> env-manifest > install-manifest.json`, then set `install_manifest` in the config: every start refuses on a mismatch (exit 78).
3. Build the keyless Linux AQ image from the same merged commit with `research-queue-ai/linux/build-image.sh`; it uses the local digest-pinned base, a `git archive` context, `--pull=false --network none`, writes `~/.config/research-queue/rq-agent-image.env`, and records the exact image ID. Re-freeze the install manifest after that environment exists.
4. `install -m 0644 linux/* ~/.config/systemd/user/`, `systemctl --user daemon-reload`.
5. Pause authority (RQ8): `systemctl --user disable --now rf1116-window-pause.timer`, then `systemctl --user enable --now rq-pause.timer rq-producer.timer rq-consumer.service`.
6. Cap proof (AQ-17L, outside V6 windows): `deploy/research-queue/cap-proof.sh LINUX` must print no failures; it also records whether `--cgroup-parent=research.slice` works for rootless containers.

## HK (system units, root, coordinator only; NET tasks only)

1. `install -m 0644 hk/rq.sysusers.conf /etc/sysusers.d/rq.conf; systemd-sysusers; install -m 0644 hk/rq.tmpfiles.conf /etc/tmpfiles.d/rq.conf; systemd-tmpfiles --create`.
2. Code: `git archive <sha> | tar -x -C /opt/research-queue/<sha>/`, then atomically select it with the `current` symlink. Config `/etc/research-queue/rq.json` has host `HK`, root `/var/lib/research-queue`, `process_pause_unit` `rq-consumer.service`, `spool_dir` `/var/lib/rq-spool`, and the manifest above.
3. `install -m 0644 hk/*.service hk/*.timer hk/research.slice /etc/systemd/system/`, `systemctl daemon-reload`, `systemctl enable --now rq-pause.timer rq-producer.timer rq-consumer.service`.
4. HK agent (Q3c): the agent runs as `rq-agent`, never as `research-queue`; the two meet only in the spool `/var/lib/rq-spool` (`in/` written by the consumer, `out/` written by the agent). Install, in this order:
   - `rq.sysusers.conf` no longer puts `rq-agent` in group `rq` (the queue tree is `2770 research-queue:rq`): after `systemd-sysusers`, run `gpasswd -d rq-agent rq` if the user already exists, and check `id rq-agent` shows no `rq`.
   - `rq.tmpfiles.conf` creates the spool (`0750`/`2750`/`2770`, owner `research-queue`, group `rq-agent`) and the gateway ledger directory `/var/lib/rq-gw` (`0700 rq-gw:rq-gw`) outside the non-searchable queue tree.
   - **`research-queue-ai/hk/rq-deepseek-gateway.service` now has `Group=rq-agent`; this supersedes `Group=rq` of #148**. Its ledger is `/var/lib/rq-gw/gateway.sqlite`; its socket `/run/rq-gw/rq-gw.sock` is group `rq-agent`. If #148's unit is already installed, replace it, `daemon-reload`, restart the gateway.
   - `install -m 0644 research-queue-ai/hk/rq-agent.service research-queue-ai/hk/rq-agent.timer /etc/systemd/system/`, `systemctl enable --now rq-agent.timer`. `rq-agent.service` is a timer-started oneshot that drains the spool and exits; do not enable it as a long-running service, and do not install a polkit rule or a sudoers entry.
   - Checks (AQ-17H/18/33/34): gateway starts keyed and keyless and can write `/var/lib/rq-gw/gateway.sqlite`; as `rq-agent`, the queue database and state dir are not readable; `research-queue` and `portfolio-desk` cannot read the key file or `/proc/<gw>/environ`; `rq-agent` can connect to the gateway socket while `research-queue` and `portfolio-desk` cannot; an external TCP connect from `rq-agent` fails.
   - As `research-queue`, run `node /opt/research-queue/current/services/research-queue-agent/cli.js stage` and `validate` against a scratch fixture. Both must resolve the full archived dependency tree before any timer is enabled.
   - Pause: the root `rq-pause` tick freezes `rq-consumer.service` and `rq-agent.service` (an inactive oneshot cannot be frozen, which is fine) and writes `/var/lib/rq-spool/in/.pause`, which stops a drain that starts later.
   - Pause identity (runbook review 11-30 P0-1): `rq-pause.service` stays root, because it freezes system units (no polkit, no sudoers). `pause-tick` on HK checks the research-queue install manifest's code, schema, python and executable as usual but requires user `root`, home `/root`; every other command keeps the manifest identity (exit 78 otherwise).
   - pm2 brake (P1-1, ruling `HK_AQ_PM2_BRAKE_RULING_20261129` + ops-coord 11-29): queue code never runs `pm2`. `install -m 0644 research-queue-ai/hk/rq-pm2-snap@.service research-queue-ai/hk/rq-pm2-snap@.timer /etc/systemd/system/`, `install -d -m 0755 /etc/systemd/system/rq-pm2-snap@admin.service.d`, `install -m 0644 research-queue-ai/hk/rq-pm2-snap@admin.service.d/10-root-owned-daemon.conf` into it, `daemon-reload`, `systemctl enable --now rq-pm2-snap@root.timer rq-pm2-snap@admin.timer`. Each instance writes `/run/rq-pm2-<owner>/pm2-state.json` (`RQ_PM2_SNAPSHOT_V1`, a projection without any pm2 env); the `PM2_RESTART` brake reads both and is UNKNOWN (claims closed) when either is missing, older than 180 s, or not `state: OK`. Both pm2 daemons on HK are root-owned (the `admin` drop-in records the probe), so both instances run as root with no capabilities and the homes read-only; the `admin` instance adds only `SupplementaryGroups=admin` to search `/home/admin`. The template also sets `ProtectKernelTunables`, `ProtectControlGroups` and `PrivateDevices`.
5. Cap proof (AQ-17H, 14:00-16:00 CST): `deploy/research-queue/cap-proof.sh HK`. Limits are the ops-coord plan (1 CPU, 512 MB, nice 19) and are confirmed here.

## Mac relay

`mac/com.upmeai.research-queue-relay.plist.template` (every 15 min), config `~/Library/Application Support/research-queue/relay.json` (optional; defaults match the desk outbox and the existing ssh aliases). It ships fact packs from `rq-relay-outbox/{linux,hk}/REVIEW_AI_FACT_PACK_V1/` to each host's `inbox/fact-packs/` and pulls each host's `outbox/*.json` into the QRP `var/research-queue-return/<host>/`, verifying by sha256 both ways. No new keys. W05: before a pack is pushed its SEEN mark is written into the QRP trial ledger by `node apps/research-cli/review_pack_seen.js mark --file -` (needs `QRP_PRODUCT_MILESTONE_AUTHORITY` in the launchd environment; `relay.json` may carry `"seen_mark": {"qrp_root": "...", "node": "..."}`); a pack that cannot be marked is not pushed (`failed ... SEEN_MARK_FAILED:<code>`) and is retried on the next pass. A host that also wants to mark what its producer admits sets `RQ_SEEN_MARK_QRP_ROOT` (and optionally `RQ_SEEN_MARK_NODE`) for `producer-tick`; without it the producer marks nothing.

## Heavy runs

`T-HEAVY-Q0-LANE-V1-LINUX` and `T-HEAVY-LAB-E2E-V1-LINUX` remain inadmissible until plan-coord adds their template pins. Their request names only a sealed `spec_sha256`; the supervisor reads `inbox/heavy-specs/<sha>.json`, verifies the bytes, pins, programmatic preconditions, binary-GiB floor and driver evidence, then `rq-complete` alone decides the `HEAVY_MATRIX`. Operators do not start drivers by hand. Before LIVE, verify `research.slice` exposes `AllowedCPUs=0-7,16-23`, the rootless Docker socket is passed through the configured allowlist, and a queue-claimed `heavy-run --dry` returns `DRY_RUN_OK`.

## File sha256 (must match after install)

| File | sha256 |
|---|---|
| `linux/rq-consumer.service` | 2cc642a5b05bd04166dd2df7f622bf10e5b68a033541d925f21b64cd186cd094 |
| `linux/research.slice` | e5ecd11e2ab5e26b561be12c085d360f00fce349b13bd7427ca23dce095ad329 |
| `linux/rq-pause.service` | acf5a4f3b6e1a5b9468d4244bc1704163c78d5d4293c167aabf7abca7e63d21e |
| `linux/rq-pause.timer` | 9eddd695c96522998c6a8d83d9338e67b01f2e8f4750f9f7133e93bff242d419 |
| `linux/rq-producer.service` | 8ba544da1a58fe70e1bb4ad4dca1a61c57619f2644f3154df6037a6e8d7517c7 |
| `linux/rq-producer.timer` | 1721ace6f645e62f1fd4a157f3a4c8336e18901b8f4f095bc09406c4065bed78 |
| `hk/research.slice` | 1252835b86183f80e7770095d06f3a93586bc4ceb4f487377c58489f9d3ed01a |
| `hk/rq-consumer.service` | 1d0a86d0ac95ea73fbf2a726e0a5a6847a3729055522bf3233557692c23ce52c |
| `hk/rq-pause.service` | b30c3a401d34dbff89cda84049159b85b3f6b49c9883b7116da6ecfd5fca5614 |
| `hk/rq-pause.timer` | 9eddd695c96522998c6a8d83d9338e67b01f2e8f4750f9f7133e93bff242d419 |
| `hk/rq-producer.service` | c2693d35901f3694b8cc70f01f2fa4d796131d1147a59894c3682a7eb5d84a51 |
| `hk/rq-producer.timer` | 1721ace6f645e62f1fd4a157f3a4c8336e18901b8f4f095bc09406c4065bed78 |
| `hk/rq.sysusers.conf` | c20a90dad17df053a8d07e19fff55c1d8570e3add7883d6cabdb21db5f8e13f1 |
| `hk/rq.tmpfiles.conf` | b6c7f3bf65e8d7737537ec8f5a036f6e443e11e00c75c5cd0484daa8db58fa3c |
| `../research-queue-ai/hk/rq-agent-drain.sh` | 1d3789c9a61491d318be4bb6e4a0fb45710cc897c96675e690e7ed4a3403d07b |
| `../research-queue-ai/hk/rq-agent.service` | 7ded8e80fd8246e95c2078ed517e621c132e6d7d0ef76aa6bd5573657d7d8494 |
| `../research-queue-ai/hk/rq-agent.timer` | c490d7708d8b0fcb5d58a49363d266018cceaf3047be49fb5a2b5aac13b77443 |
| `../research-queue-ai/hk/rq-deepseek-gateway.service` | a9995019ca3e5b7a817aa5b85323cbc22b389e6c71cce055b5bf5cefa5de8de6 |
| `../research-queue-ai/hk/spool-client.sh` | 0cf15bd66edbc64d2caa6053140244f269394c2693d0c291d8f87506e4f31d81 |
| `../research-queue-ai/hk/rq-pm2-snap.py` | d47de089bd18feb59f1815af23bc540434938d92e63d594a156457f9c38393af |
| `../research-queue-ai/hk/rq-pm2-snap@.service` | 65bd43ac9b937d42218dc38db126b7cfe66254f26bb0e3dd9e54508d60b08273 |
| `../research-queue-ai/hk/rq-pm2-snap@.timer` | 197e13116eab78016d43162700394cefed19a1ac7ae11d01eccaffc8e478522f |
| `../research-queue-ai/hk/rq-pm2-snap@admin.service.d/10-root-owned-daemon.conf` | 1305dc2e80b2e38cb0421a7bc28e24ba957d04e99ad2c3c93085ae8ef0f66a9a |
| `cap-proof.sh` | 14b2dffb5ed16dd38bd9fd7606c327e52bf63bd66194267d7ed712bc34823701 |
| `mac/com.upmeai.research-queue-relay.plist.template` | 3f420fa09d546c784c8c403f976876c1d72dcda8259a052feb9baa5d105a304b |
