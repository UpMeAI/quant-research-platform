'use strict';
/**
 * The M2 / M3 answer (POSITION_MGMT_LAYER_V1 FREEZE_1 5beff2f4, P3, PG-7). Composed by this program from the exported readings of the fact pack:
 * no model, no computation of a level, no direction. Every line quotes a reading and cites its fact. M3's continuation statistic is shown as a
 * historical frequency with its sample size (ruling 3); it is never a probability and carries no label. There is no action, target, probability,
 * confidence or advice field: the response keys are closed and the validator scans keys and wording again.
 */
const { isObj, isText, HEX64, ISO8, MARKETS, canonicalJson } = require('./common');
const { scanText, priceNumbersNotIn, packNumbers } = require('./terms');
const { NAMES, FORBIDDEN_KEY } = require('./posmgmt-readings');

const SCHEMA = 'JUDGMENT_DESK_POSMGMT_RESPONSE_V1';
const KEYS = ['schema', 'askedAt', 'factPackSha', 'kind', 'market', 'ref', 'label', 'readings', 'lines', 'flags', 'frequency', 'missing'];
const EXTRA_BANNED = /正T逆势|逆势|建议|可加|买入|卖出|推荐|应当|应该|目标/;
const show = (v) => (v === null ? '缺失' : String(v));

function findReading(pack, kind, ref) {
  const name = kind === 'M2' ? NAMES.M2 : NAMES.M3;
  const idKey = kind === 'M2' ? 'positionId' : 'securityId';
  return pack.facts.find((f) => f.class === 'E' && f.name === name && f.status === 'OK' && isObj(f.value) && f.value[idKey] === ref) || null;
}

function frequencyOf(c) {
  if (!c) return null;
  const sign = c.side === 'UP' ? '+' : '-';
  const beyond = c.side === 'UP' ? '高于' : '低于';
  return {
    windowDays: c.windowDays, touchDays: c.touchDays, aboveDays: c.aboveDays, n: c.touchDays,
    text: `过去 ${c.windowDays} 个交易日中 ${c.touchDays} 日首次触及 ${sign}${c.thresholdPct}%，其中 ${c.aboveDays} 日收盘仍${beyond}该价位（n=${c.touchDays}）`,
  };
}

function m2Lines(f) {
  const v = f.value; const c = v.layer1Cap;
  const lines = [
    `加仓比例 ${show(v.addFraction)}（相对原持仓）：加权成本 ${show(v.weightedCost)}，整仓保本线 ${show(v.breakevenLine)}`,
    `整仓止损距现价 ${show(v.stopDistanceAtr)} 个 ATR${v.stopTooClose === true ? '（标注：太近，容易被扫掉）' : ''}`,
    `最坏情况亏损 ${show(v.worstCaseLoss)}，原始风险 ${show(v.initialRisk)}${v.exceedsInitialRisk === true ? '（标注：EXCEEDS_INITIAL_RISK）' : ''}`,
    c === null ? '第①层上限：缺失' : `第①层上限：状态 ${c.regime}，上限 ${c.capFraction}，${c.withinCap ? '未超' : '超出'}${c.exemption === null ? '' : `，豁免 ${c.exemption}`}`,
  ];
  const flags = [];
  if (v.exceedsInitialRisk === true) flags.push('EXCEEDS_INITIAL_RISK');
  if (v.stopTooClose === true) flags.push('STOP_TOO_CLOSE');
  if (c !== null && c.withinCap === false) flags.push('ABOVE_LAYER1_CAP');
  return { lines, flags, frequency: null };
}

function m3Lines(f) {
  const v = f.value; const freq = frequencyOf(v.continuation);
  const lines = [
    `${v.tType === 'POSITIVE_T' ? '正T' : '倒T'}：拟 T 数量 ${show(v.quantityToT)}，T+1 可用数量 ${show(v.availableQty)}`,
    `保本线（含费用与印花税）${show(v.breakevenLine)}`,
    freq ? `日内延续的历史频率：${freq.text}` : '日内延续的历史频率：缺失',
  ];
  return { lines, flags: [], frequency: freq };
}

