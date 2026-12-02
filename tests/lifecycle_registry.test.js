'use strict';
/**
 * LIFECYCLE_REGISTRY_V1 P0 (STRATEGY_LIFECYCLE_V1 signed b2dfbde6 sec 1, sec 6 P0, LC-2; LC-7 registry-data part only).
 * Data and validator only; no production wiring.
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const lc = require('../services/lifecycle-registry');

const RAW = JSON.parse(fs.readFileSync(lc.FILE, 'utf8'));
const copy = () => JSON.parse(JSON.stringify(RAW));
const refuses = (doc, code, opts) => assert.throws(() => lc.validate(doc, opts), (e) => e instanceof lc.LifecycleRegistryError && e.code === code, code);
const firstWhere = (doc, pred) => doc.modules.find(pred);

// Production table RISK_BASIS_PROD_20261202.md (sha256 c4a3ed14...), strict reading ruled by plan-coord 2026-12-02 13:26 CST.
const EXPECTED = {
  'C17.BTC_ETH': ['LIVE', 'PER_TRADE_RISK'],
  'C17.NON_MAJOR': ['LIVE', 'SIGNED_SHARE'],
  'QUICK_SHOT.V3': ['LIVE', 'PER_TRADE_RISK'],
  'US_V5.TREND': ['LIVE', 'PER_TRADE_RISK'],
  'US_V5.SPMO_MR_V1': ['LIVE', 'PER_TRADE_RISK'],
  'US_CORE.ROT': ['LIVE', 'PER_TRADE_RISK'],
  'C17.E1_EARLY_TRIGGER_SHADOW': ['SHADOW', 'UNKNOWN_PENDING_OPS_READ'],
  'C17.L1_LEADER_TIER_SHADOW': ['SHADOW', 'UNKNOWN_PENDING_OPS_READ'],
  'C17.UNIVERSE_SHADOW': ['SHADOW', 'UNKNOWN_PENDING_OPS_READ'],
  'CARRY.V2_SHADOW': ['SHADOW', 'UNKNOWN_PENDING_OPS_READ'],
  'C17.TREND_EXIT_K2_SHADOW': ['SHADOW', 'PER_TRADE_RISK'],
  'C17.N4_MAKER_FILL_SHADOW': ['SHADOW', 'PER_TRADE_RISK'],
  'C17.NM_NARROW_H_SHADOW': ['SHADOW', 'SIGNED_SHARE'],
  'US_V5.TIME_STOP_SHADOW': ['SHADOW', 'PER_TRADE_RISK'],
  'US_V5.M1_SHADOW': ['SHADOW', 'PER_TRADE_RISK'],
  'US_CORE.WHIPSAW_BAND075_SHADOW': ['SHADOW', 'PER_TRADE_RISK'],
  'US_CORE.C1_SHADOW': ['SHADOW', 'PER_TRADE_RISK'],
  'US_LONGTERM.V1_SHADOW': ['SHADOW', 'UNKNOWN_PENDING_OPS_READ'],
  'US_LONGTERM.V2_SPMO_SHADOW': ['SHADOW', 'UNKNOWN_PENDING_OPS_READ'],
  'US_SECTOR_FILTER_SHADOW': ['SHADOW', 'SIGNED_SHARE'],
  'CN_INDEX.BROAD5_LADDER': ['LIVE', 'SIGNED_SHARE'],
  'CN_INDEX.SECTOR_SLEEVE': ['LIVE', 'SIGNED_SHARE'],
  'CN_STOCK.FIVE_STAGE': ['LIVE', 'PER_TRADE_RISK'],
  'CN_INDEX.VG_SHADOW': ['SHADOW', 'SIGNED_SHARE'],
  'CN_INDEX.BROAD5_SPMO_SHADOW': ['SHADOW', 'SIGNED_SHARE'],
  'CN_INDEX.MD_SHADOW': ['SHADOW', 'SIGNED_SHARE'],
  'CN_INDEX.FOUR_STAGE_SHADOW': ['SHADOW', 'UNKNOWN_PENDING_OPS_READ'],
  'CN_STOCK.UNGATED_SHADOW': ['SHADOW', 'PER_TRADE_RISK'],
  'CN_STOCK.R-STK-1-T': ['SHADOW', 'PER_TRADE_RISK'],
};

// ---- (1) schema and validator ------------------------------------------------------------------------------------
test('the committed registry validates and carries the contract name', () => {
  assert.equal(lc.load().contract, 'LIFECYCLE_REGISTRY_V1');
});

test('LC-2: a multiplier above 1.0 is refused by default; l4bInEffect defaults to false', () => {
  const doc = copy(); doc.modules[0].multiplier = 1.0001;
  refuses(doc, 'LIFECYCLE_MULTIPLIER_ABOVE_CAP');
  refuses(doc, 'LIFECYCLE_MULTIPLIER_ABOVE_CAP', {});
  refuses(doc, 'LIFECYCLE_MULTIPLIER_ABOVE_CAP', { l4bInEffect: false });
  refuses(doc, 'LIFECYCLE_MULTIPLIER_ABOVE_CAP', { l4bInEffect: 'true' }); // only the boolean true counts
  refuses(doc, 'LIFECYCLE_MULTIPLIER_ABOVE_CAP', { l4bInEffect: 1 });
  const big = copy(); big.modules[0].multiplier = 1.5; refuses(big, 'LIFECYCLE_MULTIPLIER_ABOVE_CAP');
});

test('LC-2: the registry file itself cannot switch L4(b) on', () => {
  const doc = copy(); doc.modules[0].multiplier = 1.2; doc.l4bInEffect = true; doc.l4b_in_effect = true; doc.modules[0].l4bInEffect = true;
  refuses(doc, 'LIFECYCLE_MULTIPLIER_ABOVE_CAP');
});

test('LC-2: with L4(b) explicitly in effect, up to 1.5 passes and nothing above', () => {
  const doc = copy(); doc.modules[0].multiplier = 1.5;
  assert.doesNotThrow(() => lc.validate(doc, { l4bInEffect: true }));
  doc.modules[0].multiplier = 1.51;
  refuses(doc, 'LIFECYCLE_MULTIPLIER_ABOVE_CAP', { l4bInEffect: true });
});

test('multiplier must be a finite non-negative number', () => {
  for (const bad of ['1', null, NaN, -0.1, Infinity]) { const doc = copy(); doc.modules[0].multiplier = bad; refuses(doc, 'LIFECYCLE_MULTIPLIER_INVALID'); }
});

test('unknown enum values are refused (kind, state, baseline_kind, risk_basis)', () => {
  let doc = copy(); doc.modules[0].kind = 'STRATEGY'; refuses(doc, 'LIFECYCLE_ENUM');
  doc = copy(); doc.modules[0].state = 'PAUSED'; refuses(doc, 'LIFECYCLE_ENUM');
  doc = copy(); doc.modules[0].baseline_kind = 'GUESS'; refuses(doc, 'LIFECYCLE_ENUM');
  doc = copy(); doc.modules[0].risk_basis = 'SHARE'; refuses(doc, 'LIFECYCLE_ENUM');
  doc = copy(); delete doc.modules[0].risk_basis; refuses(doc, 'LIFECYCLE_ENUM');
});

test('every valid state is accepted for a module with a resolved risk_basis', () => {
  for (const state of lc.STATES) { const doc = copy(); doc.modules[0].state = state; assert.doesNotThrow(() => lc.validate(doc)); }
});

test('a baseline needs its source sha', () => {
  let doc = copy(); delete doc.modules[0].baseline.source_sha; refuses(doc, 'LIFECYCLE_BASELINE_SOURCE_SHA');
  doc = copy(); doc.modules[0].baseline.source_sha = 'not-a-sha'; refuses(doc, 'LIFECYCLE_BASELINE_SOURCE_SHA');
  doc = copy(); delete doc.modules[0].baseline; refuses(doc, 'LIFECYCLE_BASELINE');
});

test('LEGACY_BASELINE without the M1/M2 INSUFFICIENT flag (40 trades or 120 days) is refused', () => {
  let doc = copy(); delete doc.modules[0].insufficient_metrics; refuses(doc, 'LIFECYCLE_LEGACY_NEEDS_INSUFFICIENT');
  doc = copy(); doc.modules[0].insufficient_metrics.M2 = 'OK'; refuses(doc, 'LIFECYCLE_LEGACY_NEEDS_INSUFFICIENT');
  doc = copy(); doc.modules[0].insufficient_metrics.until_trades = 20; refuses(doc, 'LIFECYCLE_LEGACY_NEEDS_INSUFFICIENT');
  doc = copy(); doc.modules[0].insufficient_metrics.until_trading_days = 60; refuses(doc, 'LIFECYCLE_LEGACY_NEEDS_INSUFFICIENT');
});

test('a K2 baseline needs an expected distribution', () => {
  const doc = copy(); doc.modules[0].baseline_kind = 'K2';
  refuses(doc, 'LIFECYCLE_K2_DISTRIBUTION');
  doc.modules[0].baseline.distribution = { mean: 0.1, std: 1.0 };
  assert.doesNotThrow(() => lc.validate(doc));
});

test('risk_basis_source is required and fallback is NONE or file+sha', () => {
  let doc = copy(); delete doc.modules[0].risk_basis_source; refuses(doc, 'LIFECYCLE_FIELD');
  doc = copy(); doc.modules[0].fallback = { file: 'x.md' }; refuses(doc, 'LIFECYCLE_FALLBACK');
  doc = copy(); doc.modules[0].fallback = 'previous'; refuses(doc, 'LIFECYCLE_FALLBACK');
  doc = copy(); doc.modules[0].fallback = { file: 'x.md', sha: 'a'.repeat(64) }; assert.doesNotThrow(() => lc.validate(doc));
});

// plan-coord ruling 2026-12-02 13:5x CST: a fallback is a SIGNED version cited by file and FULL sha (64 hex), or NONE.
test('a non-NONE fallback with a 12-hex or other short sha is REFUSED; missing sha is refused; 64 hex passes', () => {
  for (const sha of ['e142f593256c', 'a'.repeat(8), 'a'.repeat(63), 'a'.repeat(65), 'G'.repeat(64), undefined]) {
    const doc = copy(); doc.modules[0].fallback = { file: 'x.md', sha }; refuses(doc, 'LIFECYCLE_FALLBACK');
  }
  const ok = copy(); ok.modules[0].fallback = { file: 'x.md', sha: 'b'.repeat(64) }; assert.doesNotThrow(() => lc.validate(ok));
});

test('registry data: every fallback is NONE or file + full 64-hex sha; C17.NON_MAJOR is NONE with the v1 reference as an unverified candidate in its note', () => {
  for (const m of RAW.modules) assert.ok(m.fallback === 'NONE' || /^[0-9a-f]{64}$/.test(m.fallback.sha), m.module_id);
  const nm = firstWhere(RAW, (m) => m.module_id === 'C17.NON_MAJOR');
  assert.equal(nm.fallback, 'NONE');
  assert.match(nm.risk_basis_note, /Unverified candidate fallback/);
  assert.match(nm.risk_basis_note, /603 USDT/);
});

test('history is required and each entry names a state, a trigger and an evidence sha', () => {
  let doc = copy(); doc.modules[0].history = []; refuses(doc, 'LIFECYCLE_HISTORY');
  doc = copy(); delete doc.modules[0].history[0].evidence_sha; refuses(doc, 'LIFECYCLE_HISTORY');
});

test('duplicate module_id and a wrong contract name are refused', () => {
  const doc = copy(); doc.modules.push(JSON.parse(JSON.stringify(doc.modules[0]))); refuses(doc, 'LIFECYCLE_DUPLICATE');
  refuses({ contract: 'OTHER', modules: RAW.modules }, 'LIFECYCLE_CONTRACT_INVALID');
});

// ---- UNKNOWN_PENDING_OPS_READ (plan-coord ruling 2026-12-02 13:26 CST) ------------------------------------------------
test('UNKNOWN_PENDING_OPS_READ is accepted only for SHADOW: promoting any of the 7 rows is REFUSED', () => {
  const unknown = RAW.modules.filter((m) => m.risk_basis === 'UNKNOWN_PENDING_OPS_READ');
  assert.equal(unknown.length, 7);
  for (const row of unknown) {
    assert.equal(row.state, 'SHADOW', row.module_id);
    for (const state of lc.STATES.filter((s) => s !== 'SHADOW')) {
      const doc = copy(); firstWhere(doc, (m) => m.module_id === row.module_id).state = state;
      refuses(doc, 'LIFECYCLE_UNKNOWN_RISK_BASIS_NOT_SHADOW');
    }
  }
});

test('a LIVE module with UNKNOWN risk_basis is refused; the report lists the 7 unresolved rows', () => {
  const doc = copy(); const live = firstWhere(doc, (m) => m.state === 'LIVE'); live.risk_basis = 'UNKNOWN_PENDING_OPS_READ';
  refuses(doc, 'LIFECYCLE_UNKNOWN_RISK_BASIS_NOT_SHADOW');
  assert.deepEqual(lc.unknownRows(RAW).sort(), Object.keys(EXPECTED).filter((id) => EXPECTED[id][1] === 'UNKNOWN_PENDING_OPS_READ').sort());
});

// ---- (2) back-registration ---------------------------------------------------------------------------------------
test('back-registration: exactly the 29 modules of the production table, with their state and strict risk_basis', () => {
  const ids = RAW.modules.map((m) => m.module_id);
  assert.equal(ids.length, 29);
  assert.deepEqual([...ids].sort(), Object.keys(EXPECTED).sort());
  for (const m of RAW.modules) assert.deepEqual([m.state, m.risk_basis], EXPECTED[m.module_id], m.module_id);
  assert.ok(RAW.modules.every((m) => m.kind === 'MODULE'));
});

test('back-registration: counts 8 SIGNED_SHARE, 14 PER_TRADE_RISK, 7 UNKNOWN; live-paper SIGNED_SHARE is exactly the 3 module-level shares', () => {
  const count = (b) => RAW.modules.filter((m) => m.risk_basis === b).length;
  assert.deepEqual([count('SIGNED_SHARE'), count('PER_TRADE_RISK'), count('UNKNOWN_PENDING_OPS_READ')], [8, 14, 7]);
  assert.deepEqual(RAW.modules.filter((m) => m.state === 'LIVE' && m.risk_basis === 'SIGNED_SHARE').map((m) => m.module_id).sort(),
    ['C17.NON_MAJOR', 'CN_INDEX.BROAD5_LADDER', 'CN_INDEX.SECTOR_SLEEVE']);
  assert.equal(RAW.modules.filter((m) => m.state === 'LIVE').length, 9);
});

test('back-registration: every multiplier is exactly 1.0; no FACTOR rows; C17.TREND_4H is not registered', () => {
  assert.ok(RAW.modules.every((m) => m.multiplier === 1.0));
  assert.ok(!RAW.modules.some((m) => m.module_id === 'C17.TREND_4H'));
});

test('back-registration: no K2 expected distribution was read, so every row is LEGACY_BASELINE with M1/M2 INSUFFICIENT; K2 files are candidates only', () => {
  for (const m of RAW.modules) {
    assert.equal(m.baseline_kind, 'LEGACY_BASELINE', m.module_id);
    assert.equal(m.baseline.source_sha, 'b2dfbde659f9a37965c9b748abe4ce8107d2db85dc69f43f6b4b4a9669b5cae2'); // the signed contract that defines LEGACY_BASELINE, not the risk table
    for (const c of m.baseline.k2_candidates) { assert.match(c.sha256, /^[0-9a-f]{64}$/); assert.equal(c.distribution_verified, false); }
  }
});

test('back-registration: risk_basis_source is cited for every row; the three sole-module books carry the table wording as risk_basis_note', () => {
  assert.ok(RAW.modules.every((m) => typeof m.risk_basis_source === 'string' && m.risk_basis_source.length > 10));
  for (const id of ['QUICK_SHOT.V3', 'US_CORE.ROT', 'CN_STOCK.FIVE_STAGE']) {
    const m = firstWhere(RAW, (x) => x.module_id === id);
    assert.match(m.risk_basis_note, /book-level, not a module share/);
    assert.match(m.risk_basis_note, /Where a book contains exactly one trading module/);
    assert.equal(m.risk_basis, 'PER_TRADE_RISK');
  }
  assert.deepEqual(lc.bookLevelRows(RAW).sort(), ['CN_STOCK.FIVE_STAGE', 'CN_STOCK.UNGATED_SHADOW', 'QUICK_SHOT.V3', 'US_CORE.C1_SHADOW', 'US_CORE.ROT', 'US_CORE.WHIPSAW_BAND075_SHADOW']);
});

test('back-registration: ruled notes for US_V5.SPMO_MR_V1 and CN_INDEX.SECTOR_SLEEVE', () => {
  assert.match(firstWhere(RAW, (m) => m.module_id === 'US_V5.SPMO_MR_V1').risk_basis_note, /unit unverified/);
  assert.match(firstWhere(RAW, (m) => m.module_id === 'CN_INDEX.SECTOR_SLEEVE').risk_basis_note, /shadow-approved; LIVE not verified/);
});

test('back-registration: fallback is NONE or file+sha; history starts with the back-registration', () => {
  for (const m of RAW.modules) {
    assert.ok(m.fallback === 'NONE' || (m.fallback.file && /^[0-9a-f]{8,64}$/.test(m.fallback.sha)), m.module_id);
    assert.equal(m.history[0].trigger, 'P0_BACK_REGISTRATION');
    assert.equal(m.history[0].to, m.state);
  }
});

// ---- (3) LC-7: no market-state reading in registry data or monitor input definitions ----------------------------------
// Forbidden tokens, defined 2026-12-02 (P0): any key or string value naming a market state, regime or macro stage.
// STRATEGY_LIFECYCLE_V1 sec 2 and LC-7: monitor readings use only the module's own fills and profit and loss (layer 3).
// A bare "stage" is NOT forbidden: module ids such as CN_STOCK.FIVE_STAGE are chain names, not a market reading.
const FORBIDDEN = ['market_state', 'market-state', 'marketstate', 'market state', 'regime', 'macro_stage', 'macro-stage', 'macro stage', 'macrostage',
  'market_risk', 'systemic_stress', 'gross_exposure_cap', 'grossexposurecap', '市场状态', '宏观阶段'];
const walk = (value, visit, where = '$') => {
  if (Array.isArray(value)) value.forEach((v, i) => walk(v, visit, `${where}[${i}]`));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { visit('key', k, `${where}.${k}`); walk(v, visit, `${where}.${k}`); }
  else if (typeof value === 'string') visit('value', value, where);
};
const hits = (doc) => { const out = []; walk(doc, (kind, s, where) => { const low = s.toLowerCase(); for (const t of FORBIDDEN) if (low.includes(t)) out.push(`${where}:${t}`); }); return out; };

test('LC-7 (registry-data part only; the monitor-rejection test stays open for P1): registry data carries no market-state, regime or macro-stage reading in any key or value', () => {
  assert.deepEqual(hits(RAW), []);
});

test('LC-7: the monitor input definitions list only the module own fills and profit and loss', () => {
  assert.deepEqual(RAW.monitor_inputs.allowed, ['module_fills', 'module_pnl', 'module_equity_curve']);
  assert.deepEqual(hits(RAW.monitor_inputs), []);
});

test('LC-7: the forbidden-token scan itself catches a planted market-state key or value', () => {
  const doc = copy(); doc.monitor_inputs.allowed.push('market_state'); assert.ok(hits(doc).length > 0);
  const doc2 = copy(); doc2.modules[0].market_regime = 'RISK_OFF'; assert.ok(hits(doc2).length > 0);
  const doc3 = copy(); doc3.modules[0].baseline.macro_stage = 3; assert.ok(hits(doc3).length > 0);
});

// ---- (4) nothing wired ---------------------------------------------------------------------------------------------
test('nothing in production code requires the lifecycle registry (P2 wires it)', () => {
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const offenders = [];
  const scan = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'tests', 'var', 'vendor', 'lifecycle-registry'].includes(entry.name)) continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(p);
      else if (/\.(js|cjs|mjs)$/.test(entry.name) && /lifecycle[-_]registry/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(root, p));
    }
  };
  for (const d of ['services', 'apps', 'adapters', 'packages', 'tools', 'ops']) { const dir = path.join(root, d); if (fs.existsSync(dir)) scan(dir); }
  assert.deepEqual(offenders, []);
});

// ---- round 3 (plan-coord rulings 2026-12-02 13:5x CST) ---------------------------------------------------------------
test('every baseline, evidence and fallback sha must be a full 64-hex sha (8 to 63 hex refused)', () => {
  for (const sha of ['e142f593256c', 'a'.repeat(8), 'a'.repeat(63)]) {
    let doc = copy(); doc.modules[0].baseline.source_sha = sha; refuses(doc, 'LIFECYCLE_BASELINE_SOURCE_SHA');
    doc = copy(); doc.modules[0].history[0].evidence_sha = sha; refuses(doc, 'LIFECYCLE_HISTORY');
    doc = copy(); doc.modules[0].fallback = { file: 'x.md', sha }; refuses(doc, 'LIFECYCLE_FALLBACK');
  }
});

test('registry data: all 29 rows have fallback NONE (no signed previous version is cited in P0)', () => {
  assert.equal(RAW.modules.length, 29);
  assert.ok(RAW.modules.every((m) => m.fallback === 'NONE'));
});

test('C17.NON_MAJOR note: v1 is an unverified candidate; 12-hex e142f593256c is the CURRENT parameter file holding v2', () => {
  const note = firstWhere(RAW, (m) => m.module_id === 'C17.NON_MAJOR').risk_basis_note;
  assert.match(note, /Unverified candidate/);
  assert.match(note, /CURRENT parameter file that holds v2/);
  assert.match(note, /not of v1/);
});

test('CARRY.V2_SHADOW stays UNKNOWN_PENDING_OPS_READ with the one-reading note', () => {
  const m = firstWhere(RAW, (x) => x.module_id === 'CARRY.V2_SHADOW');
  assert.equal(m.risk_basis, 'UNKNOWN_PENDING_OPS_READ');
  assert.match(m.risk_basis_note, /One reading applies to both: strict module-level \(13:26 ruling\)/);
});

test('LEGACY_BASELINE states its window: first 60 trading days after go-live, start date or a reason, not out-of-sample (sec 1 line 41)', () => {
  let doc = copy(); delete doc.modules[0].baseline.window; refuses(doc, 'LIFECYCLE_LEGACY_WINDOW');
  doc = copy(); doc.modules[0].baseline.window.trading_days = 30; refuses(doc, 'LIFECYCLE_LEGACY_WINDOW');
  doc = copy(); doc.modules[0].baseline.window.not_out_of_sample = false; refuses(doc, 'LIFECYCLE_LEGACY_WINDOW');
  doc = copy(); doc.modules[0].baseline.window.window_start = null; delete doc.modules[0].baseline.window.window_start_reason; refuses(doc, 'LIFECYCLE_LEGACY_WINDOW');
  doc = copy(); doc.modules[0].baseline.window.window_start = '12/02/2026'; refuses(doc, 'LIFECYCLE_LEGACY_WINDOW');
  doc = copy(); doc.modules[0].baseline.window.window_start = '2026-11-01'; assert.doesNotThrow(() => lc.validate(doc));
  for (const m of RAW.modules) {
    assert.equal(m.baseline.window.basis, 'FIRST_60_TRADING_DAYS_AFTER_GO_LIVE', m.module_id);
    assert.match(m.baseline.window.quote, /前 ★ 60 个交易日/);
  }
});

test('baseline.source_sha points at the signed contract that defines LEGACY_BASELINE, not at the risk table; the table stays in risk_basis_table', () => {
  assert.equal(RAW.contract_ref.sha256, 'b2dfbde659f9a37965c9b748abe4ce8107d2db85dc69f43f6b4b4a9669b5cae2');
  for (const m of RAW.modules) {
    assert.equal(m.baseline.source_sha, RAW.contract_ref.sha256, m.module_id);
    assert.notEqual(m.baseline.source_sha, RAW.risk_basis_table.sha256);
    assert.equal(m.baseline.distribution, null);
    assert.ok(m.baseline.distribution_reason.length > 20);
  }
});

test('history.at is a real ISO time (not the rounded 13:30 placeholder) and every K2 candidate carries a one-line reason', () => {
  for (const m of RAW.modules) {
    assert.match(m.history[0].at, /^2026-12-02T\d\d:\d\d:\d\d\+08:00$/);
    assert.notEqual(m.history[0].at, '2026-12-02T13:30:00+08:00');
    for (const c of m.baseline.k2_candidates) assert.ok(typeof c.reason === 'string' && c.reason.length > 20 && !/[\r\n]/.test(c.reason), m.module_id);
  }
});
