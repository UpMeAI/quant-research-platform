'use strict';
/**
 * Shapes of the position-management facts (POSITION_MGMT_LAYER_V1 FREEZE_1 5beff2f4; contract file config/posmgmt_fact_shapes.v1.json).
 * Closed keys, no probability / target / advice / direction field. A null value must be listed in `missing` and a listed key must be null:
 * unknown stays distinct from zero and from false. Pure; throws JD_POSMGMT_SHAPE.
 */
const { need, isObj, isText } = require('./common');

const NAMES = Object.freeze({ M2: 'posmgmt_roll_reading', M3: 'posmgmt_t_reading', GUARD: 'posmgmt_position_guard', COUNT: 'posmgmt_manual_record_count' });
const FORBIDDEN_KEY = /target|prob|win_?rate|confidence|advice|advis|recommend|suggest|signal|expect|forecast|buy|sell|(?:^|[^a-z])action|direction|目标|概率|建议|胜率|置信/i;
const T_TYPES = ['POSITIVE_T', 'INVERSE_T'];
const SIDES = ['UP', 'DOWN'];

const bad = (d) => need(false, 'JD_POSMGMT_SHAPE', d);
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const nonNegInt = (v) => Number.isInteger(v) && v >= 0;
const closed = (o, keys, where) => {
  if (!isObj(o)) bad(`${where}: not an object`);
  for (const k of Object.keys(o)) { if (!keys.includes(k)) bad(`${where}: unknown key ${k}`); if (FORBIDDEN_KEY.test(k)) bad(`${where}: forbidden key ${k}`); }
  for (const k of keys) if (!(k in o)) bad(`${where}: missing key ${k}`);
};
function nullsListed(v, nullable, where) {
  if (!Array.isArray(v.missing) || !v.missing.every(isText) || new Set(v.missing).size !== v.missing.length) bad(`${where}: missing list`);
  for (const k of v.missing) if (!nullable.includes(k) || v[k] !== null) bad(`${where}: ${k} listed in missing but not null`);
  for (const k of nullable) if (v[k] === null && !v.missing.includes(k)) bad(`${where}: ${k} is null but not listed in missing`);
}
const optNum = (v, k, w) => { if (v[k] !== null && !num(v[k])) bad(`${w}: ${k}`); };
const optBool = (v, k, w) => { if (v[k] !== null && typeof v[k] !== 'boolean') bad(`${w}: ${k}`); };

const M2_KEYS = ['positionId', 'securityId', 'addFraction', 'weightedCost', 'breakevenLine', 'stopDistanceAtr', 'stopTooClose', 'worstCaseLoss', 'initialRisk', 'exceedsInitialRisk', 'layer1Cap', 'missing'];
const M2_NULLABLE = ['addFraction', 'weightedCost', 'breakevenLine', 'stopDistanceAtr', 'stopTooClose', 'worstCaseLoss', 'initialRisk', 'exceedsInitialRisk', 'layer1Cap'];
function checkM2(v) {
  const w = NAMES.M2;
  closed(v, M2_KEYS, w);
  if (!isText(v.positionId) || !isText(v.securityId)) bad(`${w}: ids`);
  for (const k of ['addFraction', 'weightedCost', 'breakevenLine', 'stopDistanceAtr', 'worstCaseLoss', 'initialRisk']) optNum(v, k, w);
  for (const k of ['stopTooClose', 'exceedsInitialRisk']) optBool(v, k, w);
  if (v.layer1Cap !== null) {
    closed(v.layer1Cap, ['regime', 'capFraction', 'withinCap', 'exemption'], `${w}.layer1Cap`);
    const c = v.layer1Cap;
    if (!isText(c.regime) || !num(c.capFraction) || typeof c.withinCap !== 'boolean' || !(c.exemption === null || isText(c.exemption))) bad(`${w}.layer1Cap`);
  }
  nullsListed(v, M2_NULLABLE, w);
}

const M3_KEYS = ['securityId', 'tType', 'quantityToT', 'availableQty', 'breakevenLine', 'continuation', 'missing'];
const M3_NULLABLE = ['quantityToT', 'availableQty', 'breakevenLine', 'continuation'];
function checkM3(v) {
  const w = NAMES.M3;
  closed(v, M3_KEYS, w);
  if (!isText(v.securityId) || !T_TYPES.includes(v.tType)) bad(`${w}: securityId/tType`);
  for (const k of ['quantityToT', 'availableQty', 'breakevenLine']) optNum(v, k, w);
  if (v.continuation !== null) {
    closed(v.continuation, ['side', 'thresholdPct', 'windowDays', 'touchDays', 'aboveDays'], `${w}.continuation`);
    const c = v.continuation;
    if (!SIDES.includes(c.side) || !num(c.thresholdPct) || c.thresholdPct <= 0 || !nonNegInt(c.windowDays) || !nonNegInt(c.touchDays) || !nonNegInt(c.aboveDays)) bad(`${w}.continuation`);
    if (c.touchDays > c.windowDays || c.aboveDays > c.touchDays) bad(`${w}.continuation: counts out of order`);
  }
  nullsListed(v, M3_NULLABLE, w);
}

// POSITION_GUARD_V1 readings (M1), JD_SOURCES_E ruling NOTE_1 dfea22de: per position, cost, unrealised P&L, the break-even line and the trail line.
const GUARD_KEYS = ['positionId', 'securityId', 'cost', 'unrealisedPnl', 'breakevenLine', 'trailLine', 'missing'];
const GUARD_NULLABLE = ['cost', 'unrealisedPnl', 'breakevenLine', 'trailLine'];
function checkGuard(v) {
  const w = NAMES.GUARD;
  closed(v, GUARD_KEYS, w);
  if (!isText(v.positionId) || !isText(v.securityId)) bad(`${w}: ids`);
  for (const k of GUARD_NULLABLE) optNum(v, k, w);
  nullsListed(v, GUARD_NULLABLE, w);
}

function checkCount(v) {
  const w = NAMES.COUNT;
  closed(v, ['tCount', 'rollCount', 'missing'], w);
  for (const k of ['tCount', 'rollCount']) if (v[k] !== null && !nonNegInt(v[k])) bad(`${w}: ${k}`);
  nullsListed(v, ['tCount', 'rollCount'], w);
}

const CHECKS = { [NAMES.M2]: checkM2, [NAMES.M3]: checkM3, [NAMES.GUARD]: checkGuard, [NAMES.COUNT]: checkCount };
const isPosmgmtName = (name) => typeof name === 'string' && name.startsWith('posmgmt_');
function validateReading(name, value) {
  if (!CHECKS[name]) bad(`unknown fact name ${name}`);
  CHECKS[name](value);
  return true;
}

module.exports = { NAMES, FORBIDDEN_KEY, T_TYPES, SIDES, isPosmgmtName, validateReading };
