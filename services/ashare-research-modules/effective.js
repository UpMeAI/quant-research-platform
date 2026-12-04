'use strict';

/**
 * l-f2-qrp-authorities（审计 L2 D#4，findings_L2_D_strategy_qrp_cycle.md 第 4 行；sweep 947ec62f §2 QRP）：
 * 研究模块登记（config/ashare_research_modules.v1.json）只是手写的起点。页面上「仍在研究」的题，状态改从
 * A 股封存台账（<QRP data>/research/ashare_sealed_verdicts.jsonl，ASHARE_SEALED_VERDICT_LOCK_V1）推出：
 *   - 台账里有这道题的 RESULT 封存（entry_id = CN-<题号> 或 CN-<题号>-<后缀>，同一 entry 取最后一行，即 supersede 后的那一行）：
 *     不再写「研究进行中」，写「已有封存结果：…（封存台账）」，并列出台账行；本模块不替研究线下「做 / 不做」——
 *     子题（如 R-STK-1-D4）的结论不等于研究线的结论，研究线的结论由登记（verdicts[]）给出；
 *   - 台账里没有、而预计日期（expected_by，或 expected_end 的日期）早于今天（Asia/Shanghai）：标「已逾期」。
 * 只读：不写台账、不改登记文件；读不到台账（文件不存在）= 没有封存行，不补数。
 */
const path = require('path');
const { dataDir, read } = require('../../packages/ledger');

const LOCK_SCHEMA = 'ASHARE_SEALED_VERDICT_LOCK_V1';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ledgerFile = () => path.join(dataDir('research'), 'ashare_sealed_verdicts.jsonl');

/** 今天（Asia/Shanghai，YYYY-MM-DD）。 */
const todayCst = (nowMs = Date.now()) => new Date(nowMs + 8 * 3600e3).toISOString().slice(0, 10);

/** 台账的 RESULT 封存行：每个 entry_id 取最后一行（与 ashare-sealed-verdicts headLock 同一读法）。 */
function sealedLocks(file = ledgerFile()) {
  const last = new Map();
  for (const row of read(file)) {
    if (!row || row.schema !== LOCK_SCHEMA || row.kind !== 'RESULT' || typeof row.entry_id !== 'string') continue;
    last.set(row.entry_id, row);
  }
  return [...last.values()].map((row) => ({ entry_id: row.entry_id, decision: row.decision, sealed_on: row.sealed_on || null, result_id: row.result_id || null }));
}

const matches = (id, entryId) => entryId === `CN-${id}` || entryId.startsWith(`CN-${id}-`);

function sealedLabel(rows) {
  const latest = rows.map((r) => r.sealed_on).filter(Boolean).sort().at(-1) || null;
  const when = latest ? `${latest}，` : '';
  const decisions = [...new Set(rows.map((r) => r.decision))];
  if (rows.length === 1) return `已有封存结果：${rows[0].entry_id.slice(3)}「${rows[0].decision}」（${when}封存台账）`;
  if (decisions.length === 1) return `已有封存结果：${rows.length} 项均为「${decisions[0]}」（${when}封存台账）`;
  const tally = decisions.map((d) => `${d} ${rows.filter((r) => r.decision === d).length}`).join('、');
  return `已有封存结果：${rows.length} 项（${tally}；${when}封存台账）`;
}

function expectedDay(item) {
  if (DAY.test(item.expected_by || '')) return item.expected_by;
  if (typeof item.expected_end === 'string' && DAY.test(item.expected_end.slice(0, 10))) return item.expected_end.slice(0, 10);
  return null;
}

function openItem(item, locks, today) {
  const rows = locks.filter((r) => matches(item.id || 'Q0', r.entry_id)).sort((a, b) => a.entry_id.localeCompare(b.entry_id));
  if (rows.length) return { ...item, state_label_zh: sealedLabel(rows), sealed_results: rows, state_source: 'SEALED_LEDGER', overdue: false };
  const day = expectedDay(item);
  return { ...item, sealed_results: [], state_source: 'REGISTRY', overdue: Boolean(day && day < today) };
}

/**
 * 登记 + 封存台账 + 今天 → 页面用的有效登记（新对象，登记本身不变）。
 * @param {object} registry  services/ashare-research-modules 校验过的登记
 * @param {{locks?: object[], today?: string}} [o]
 */
function effective(registry, { locks = sealedLocks(), today = todayCst() } = {}) {
  if (!registry) return registry;
  const modules = registry.modules.map((spec) => ({ ...spec, in_progress: spec.in_progress.map((item) => openItem(item, locks, today)) }));
  const q0 = registry.q0 ? openItem(registry.q0, locks, today) : registry.q0;
  return deepFreeze({ ...JSON.parse(JSON.stringify({ ...registry, modules, ...(registry.q0 ? { q0 } : {}) })), as_of: today, sealed_ledger: 'research/ashare_sealed_verdicts.jsonl' });
}

function deepFreeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
}

module.exports = { LOCK_SCHEMA, ledgerFile, todayCst, sealedLocks, effective };