/** @returns {{ok: true, response: object} | {ok: false, reason: string}} */
function composePosmgmtAnswer({ pack, packSha, kind, ref, market, askedAt }) {
  const f = findReading(pack, kind, ref);
  if (!f) return { ok: false, reason: kind === 'M2' ? `NO_ROLL_READING:${ref}` : `NO_T_READING:${ref}` };
  const part = kind === 'M2' ? m2Lines(f) : m3Lines(f);
  const response = {
    schema: SCHEMA, askedAt, factPackSha: packSha, kind, market, ref, label: 'READINGS_ONLY',
    readings: [{ factId: f.factId, name: f.name, value: f.value }],
    lines: part.lines.map((text) => ({ factId: f.factId, text })), flags: part.flags, frequency: part.frequency, missing: [...f.value.missing],
  };
  return { ok: true, response };
}

const allKeys = (v, out = []) => { if (Array.isArray(v)) v.forEach((x) => allKeys(x, out)); else if (isObj(v)) for (const [k, x] of Object.entries(v)) { out.push(k); allKeys(x, out); } return out; };

/** @returns {{ok: boolean, codes: string[]}} */
function validatePosmgmtResponse(resp, { pack }) {
  const codes = [];
  if (!isObj(resp)) return { ok: false, codes: ['SHAPE_INVALID'] };
  for (const k of Object.keys(resp)) if (!KEYS.includes(k)) codes.push('UNKNOWN_KEY');
  for (const k of KEYS) if (!(k in resp)) codes.push('MISSING_KEY');
  if (allKeys(resp).some((k) => FORBIDDEN_KEY.test(k))) codes.push('FORBIDDEN_KEY');
  if (codes.length) return { ok: false, codes: [...new Set(codes)] };
  if (resp.schema !== SCHEMA) codes.push('SCHEMA_INVALID');
  if (!ISO8.test(resp.askedAt || '') || !HEX64.test(resp.factPackSha || '') || !MARKETS.includes(resp.market)) codes.push('HEADER_INVALID');
  if (!['M2', 'M3'].includes(resp.kind) || resp.label !== 'READINGS_ONLY') codes.push('KIND_OR_LABEL_INVALID');
  const texts = [];
  if (!Array.isArray(resp.lines) || !resp.lines.length) codes.push('LINES_INVALID');
  else for (const l of resp.lines) { if (!isObj(l) || Object.keys(l).sort().join() !== 'factId,text' || !isText(l.text)) codes.push('LINES_INVALID'); else texts.push(l.text); }
  if (resp.frequency !== null) { if (!isObj(resp.frequency) || !isText(resp.frequency.text)) codes.push('FREQUENCY_INVALID'); else texts.push(resp.frequency.text); }
  const allowed = packNumbers(pack);
  for (const s of texts) {
    codes.push(...scanText(s));
    if (EXTRA_BANNED.test(s) || /概率|可能性|probab/i.test(s)) codes.push('FORBIDDEN_WORDING');
    if (priceNumbersNotIn(s, allowed).length) codes.push('PRICE_NOT_IN_FACTS');
  }
  // the answer must be exactly what the program composes from the pack: nothing added, nothing changed
  if (!codes.length) {
    const again = composePosmgmtAnswer({ pack, packSha: resp.factPackSha, kind: resp.kind, ref: resp.ref, market: resp.market, askedAt: resp.askedAt });
    if (!again.ok || canonicalJson(again.response) !== canonicalJson(resp)) codes.push('NOT_PROGRAM_COMPOSED');
  }
  return { ok: codes.length === 0, codes: [...new Set(codes)] };
}

/** Re-check triggers of ruling 2: the exported record count against the configured thresholds. Unknown stays null. */
function composeTriggers({ pack, thresholds }) {
  const f = pack.facts.find((x) => x.class === 'E' && x.name === NAMES.COUNT && x.status === 'OK');
  if (!f) return null;
  const one = (count, threshold) => ({ count, threshold, reached: count === null ? null : count >= threshold });
  return { factId: f.factId, triggers: { T: one(f.value.tCount, thresholds.T), ROLL: one(f.value.rollCount, thresholds.ROLL) } };
}

module.exports = { SCHEMA, findReading, frequencyOf, composePosmgmtAnswer, validatePosmgmtResponse, composeTriggers };
