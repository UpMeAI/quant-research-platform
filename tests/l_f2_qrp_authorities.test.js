'use strict';

/**
 * l-f2-qrp-authorities（审计 L2 D#4；sweep 947ec62f §2 QRP；driver INDEPENDENT_AUDIT_20261130/findings_L2_D_strategy_qrp_cycle.md 第 4 行）：
 * A 股研究模块「仍在研究」的题，状态从封存台账推出；过期的预计日期标「已逾期」。研究线的「做 / 不做」不从子题推。
 */
const { dataRoot } = require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const modules = require('../services/ashare-research-modules');
const eff = require('../services/ashare-research-modules/effective');
const stage = require('../services/research-workspace/stage');
const { buildOverview } = require('../services/research-workspace/strategy-overview');

const lock = (entry, decision, sealedOn, extra = {}) => ({ schema: 'ASHARE_SEALED_VERDICT_LOCK_V1', result_id: `ASV-${entry}-x`, entry_id: entry, kind: 'RESULT',
  strategy_ref: 'ASHARE_V6_PAPER', sealed_on: sealedOn, decision, file_sha256: 'a'.repeat(64), refs: [], supersedes_ref: null, production_effect: 'NONE', locked_at: `${sealedOn}T10:00:00+08:00`, ...extra });
const ETF2 = ['510300.SH', '510500.SH', '159915.SZ', '588000.SH', '512100.SH'].map((code) => lock(`CN-R-ETF-2-${code}`, '不做', '2026-11-10'));
const openOf = (registry, line) => registry.modules.flatMap((m) => m.in_progress).find((item) => item.id === line);
const directory = () => ({ strategies: [{ strategy_ref: 'ASHARE_V6_PAPER', market_label: 'A 股', role: 'SYSTEM', lifecycle: 'PAPER_RUNNING', mode_label: '模拟盘' }] });

test('L-F2-1 no sealed rows: an expected date before today (Asia/Shanghai) is overdue; on or after today it is not', () => {
  const late = eff.effective(modules.REGISTRY, { locks: [], today: '2026-12-01' });
  assert.deepEqual([openOf(late, 'R-STK-1').overdue, openOf(late, 'R-ETF-2').overdue], [true, true]);
  assert.equal(openOf(late, 'R-STK-1').state_label_zh, '研究进行中');
  const early = eff.effective(modules.REGISTRY, { locks: [], today: '2026-11-11' });
  assert.deepEqual([openOf(early, 'R-STK-1').overdue, openOf(early, 'R-ETF-2').overdue], [false, false], 'due today is not overdue');
  assert.equal(eff.todayCst(Date.parse('2026-12-01T16:30:00Z')), '2026-12-02', 'the day turns at 00:00 CST');
});

test('L-F2-2 sealed ledger rows replace 研究进行中; supersede keeps the last row; the line decision is not inferred from a sub-question', () => {
  const locks = [lock('CN-R-STK-1-D4', '不做', '2026-11-17'), lock('CN-R-STK-1-D4', '做', '2026-11-18'), ...ETF2, lock('CN-R-ETF-1-A1', '做', '2026-11-12'), { schema: 'OTHER', entry_id: 'CN-R-STK-1-X' }];
  const dir = path.join(dataRoot, 'l-f2-ledger');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'ashare_sealed_verdicts.jsonl');
  fs.writeFileSync(file, locks.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const rows = eff.sealedLocks(file);
  assert.deepEqual(rows.find((r) => r.entry_id === 'CN-R-STK-1-D4').decision, '做');
  const reg = eff.effective(modules.REGISTRY, { locks: rows, today: '2026-12-01' });
  const stk = openOf(reg, 'R-STK-1');
  assert.equal(stk.state_label_zh, '已有封存结果：R-STK-1-D4「做」（2026-11-18，封存台账）');
  assert.deepEqual([stk.state_source, stk.overdue, stk.sealed_results.length], ['SEALED_LEDGER', false, 1]);
  assert.ok(!reg.modules.some((m) => m.verdicts.some((v) => v.id === 'R-STK-1')), 'no line verdict is invented');
  assert.equal(openOf(reg, 'R-ETF-2').state_label_zh, '已有封存结果：5 项均为「不做」（2026-11-10，封存台账）');
  assert.ok(Object.isFrozen(reg) && modules.REGISTRY.modules.every((m) => m.in_progress.every((i) => !('state_source' in i))), 'the registry itself is unchanged');
});

test('L-F2-3 the page producers read it: stage headline and the overview cards (live ledger under the QRP data dir)', () => {
  const live = path.join(dataRoot, 'research', 'ashare_sealed_verdicts.jsonl');
  // before any ledger: overdue on the card and in the headline
  let st = stage.readStages({ strategies: directory().strategies }).get('ASHARE_V6_PAPER');
  assert.match(st.headline_zh, /R-STK-1 研究进行中（预计 2026-11-14，已逾期）/);
  let cards = buildOverview(directory());
  let stock = JSON.stringify(cards);
  assert.match(stock, /预计 2026-11-14（已逾期）/);
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.writeFileSync(live, [lock('CN-R-STK-1-D4', '做', '2026-11-18'), ...ETF2].map((r) => JSON.stringify(r)).join('\n') + '\n');
  st = stage.readStages({ strategies: directory().strategies }).get('ASHARE_V6_PAPER');
  assert.match(st.headline_zh, /个股 \/ 行业 ETF：R-STK-1 已有封存结果：R-STK-1-D4「做」（2026-11-18，封存台账）/);
  assert.doesNotMatch(st.headline_zh, /R-STK-1 研究进行中/);
  cards = buildOverview(directory());
  stock = JSON.stringify(cards);
  assert.match(stock, /已有封存结果：R-STK-1-D4「做」/);
  assert.doesNotMatch(stock, /预计 2026-11-14（已逾期）/, 'a sealed question is not labelled overdue');
});

// D#5（plan-coord 12-01 23:5x 经 ops-coord 转）：签字状态没有登记来源时明说「来源未登记」，与 0、空分开，不从登记里的旧 state 推断；
// plan-coord 12-03 12:00 前交只读签字索引，之后绑定。
test('L-F2-5 production change signature state: SOURCE_NOT_REGISTERED, said in words, never inferred from the 11-07 registry state', () => {
  const cards = buildOverview(directory());
  const etf = cards.parents.find((p) => p.split).modules.find((m) => m.module_id === 'CN_A_BROAD_ETF');
  assert.equal(etf.verdict.signature_state, 'SOURCE_NOT_REGISTERED');
  assert.equal(etf.verdict.qualifier_zh, '生产变更（INDEX_SLEEVE v6）签字状态：来源未登记，不推断；VG 前向影子 11-09 起');
  assert.doesNotMatch(JSON.stringify(cards), /待 Owner 签字/);
});
