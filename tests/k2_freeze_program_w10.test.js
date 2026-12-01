'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fx = require('./_k2_freeze_fixture');

const prog = require('../services/k2-freeze-program');
const proposal = require('../services/k2-freeze-program/proposed');

const V2 = 'K2_DRAFT_V2_PROPOSED';
const SEL = 'SEL.CARRY.FUNDING_BASIS';
const RISK = 'RISK.POLICY_SECTOR.SECTOR_K';
const READ = 'TEST.READING';

function proposed(layer = 'RISK') {
  const d = fx.baseDraft({
    schema: V2,
    layer,
    authored_by: { kind: 'HUMAN_SESSION', session_ref: 'w10-acceptance' },
    universe: { definition_zh: '全 A 股可交易普通股', availability_zh: '只用当时可得标的', entry_rule_zh: '按登记规则进入', exit_rule_zh: '退市或不可交易时退出' },
    holding_period: { prediction_window_zh: '一个研究观察窗口', holding_period_zh: '按登记出场规则持有', rebalance_frequency_zh: '每日检查', exit_rule_ref: 'CN_A.RULE.CONCURRENCY' },
    regime: { applicability_zh: '全状态适用并按状态分组报告', use: 'DIAGNOSTIC_ONLY' },
    evaluation_boundaries: {
      development: { from: '2024-01-02', to: '2024-06-30' },
      validation: { from: '2024-07-01', to: '2024-12-31' },
      final_test: { from: '2025-01-01', to: '2025-06-30' },
      forward: { from: '2025-07-01', to: '2025-12-31' },
    },
    costs: { assumptions_zh: '沿用登记账本的手续费、滑点与人工操作假设' },
    drawdown: { policy_zh: '沿用已签回撤、亏损预算和尾部风险约束' },
  });
  delete d.authored_by.schema_sha256;
  if (layer === 'SELECTION_TIMING') {
    d.section0.mechanism_ids = [SEL];
    d.promotion_terms = { ...d.promotion_terms, layer: 'ALPHA', min_economic_value: fx.TERMS_STAR.by_layer.ALPHA.min_economic_value };
  } else if (layer === 'RISK') {
    d.section0.mechanism_ids = [RISK];
    d.promotion_terms = {
      ...d.promotion_terms,
      layer: 'RISK',
      min_economic_value: { metric: 'NON_INFERIORITY_D8', value: 0 },
      thresholds: fx.TERMS_STAR.by_layer.RISK.thresholds,
    };
    fx.niDraftMut(0.2)(d);
  }
  else if (layer === 'ACCOUNT') d.section0.mechanism_ids = [fx.MECH_OK];
  else {
    d.section0.mechanism_ids = [];
    delete d.promotion_terms;
  }
  return d;
}

function withReading(draft, className) {
  draft.arms[1].rule_config.components.push({ kind: 'READING', id: READ });
  return { registeredComponents: { readings: { [READ]: className === undefined ? {} : { class: className } }, ruleParts: [] } };
}

function exact(draft, code, ctxOver = {}, validator = 'V4') {
  const res = prog.prepare(draft, fx.baseCtx(ctxOver));
  assert.equal(res.state, 'REFUSED');
  assert.deepEqual(fx.failing(res), [validator]);
  assert.deepEqual(res.codes, [code]);
  assert.deepEqual(fx.codesOf(res, validator), [code]);
}

test('W10 layer structure refusals have one exact V1 code each', () => {
  const missing = proposed(); delete missing.layer;
  exact(missing, 'PREREG_LAYER_MISSING', {}, 'V1');
  const undecided = proposed(); undecided.layer = 'UNDECIDED';
  exact(undecided, 'PREREG_LAYER_UNDECIDED', {}, 'V1');
  const invalid = proposed(); invalid.layer = 'ALPHA';
  exact(invalid, 'PREREG_LAYER_INVALID:ALPHA', {}, 'V1');
  const notString = proposed(); notString.layer = ['RISK'];
  exact(notString, 'PREREG_LAYER_TYPE', {}, 'V1');
});

