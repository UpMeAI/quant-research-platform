#!/bin/bash
# SUPERSEDED (plan-coord 12-01 03:2x): the ask agent is installed by the Owner, as root, with
#   artifacts/coordinator/ops/owner-codex-queue/m14-m15-build-1201/OWNER_QRP_ASK_INSTALL.sh  --check | --apply | --readback | --rollback
# which installs qrp-ask.service OFF (askEnabled=false), reads back the unit sha, the sandbox properties, the OFF reply, 0 archive records and the
# system-scope host evidence (ask_host_evidence.sh SD_SCOPE=--system). This file is kept only so its old name points there; it deletes nothing.
echo "superseded: use OWNER_QRP_ASK_INSTALL.sh (installs OFF, askEnabled=false)" >&2
exit 2
