'use strict';

/**
 * STRATEGY_STATUS_PROJECTION_V1 —— 策略的「运行状态」与「研究结论」两列的唯一生产者（workplan l-f3-verdict-split；
 * 审计 L3 / L5 / L30，修复 F3）。
 *
 * 以前一个绿色「做」同时表示「在模拟盘运行」和「研究结论为做」。这里把两件事拆开：
 *   - runState：Desk 目录的运行事实（lifecycle.code）。OPEN / OBSERVING → 运行中；RUN_OFF → 收尾（代码 WINDING_DOWN：与 RUNNING 同前缀的 RUN_OFF 在码点序与 locale 序下排序不同，desk 的哈希要求两者一致）；CLOSED → 关闭；
 *     NOT_YET_EFFECTIVE → 尚未生效；其他 → 状态不明（不折叠进三态）。
 *   - researchVerdict：封存的研究结论。A 股研究模块取登记里 CONCLUDED 的做 / 不做；其他策略取 Q0 基线锁的结论
 *     （SUPPORTED → 做，NOT_PASSED → 不做，INSUFFICIENT → 证据不足）。没有结论 → NONE：有研究记录或待研究题写
 *     「研究未结论」，没有写「未研究」。在模拟盘运行、影子观察都不改变研究结论。
 * QRP 策略总览与 desk 读同一份投影；两边都不自己判断。desk 文件由 toFile 给出（contentHash = 深排序 JSON 的 sha256，
 * 与 portfolio-desk src/canonical.js contentHash 同一算法）。
 */

const crypto = require('crypto');

const CONTRACT = 'STRATEGY_STATUS_PROJECTION_V1';
const RUN_STATES = Object.freeze({
  RUNNING: '运行中', WINDING_DOWN: '收尾', CLOSED: '关闭', NOT_STARTED: '尚未生效', UNKNOWN: '状态不明',
});
const RUN_STATE_OF_LIFECYCLE = Object.freeze({
  OPEN: 'RUNNING', OBSERVING: 'RUNNING', RUN_OFF: 'WINDING_DOWN', CLOSED: 'CLOSED', NOT_YET_EFFECTIVE: 'NOT_STARTED',
});
const VERDICTS = Object.freeze({ DO: '做', DONT: '不做', INSUFFICIENT: '证据不足', NONE: '未研究' });
const NONE_WITH_RECORD_ZH = '研究未结论';
const Q0_VERDICT = Object.freeze({ SUPPORTED: 'DO', NOT_PASSED: 'DONT', INSUFFICIENT: 'INSUFFICIENT' });
const MODULE_DECISION = Object.freeze({ 做: 'DO', 不做: 'DONT' });

function runStateOf(lifecycle) {
  const code = (lifecycle && RUN_STATE_OF_LIFECYCLE[lifecycle.code]) || 'UNKNOWN';
  return { code, label_zh: RUN_STATES[code] };
}

/** moduleVerdict = A 股模块研究线上 CONCLUDED 的登记结论 { decision, id }；stage = services/research-workspace/stage.js 的投影。 */
function researchVerdictOf({ stage = null, moduleVerdict = null, researching = false } = {}) {
  if (moduleVerdict && MODULE_DECISION[moduleVerdict.decision]) {
    const code = MODULE_DECISION[moduleVerdict.decision];
    return { code, label_zh: VERDICTS[code], source_ref: moduleVerdict.id || null };
  }
  const code = stage && Q0_VERDICT[stage.q0_verdict_state];
  if (code) return { code, label_zh: VERDICTS[code], source_ref: stage.q0_result_id || null };
  const hasRecord = researching || Boolean(stage && (stage.has_record || (stage.counts && stage.counts.open > 0)));
  return { code: 'NONE', label_zh: hasRecord ? NONE_WITH_RECORD_ZH : VERDICTS.NONE, source_ref: null };
}

function statusOf(input) {
  const runState = runStateOf(input.lifecycle);
  const researchVerdict = researchVerdictOf(input);
  return { runState, researchVerdict, label_zh: `${runState.label_zh} · ${researchVerdict.label_zh}` };
}

const zero = (table) => Object.fromEntries(Object.keys(table).map((key) => [key, 0]));

/** cards：策略总览的卡片（每张已带 status）。 */
function buildProjection(cards) {
  const rows = cards.map((card) => ({
    moduleRef: card.module_ref, strategyRef: card.strategy_ref, marketLabel: card.market_label, name: card.name,
    runState: { ...card.status.runState },
    researchVerdict: { code: card.status.researchVerdict.code, label_zh: card.status.researchVerdict.label_zh, sourceRef: card.status.researchVerdict.source_ref },
    label_zh: card.status.label_zh,
  }));
  const counts = { runState: zero(RUN_STATES), researchVerdict: zero(VERDICTS) };
  for (const row of rows) {
    counts.runState[row.runState.code] += 1;
    counts.researchVerdict[row.researchVerdict.code] += 1;
  }
  return { schemaVersion: 1, contract: CONTRACT, producer: 'QRP', rows, counts };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** desk 文件 STRATEGY_STATUS.json 的内容。 */
function toFile(projection, { generatedAt = new Date().toISOString() } = {}) {
  const body = { ...projection, generatedAt };
  return { ...body, contentHash: crypto.createHash('sha256').update(canonicalJson(body)).digest('hex') };
}

module.exports = { CONTRACT, RUN_STATES, VERDICTS, NONE_WITH_RECORD_ZH, runStateOf, researchVerdictOf, statusOf, buildProjection, toFile, canonicalJson };