test('W10 layer overreach refusals have distinct exact V4 codes', () => {
  const mismatch = proposed('RISK'); mismatch.section0.mechanism_ids = [SEL];
  exact(mismatch, `PREREG_LAYER_MECHANISM_MISMATCH:${SEL}:SELECTION_TIMING!=RISK`);

  const two = proposed('SELECTION_TIMING'); two.section0.mechanism_ids = [SEL, RISK];
  exact(two, 'PREREG_LAYER_MULTIPLE_MECHANISM_LAYERS:RISK,SELECTION_TIMING');

  const noClass = proposed('SELECTION_TIMING');
  exact(noClass, `PREREG_LAYER_READING_CLASS_MISSING:${READ}`, withReading(noClass));

  const wrongClass = proposed('SELECTION_TIMING');
  exact(wrongClass, `PREREG_LAYER_READING_CLASS_FORBIDDEN:SELECTION_TIMING:MARKET_STRUCTURE:${READ}`, withReading(wrongClass, 'MARKET_STRUCTURE'));

  const diagnosticTerms = proposed('DIAGNOSTIC'); diagnosticTerms.promotion_terms = fx.baseDraft().promotion_terms;
  exact(diagnosticTerms, 'PREREG_LAYER_PROMOTION_FORBIDDEN:DIAGNOSTIC');

  exact(proposed('ACCOUNT'), 'PREREG_LAYER_ACCOUNT_NOT_SUPPORTED');

  const unsettled = proposed('SELECTION_TIMING'); unsettled.promotion_terms = { ...fx.baseDraft().promotion_terms, layer: 'RISK' };
  exact(unsettled, 'PREREG_LAYER_PROMOTION_PAIR_UNSETTLED:SELECTION_TIMING:RISK');
});

test('W10 proposed schema requires each genuinely new eleven-field key', () => {
  const d = proposed(); delete d.costs;
  exact(d, 'PREREG_FIELDS_MISSING:costs', {}, 'V1');
});

test('W10 accepted SELECTION_TIMING, RISK and DIAGNOSTIC drafts pass the complete prepare/finalize program', () => {
  for (const layer of ['SELECTION_TIMING', 'RISK', 'DIAGNOSTIC']) {
    const d = proposed(layer);
    const ctx = fx.baseCtx();
    const p = prog.prepare(d, ctx);
    assert.equal(p.state, 'WAITING_EXTERNAL', `${layer}: ${JSON.stringify(p.codes)}`);
    const receipt = fx.registerAt(p);
    const out = prog.finalize(d, receipt, { ...ctx, now: fx.NOW_FREEZE, ledgerRows: fx.ledgerRows() }, p.prepared);
    assert.equal(out.state, 'FROZEN', `${layer}: ${JSON.stringify(out.codes)}`);
    assert.deepEqual(fx.failing(out), []);
  }
});

test('W10 transition: a K2_DRAFT_V1 fixture remains accepted without proposed fields or layer', () => {
  const res = prog.prepare(fx.baseDraft(), fx.baseCtx());
  assert.equal(res.state, 'WAITING_EXTERNAL');
  assert.deepEqual(fx.failing(res), []);
});

test('W10 proposed schema and template are addressable by their shipped sha256 sidecars', () => {
  assert.match(proposal.SCHEMA_SHA256, /^[0-9a-f]{64}$/);
  assert.match(proposal.TEMPLATE_SHA256, /^[0-9a-f]{64}$/);
  assert.equal(proposal.SCHEMA.status, 'PROPOSED_NOT_FROZEN');
  assert.equal(proposal.TEMPLATE.status, 'PROPOSED_NOT_FROZEN');
  assert.deepEqual(proposal.NEW_KEYS, ['universe', 'holding_period', 'regime', 'evaluation_boundaries', 'costs', 'drawdown']);
});

test('W10 real-material spot check covers every layer-register row and every tracked K2 draft fixture without relaxing findings', () => {
  const report = require('../tools/k2-w10-layer-spot-check').audit();
  assert.equal(report.register.total, require('../services/research-layer-register').REGISTER.entries.length);
  assert.deepEqual([report.register.pass, report.register.refused], [43, 0]);
  assert.deepEqual([report.drafts.total, report.drafts.pass, report.drafts.refused], [5, 1, 4]);
  assert.deepEqual(report.drafts.reasons, { PREREG_LAYER_MISSING: 4 });
});

// ---- k2-template-power-fields (Owner ruling OWNER_RULING_LIVE_PATH_20261201 78b35aa7 item 3; plan-coord 21:10:11 row (2); 整体思路 §16 + §3) ----
// RECORDING ONLY: the four fields are recorded in the validation report; no value, and no missing value, refuses a draft (LOW_POWER waits for ★F4).
const ECON_KEYS = ['power_at_verdict', 'expected_verdict_date', 'edge_lifetime', 'opportunity_cost'];
const econ = (over = {}) => ({ power_at_verdict: 0.62, expected_verdict_date: '2026-03-31', edge_lifetime: '预计 12–24 个月，依据同类机制的衰减记录',
  opportunity_cost: '占用 Linux 回放约 2 个工作日，挤后 R-XM-1 复核一周', ...over });
const fs_ = require('node:fs');
const path_ = require('node:path');
function frozenReport(d) {
  const ctx = fx.baseCtx();
  const p = prog.prepare(d, ctx);
  assert.equal(p.state, 'WAITING_EXTERNAL', JSON.stringify(p.codes));
  const out = prog.finalize(d, fx.registerAt(p), { ...ctx, now: fx.NOW_FREEZE, ledgerRows: fx.ledgerRows() }, p.prepared);
  assert.equal(out.state, 'FROZEN', JSON.stringify(out.codes));
  const dir = path_.join(ctx.outDir, d.draft_id);
  const report = JSON.parse(fs_.readFileSync(path_.join(dir, fs_.readdirSync(dir).find((n) => n.endsWith('_VALIDATION_REPORT_1.json'))), 'utf8'));
  report.k2Text = fs_.readFileSync(path_.join(dir, fs_.readdirSync(dir).find((n) => /_K2_V1\.frozen\.[0-9a-f]{8}\.md$/.test(n))), 'utf8');
  return report;
}

