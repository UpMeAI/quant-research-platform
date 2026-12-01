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

Pre-LIVE (wrb-g7b): the pinned `T-HEAVY-LAB-E2E-V1-LINUX` driver is the wrapper generated on the research host by `node tools/make-lab-driver-wrapper.js --config <abs config> --node <abs node> --qrp <abs QRP checkout> --out <abs new file>` (see `docs/contracts/RESEARCH_LAB_E2E_V1.md`, "Pinned driver wrapper"). Record the sha256 it prints as the new host driver sha of AQ_HEAVY_RUN_TEMPLATES_V1_FREEZE_1 §3.3, check `sha256sum` of the file equals it, then run the queue-claimed `heavy-run --dry` → `DRY_RUN_OK`. LIVE stays held for plan-coord's go.

## File sha256 (must match after install)

| File | sha256 |
|---|---|
| `linux/rq-consumer.service` | 2cc642a5b05bd04166dd2df7f622bf10e5b68a033541d925f21b64cd186cd094 |
| `linux/RESOURCE_BUDGET_V1.json` | 619b3d9d30203d23dbdfb12111a9629b4c1e11cc0130214a208b9e5cbe702981 |
| `linux/research.slice` | e5ecd11e2ab5e26b561be12c085d360f00fce349b13bd7427ca23dce095ad329 |
| `linux/rq-pause.service` | acf5a4f3b6e1a5b9468d4244bc1704163c78d5d4293c167aabf7abca7e63d21e |
| `linux/rq-pause.timer` | 9eddd695c96522998c6a8d83d9338e67b01f2e8f4750f9f7133e93bff242d419 |
| `linux/rq-producer.service` | 8ba544da1a58fe70e1bb4ad4dca1a61c57619f2644f3154df6037a6e8d7517c7 |
| `linux/rq-producer.timer` | 1721ace6f645e62f1fd4a157f3a4c8336e18901b8f4f095bc09406c4065bed78 |
| `linux/kayla-q137-alert-agent-no-egress.service` | 4e66bd559af84ce73af3a1a76abdfb1e043e13fd4eecdf0d14b4d06ab38ad1cc |
| `linux/kayla-q137-alert-checks.service` | 67330168cf8c064a972a14760250e0aa63dcd98ff386502ebf61e27a224c3d70 |
| `linux/kayla-q137-push-coverage.service` | 83976d4fe470bb3087d32cc75a7b3d79e18b6d3c7c105f46093e8d423ad8b99b |
| `linux/kayla-q137-push-coverage.timer` | 7be5198df55bda0470e10512eaaca85ed20425f01f4ffc5ba27610fec8c4b752 |
| `linux/kayla-alert-agent-q137-authority.conf` | d394400c743d87f949391f4e59408e13f1ce4901d1df3382b9db6e8fd0dc79eb |
| `linux/ops-notify-test.py` | ff231e477489f44e37b1846c920a1b2b5d89c2a7467c7deefe103f2fce0afee7 |
| `linux/ops-notify@.service` | ad5d90595e5312296ecbc492b0698f8b375d28ce6dbd07a81149102a3cc853d0 |
| `linux/q122-phase1-runbook.md` | 90b0faff69ccada3b875a70f3b32b946700898c939f18ad4ff64d490eac978e3 |
| `linux/q122-phase2-owner-root.sh` | 5332380acc6e8604f92f24f726e2dde8da32cf857e3f111a7c3fa7d09b859943 |
| `linux/q122-phase2-prereq-test.py` | 9640fdbda82fca5d110f972352794a2828fbb32cf0b769b2e6b9b669dbcc104d |
| `linux/q137-transport-test.py` | 6d018cf77643a176c01d89c5142f21f83e2d47d792d28a2782b36342a6c93419 |
| `linux/q137-transport.py` | fe33ac6050006f4d4385e83c3e77dbfdb69d8016433ea119948a4f6d302f9775 |
| `linux/relay-README.md` | 9c8690477e9eba682c9f414e548316ecb326aa9eb96f7516ed429e6e9bb0b7aa |
| `linux/relay-README.ERRATUM_1.md` | 2f8e22691c0bcce01a9c55e47998e482733c7ac9ea9445a57186305dc66935a3 |
| `linux/relay-SHA256SUMS` | 18236f36863ddf3c0bc6a0c1dfaa1d9e10165c3d4a07b7b2dec19ef955024a7a |
| `linux/relay-alert-amendment6-test.py` | 4abce85dc5705e87b364bf0d4157ed630186a8fbabe99e781bbba3ff9d17d6d5 |
| `linux/relay-alert-authority-test.py` | 5ff7a07b165f2f1be154a067609c36128f58ade7d6488f05a59b01e2730ca095 |
| `linux/relay-alert-dispatch.py` | 36a54e790b2ee2f75ed84a18c4b338707eb9abc3c42c98ade618f36e92c3fdad |
| `linux/relay-alert-env.example` | d2c2271f8e2b260061fd43c0e9354dba5db977b1907815dc74d640d0d12f8625 |
| `linux/relay-alert-guard.py` | dee97f4342a5a8d0c05fe97e0f91e3e3e3a150f72518679f799b11fb4df51851 |
| `linux/relay-alert-integration-test.py` | b1ccd09f0099dc849dd16163620ec257c8674a191d4b09609adb9c212b712101 |
| `linux/relay-alert-isolated-systemd-test.sh` | ba9e9a3ad77cbf2ce3c8ea940e0aeba13c91cfe262a3ebd34933d930481718db |
| `linux/relay-alert-known.py` | 2d7b27e7f30fb088296591e47b94417f242463a2ceee840359d2046d29b2fdd6 |
| `linux/relay-alert-projection.py` | cd2e13b4b3d99aa1ed9e602834c6ccfe448d74503426d755ef40778074228367 |
| `linux/relay-alert-push-coverage.py` | 1b6eb89ff19bf2603be5a9f051ab21bd1fd281eb994a952c7dabf38f2d066479 |
| `linux/relay-alert-push-coverage-test.py` | e2128624e5373cb9b78f476e3697cfb4500da17500b334836d66ed12615a8c5f |
| `linux/relay-alert-records.py` | 189ab7a2744acbe50bfbc5679fe0ee7243262eab8b368094d7e059f88c5db9dc |
| `linux/relay-alert-remediation-test.py` | 42edd1ac8c8547cf09ae3ff309508bd7bb8c887cebfabcfe809ed3b614e0c6a1 |
| `linux/relay-alert-review-crosswalk.json` | b43ee6ac05dee7a9e54f1ea507d51a60cb9ff2bb35896d2a757327973f02df5f |
| `linux/relay-alert-runbook-rehearsal.sh` | 2c049d4726c176476b75cc2421e3051bd9343a33ee4ba19e91ff51e728f73182 |
| `linux/relay-alert-runbook.md` | e2efe755970c2e219f4e8ea4e2b0a282442ee52c8928cf032ba505c82288b334 |
| `linux/relay-alert-runtime-audit.py` | 12e92fd00d5440a157fbbc743d83482bec9fa9d50e0a8c46ca885de947cdc6a1 |
| `linux/relay-alert-runtime-tools.py` | 9c4c2f634b7d6a9b526886c84eee18c69045438c09019007376b69dc30c4a1af |
| `linux/relay-alert-sender-gate.py` | 4362775dddc297374b75186d5d3f1b402d6c278c00b8e57be9745b1260201fbd |
| `linux/relay-alert-successor.py` | 52a3663fb53908d4b7ef4f04c318f1352ebf221ee9957d073ea7f188f237daa4 |
| `linux/relay-alert-test.py` | db5e5e47e866443a0c29d0732f140f1d37c3a85b77105c87f6274daba1d0f745 |
| `linux/relay-alert@.service` | e654a69ac79e2bd0cfa145637e780db505d0b12c2931e42152cf1eb176dafc3c |
| `linux/relay-capture-forms.py` | 2ec325f06098610da0e7112fa4e8b771aa3614ad5489cb5daf1964750d416955 |
| `linux/relay-compare-test.py` | 7d8e9383e4bb28e1aac1966e9d76739b1a1044329740a80be1f7b0bca35e1d8c |
| `linux/relay-compare.py` | 45fca79e7f09f0f7a0d0810172289e3230c0329558e88fa127764d60ecfe5016 |
| `linux/relay-env.example` | 973e0099d602e78142483ef58fb6bc5e8f0dde3c5d170792da8fff2aa7bbb15e |
| `linux/relay-forms-test.py` | 69f764240ddfe8a26c8ca7be0c1cc208a5524894c82d30d48618cb0b587ed30a |
| `linux/relay-sums-test.py` | 274e3dfff07d218e2aa28d5bd54d8f904c83308145398b85932b476ce58418fd |
| `linux/relay-linux.service` | f8d9b112f5753c77a1fe02b3040b0b4b55d56d7706cb663842f7e497c0cf11eb |
| `linux/relay-linux.timer` | 5b2b17903a2d47cfabd464e156fd9caa760e458b05c8c44a7c90ae27aef54638 |
| `linux/relay-remediation-mutants.py` | 8b46452538f2e73b61c5f4432c8446a3df943e35b13c246aec951ed23265259d |
| `linux/relay-run.py` | 1a8ca54a6d51800a27f1c01df4be118c7e24df9b4e456204e857679dc440e3a0 |
| `linux/relay-switch.md` | 67a8ae5eacb2b15afb5b627aaaeec2c81e105f15807909ea88173f545978f53c |
| `linux/relay-test.py` | 2aeb6f2905141638a4d32ee6d7c03caded7b65b728a8a16075f654e5ccc8117c |
| `linux/relay-w05-fixture.json` | 43649b90e6e0fcf87c19871f676e5484773c9410e046ee73b3c0760cf1a4e7ed |
| `linux/trl-registrar-compare-test.py` | fb8366e17772ce75e8171bec4526269b8bb13fe5a75719cbe32623ebc3dae3a8 |
| `linux/trl-registrar-compare.py` | 693e941d74cc76ac88d8c087b2c15bd13720728690a25c528a6e304c18ee5500 |
| `linux/trl-registrar-env.example` | 7ddec282be87a5f76db64fe96ff1b1c55b6dcf2bbd9005090bf9d974476f399b |
| `linux/trl-registrar-fixture-check.py` | e0c44ad8b5793f3f3a20dc70c71a37849ae6e2b1699c4c566522c9d49b654bad |
| `linux/trl-registrar-fixture-request.json` | d6872510fb41a3daf3b6ad9925f6de690b51235f204814711dce5dbd2d1c29ea |
| `linux/trl-registrar-linux.service` | 898da9aef3942a351870d1218fef98ba34ccb47040eeab4d9f21c91294e7e443 |
| `linux/trl-registrar-linux.timer` | cfb9e3c21cfe0f3677d9b85d19d53c70b976198a0fbbea405a668608fbf39ec2 |
| `linux/trl-registrar-run.py` | c0a1b8a083c3850d98e6d4c3fa7b73a43558588389b8276ad9872aaeabd7b461 |
| `linux/trl-registrar-test.py` | 7a0a2eac5518818beb2be42f5c3e045420971426b89f9127d45a15256482f764 |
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
| `cap-proof.sh` | 091ac9eb51b06570beb4842fd5a0881966cd160d67ef1095b2bebe4a3c6ee32c |
| `mac/com.upmeai.research-queue-relay.plist.template` | 3f420fa09d546c784c8c403f976876c1d72dcda8259a052feb9baa5d105a304b |
