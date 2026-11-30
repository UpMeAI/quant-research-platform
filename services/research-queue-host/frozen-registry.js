'use strict';
/**
/**
 * Host-side FACTOR_IDEA registry view with the frozen mining space (D1, DISCOVERY_CHAIN_FIX_OWNERS_20261130 acceptance).
 * The validator reads reg.holding_periods and reg.mining_space from the view and never reads files (factor-idea.js). Lives outside services/research-queue-agent so the AQ-34 static guard (fs only in cli.js and registries.js) stays unchanged. Before D1 the two call sites
 * built the view with no space, so holding_periods was always [] and every idea was refused. Here the host reads the repo copy of the frozen space and its
 * freeze page, checks both sha256 values against the pins, and passes them to buildRegistryView.
 *   NO_FROZEN_SPACE             a pinned file is missing, its sha256 differs from the pin, or the space fails parseSpace / the freeze page check. Never an empty space.
 *   NO_FROZEN_SPACE_FOR_MARKET  the market has no frozen space (US, crypto). buildFrozenRegistryView throws; registryFor (the call-site helper) falls back to the
 *                               space-less view so the card is still produced and the validator refuses every idea with FACTOR_IDEA_NO_FROZEN_SPACE.
 * The pins are the round runner's FROZEN_INPUTS (one source); nothing here widens the space (holding_periods stay what the freeze says).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildRegistryView } = require('../research-queue-agent/registries');

const REPO = path.join(__dirname, '..', '..');
const FROZEN_MARKETS = Object.freeze(['CN_A']);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

class FrozenRegistryError extends Error {
  constructor(code, detail) { super(detail === undefined ? code : `${code}:${detail}`); this.code = code; this.detail = detail; }
}

/** The pinned { space, space_freeze } refs of the market's frozen space; [] markets have none. */
function pinsFor(market) {
  if (!FROZEN_MARKETS.includes(market)) throw new FrozenRegistryError('NO_FROZEN_SPACE_FOR_MARKET', market);
  const { FROZEN_INPUTS } = require('../mining-sandbox/round-runner');
  return { space: { ...FROZEN_INPUTS.space }, space_freeze: { ...FROZEN_INPUTS.space_freeze } };
}

function buildFrozenRegistryView({ market, root = REPO, pins = null, register = null, library = null }) {
  const p = pins || pinsFor(market);
  if (!FROZEN_MARKETS.includes(market)) throw new FrozenRegistryError('NO_FROZEN_SPACE_FOR_MARKET', market);
  const closed = (what, e) => new FrozenRegistryError('NO_FROZEN_SPACE', `${what}:${e && e.message ? e.message : e}`);
  const read = (ref) => {
    let bytes;
    try { bytes = fs.readFileSync(path.join(root, ref.path)); } catch (e) { throw closed(ref.path, 'MISSING'); }
    if (sha256(bytes) !== ref.sha256) throw closed(ref.path, 'SHA_MISMATCH');
    return bytes;
  };
  let space; let freezeBytes;
  try {
    const bytes = read(p.space);
    freezeBytes = read(p.space_freeze);
    const evPath = JSON.parse(bytes.toString('utf8')).operator_evidence.path;
    let evBytes;
    try { evBytes = fs.readFileSync(path.join(root, evPath)); } catch (e) { throw closed(evPath, 'MISSING'); }
    space = require('../mining-sandbox/space').parseSpace(bytes, { evidence: JSON.parse(evBytes.toString('utf8')), evidenceBytes: evBytes });
    if (space.market !== market) throw closed(p.space.path, `MARKET:${space.market}`);
  } catch (e) {
    throw e instanceof FrozenRegistryError ? e : closed(p.space.path, e);
  }
  try {
    return buildRegistryView({ market, space, spaceFreeze: { path: p.space_freeze.path, bytes: freezeBytes, sha256: p.space_freeze.sha256 }, register, library });
  } catch (e) { throw closed(p.space_freeze.path, e); }
}

/** Call-site helper (cli.js stage, ai-return.js load): frozen view for CN_A, space-less view for markets with no frozen space, anything else fails closed. */
function registryFor(market, opts = {}) {
  try { return buildFrozenRegistryView({ market, ...opts }); } catch (e) {
    if (e && e.code === 'NO_FROZEN_SPACE_FOR_MARKET') return buildRegistryView({ market });
    throw e;
  }
}

module.exports = { FROZEN_MARKETS, FrozenRegistryError, pinsFor, buildFrozenRegistryView, registryFor };