test('K2P-1 template and schema carry the four record-only fields; they are not required keys', () => {
  assert.deepEqual(Object.keys(proposal.TEMPLATE.new_fields.research_economics), ECON_KEYS);
  assert.deepEqual(proposal.SCHEMA.recorded_keys, ['research_economics']);
  const spec = proposal.SCHEMA.fields.research_economics;
  assert.deepEqual([spec.record_only, spec.gate, spec.keys], [true, 'NONE', ECON_KEYS]);
  assert.match(spec.basis, /78b35aa7/);
  assert.deepEqual(proposal.NEW_KEYS, ['universe', 'holding_period', 'regime', 'evaluation_boundaries', 'costs', 'drawdown']);
  assert.ok(require('../services/k2-freeze-program/schema').PROPOSED_TOP.includes('research_economics'));
  assert.ok(!require('../services/k2-freeze-program/schema').TOP.includes('research_economics'), 'K2_DRAFT_V1 is unchanged (its schema sha is pinned in the prompt admission)');
});

test('K2P-2 recordEconomics: RECORDED / UNKNOWN (explicit null) / MISSING / MALFORMED stay distinct; malformed values are never copied', () => {
  const ok = proposal.recordEconomics({ research_economics: econ() });
  assert.deepEqual(ok.fields.power_at_verdict, { state: 'RECORDED', value: 0.62 });
  assert.deepEqual(ok.fields.expected_verdict_date, { state: 'RECORDED', value: '2026-03-31' });
  assert.equal(ok.fields.edge_lifetime.state, 'RECORDED');
  assert.deepEqual([ok.record_only, ok.gate], [true, 'NONE']);
  const unknown = proposal.recordEconomics({ research_economics: econ({ power_at_verdict: null, expected_verdict_date: null }) });
  assert.deepEqual([unknown.fields.power_at_verdict, unknown.fields.expected_verdict_date], [{ state: 'UNKNOWN', value: null }, { state: 'UNKNOWN', value: null }]);
  const none = proposal.recordEconomics({});
  assert.equal(none.state, 'MISSING');
  for (const k of ECON_KEYS) assert.deepEqual(none.fields[k], { state: 'MISSING', value: null });
  const partial = proposal.recordEconomics({ research_economics: { power_at_verdict: 0.8 } });
  assert.deepEqual([partial.fields.power_at_verdict.state, partial.fields.opportunity_cost.state], ['RECORDED', 'MISSING']);
  const bad = proposal.recordEconomics({ research_economics: econ({ power_at_verdict: 1.5, expected_verdict_date: '2026/03/31', edge_lifetime: 'x `DATA:FAKE`', opportunity_cost: 3, extra: 1 }) });
  for (const k of ECON_KEYS) assert.deepEqual(bad.fields[k], { state: 'MALFORMED', value: null }, k);
  assert.deepEqual(bad.extra_keys, ['extra']);
});

test('K2P-3 no gating: a proposed draft freezes with the fields, without them, and with malformed values; the report records what was given', () => {
  const withFields = frozenReport({ ...proposed('RISK'), research_economics: econ() });
  assert.equal(withFields.research_economics.fields.power_at_verdict.value, 0.62);
  assert.equal(withFields.research_economics.state, 'RECORDED');
  assert.match(withFields.k2Text, /研究经济性（只记录，不设闸）：判定时功效 0\.62；预计判定日 2026-03-31；/);
  const without = frozenReport(proposed('RISK'));
  assert.equal(without.research_economics.state, 'MISSING');
  assert.doesNotMatch(without.k2Text, /研究经济性/, 'drafts without the block keep the K2 text unchanged');
  const malformed = frozenReport({ ...proposed('RISK'), research_economics: econ({ power_at_verdict: 'high' }) });
  assert.equal(malformed.research_economics.fields.power_at_verdict.state, 'MALFORMED');
  assert.ok(malformed.all_pass);
});

test('K2P-4 K2_DRAFT_V1 is untouched: no research_economics in its report, and the key stays an unknown key there', () => {
  const report = frozenReport(fx.baseDraft());
  assert.ok(!('research_economics' in report));
  const res = prog.prepare({ ...fx.baseDraft(), research_economics: econ() }, fx.baseCtx());
  assert.ok(fx.codesOf(res, 'V1').includes('PREREG_SCHEMA_EXTRA_KEY:.research_economics'), JSON.stringify(fx.codesOf(res, 'V1')));
});
