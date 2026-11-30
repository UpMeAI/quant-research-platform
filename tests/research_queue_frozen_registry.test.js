'use strict';

/**
 * D1 (DISCOVERY_CHAIN_FIX_OWNERS_20261130, plan-coord acceptance): the FACTOR_IDEA registry view used by the stage CLI and the desk AI-return reader
 * carries the frozen CN_A mining space (MINING_SPACE_V1_CN_A_R1.0d3556fa) and its freeze record. The host reads the repo copy and checks its sha256
 * against the pins; a mismatch or a missing file fails closed with NO_FROZEN_SPACE; US and crypto have no frozen space (NO_FROZEN_SPACE_FOR_MARKET).
 * Idea checks stay in factor-idea.js; this file tests only the host-side registry builder and its two call sites.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('./_rq_agent_fixture');
const V = require('../services/research-queue-agent');
const FR = require('../services/research-queue-host/frozen-registry');

const SPACE_SHA = '0d3556fa97f17d3a67b350e7f74c12fb521ca1fb60c293121601f7eb95f96637';
const codes = (r) => r.errors.map((e) => e.code);
const refused = (fn, code) => assert.throws(fn, (e) => e.code === code && String(e.message).startsWith(code), code);

test('D1: the CN_A view carries the frozen space, its freeze sha and holding period [5]', () => {
  const reg = FR.buildFrozenRegistryView({ market: 'CN_A' });
  assert.equal(reg.mining_space.sha256, SPACE_SHA);
  assert.equal(reg.mining_space.market, 'CN_A');
  assert.match(reg.mining_space.freeze_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(reg.holding_periods, [5]);
  assert.equal(reg.readings.ret_1d.origin, 'SPACE');
});

test('D1: an in-space idea with holding period 5 passes the registry checks', () => {
  const reg = FR.buildFrozenRegistryView({ market: 'CN_A' });
  const r = V.validateIdeaDraft(F.goodIdea({ readings: ['ret_1d', 'amount'], holding_periods: [5] }), F.ctx({ registry: reg }));
  assert.deepEqual(r.errors, []);
});

test('D1: holding period 10 is not in the frozen space and is still refused (the space is not widened)', () => {
  const reg = FR.buildFrozenRegistryView({ market: 'CN_A' });
  const r = V.validateIdeaDraft(F.goodIdea({ readings: ['ret_1d', 'amount'], holding_periods: [10] }), F.ctx({ registry: reg }));
  assert.deepEqual(codes(r), ['FACTOR_IDEA_HOLDING_PERIOD_UNREGISTERED']);
});

test('D1: an out-of-space reading is refused with its id and the space sha as the reason', () => {
  const reg = FR.buildFrozenRegistryView({ market: 'CN_A' });
  const r = V.validateIdeaDraft(F.goodIdea({ readings: ['ret_1d', 'CN_A.MOM.RS60_MARKET_PCT'], holding_periods: [5] }), F.ctx({ registry: reg }));
  assert.deepEqual(r.errors, [{ code: 'FACTOR_IDEA_READING_NOT_IN_MINING_SPACE', detail: `CN_A.MOM.RS60_MARKET_PCT@${SPACE_SHA}` }]);
});

test('D1: a wrong pinned sha fails closed with NO_FROZEN_SPACE, never an empty space', () => {
  const pins = JSON.parse(JSON.stringify(FR.pinsFor('CN_A')));
  pins.space.sha256 = 'f'.repeat(64);
  refused(() => FR.buildFrozenRegistryView({ market: 'CN_A', pins }), 'NO_FROZEN_SPACE');
  const bad = JSON.parse(JSON.stringify(FR.pinsFor('CN_A')));
  bad.space_freeze.sha256 = 'e'.repeat(64);
  refused(() => FR.buildFrozenRegistryView({ market: 'CN_A', pins: bad }), 'NO_FROZEN_SPACE');
});

test('D1: a space file edited in place (sha no longer the pin) fails closed with NO_FROZEN_SPACE', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-frozen-space-'));
  const repo = path.join(__dirname, '..');
  const pins = FR.pinsFor('CN_A');
  for (const ref of [pins.space, pins.space_freeze]) {
    fs.mkdirSync(path.dirname(path.join(root, ref.path)), { recursive: true });
    fs.copyFileSync(path.join(repo, ref.path), path.join(root, ref.path));
  }
  fs.appendFileSync(path.join(root, pins.space.path), ' ');
  refused(() => FR.buildFrozenRegistryView({ market: 'CN_A', root }), 'NO_FROZEN_SPACE');
});

test('D1: a missing space file fails closed with NO_FROZEN_SPACE', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-frozen-space-empty-'));
  refused(() => FR.buildFrozenRegistryView({ market: 'CN_A', root }), 'NO_FROZEN_SPACE');
});

for (const market of ['US_EQUITY', 'CRYPTO']) {
  test(`D1: ${market} has no frozen space: explicit NO_FROZEN_SPACE_FOR_MARKET`, () => {
    refused(() => FR.buildFrozenRegistryView({ market }), 'NO_FROZEN_SPACE_FOR_MARKET');
  });
  test(`D1: ${market} through the call-site helper stays a card-producing view with no space, so every idea is refused`, () => {
    const reg = FR.registryFor(market);
    assert.equal(reg.mining_space, null);
    assert.deepEqual(reg.holding_periods, []);
    const r = V.validateIdeaDraft(F.goodIdea({ readings: ['ret_1d', 'amount'], holding_periods: [5] }), F.ctx({ market, registry: reg }));
    assert.ok(codes(r).includes('FACTOR_IDEA_NO_FROZEN_SPACE_FOR_MARKET'));
    assert.equal(codes(r).includes('FACTOR_IDEA_NO_FROZEN_SPACE'), false);
  });
}

test('D1: the two cases stay distinct: CN_A with no verified space is a defect (FACTOR_IDEA_NO_FROZEN_SPACE), never FOR_MARKET', () => {
  const reg = FR.buildFrozenRegistryView({ market: 'CN_A' });
  const lost = { ...reg, mining_space: null, holding_periods: [] };
  const r = V.validateIdeaDraft(F.goodIdea({ readings: ['ret_1d', 'amount'], holding_periods: [5] }), F.ctx({ registry: lost }));
  assert.ok(codes(r).includes('FACTOR_IDEA_NO_FROZEN_SPACE'));
  assert.equal(codes(r).includes('FACTOR_IDEA_NO_FROZEN_SPACE_FOR_MARKET'), false);
  const wrongMarket = { ...reg, mining_space: { ...reg.mining_space, market: 'US' } };
  assert.deepEqual(codes(V.validateIdeaDraft(F.goodIdea({ readings: ['ret_1d', 'amount'], holding_periods: [5] }), F.ctx({ market: 'US_EQUITY', registry: wrongMarket }))), ['FACTOR_IDEA_NO_FROZEN_SPACE'], 'malformed or foreign metadata is a defect, not by design');
});

test('D1: registryFor does not swallow a CN_A failure (only the no-space-for-market case falls back)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-frozen-space-empty-'));
  refused(() => FR.registryFor('CN_A', { root }), 'NO_FROZEN_SPACE');
});

test('D1: both call sites use the frozen registry builder', () => {
  const repo = path.join(__dirname, '..');
  for (const f of ['services/research-queue-agent/cli.js', 'services/desk-review-routing/ai-return.js']) {
    const src = fs.readFileSync(path.join(repo, f), 'utf8');
    assert.match(src, /frozen-registry/, `${f} requires the frozen registry module`);
    assert.doesNotMatch(src, /buildRegistryView\(\{ market \}\)/, `${f} no longer builds a space-less view`);
  }
});
