'use strict';
/**
 * Router (AGENT_SPEC FREEZE_1 section 3; V5_REUSE_MAP FREEZE_1 section 1, port of Ashare-V5 services/ai_assistant/intent_router.js).
 * Kept from V5: ordered regex routing (deterministic, testable, free) and resolveEntity (ts_code first, then the longest name match).
 * Replaced: the V5 intent list by the 7 minimal classes; the names map now comes from the V6 security-names export, not a V5 file.
 * The forecast detector (forecast.js) is the first step of route(), then the US / crypto scope check (R7).
 */
const { detectForecast, detectOutOfScopeMarket } = require('./forecast');

const norm = (q) => String(q || '').normalize('NFKC');

const exchangeOf = (code) => (/^[6]/.test(code) ? 'SH' : /^[03]/.test(code) ? 'SZ' : /^[489]/.test(code) ? 'BJ' : null);

/**
 * @param {string} text
 * @param {{tsCode: string, name: string}[]} names
 * @returns {{tsCode: string, name: string|null}|null}
 */
function resolveEntity(text, names = []) {
  const t = norm(text);
  const nameOf = (ts) => { const n = names.find((x) => x.tsCode === ts); return n ? n.name : null; };
  // 1. ts_code exact (V5), then a bare 6-digit code (the exchange follows the code's first digit)
  const ts = /(?<!\d)(\d{6})\.(SH|SZ|BJ)(?![A-Za-z])/i.exec(t);
  if (ts) { const code = `${ts[1]}.${ts[2].toUpperCase()}`; return { tsCode: code, name: nameOf(code) }; }
  const bare = /(?<![\d.])(\d{6})(?![\d.])/.exec(t);
  if (bare && exchangeOf(bare[1])) { const code = `${bare[1]}.${exchangeOf(bare[1])}`; return { tsCode: code, name: nameOf(code) }; }
  // 2. name match, the longest wins (V5)
  let best = null;
  for (const n of names) if (n.name && t.includes(n.name) && (!best || n.name.length > best.name.length)) best = n;
  return best ? { tsCode: best.tsCode, name: best.name } : null;
}

/** A research id: R-STK-1, C17-Q4, SEL1, A01 ... (never a 6-digit security code). */
function researchIds(text) {
  const t = norm(text);
  const out = [];
  for (const m of t.matchAll(/(?<![A-Za-z0-9-])([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|[A-Z]{1,6}\d{1,4}[A-Z0-9]*)(?![A-Za-z0-9-])/g)) out.push(m[1]);
  return [...new Set(out)];
}

const PRONOUN = /它|这只|该股|这个股|这支|此股/;
const NAME_LIKE = /[一-龥]{2,6}(?:科技|股份|集团|银行|证券|电子|医药|药业|能源|汽车|智能|控股|实业|传媒|通信|新材|材料|电气|软件|光电|半导体)/;
const RX = Object.freeze({
  PLAYBOOK: /应对|手册|怎么办|该怎么做|要不要(?:买|卖|加|减)|操作建议|怎么操作/,
  TRIAL_LOOKUP: /测过|试过|测试过|跑过|试验|做过哪些/,
  DATA_INVENTORY: /有没有.{0,12}数据|数据.{0,8}(?:覆盖|到哪|有哪些|有什么)|有哪些数据|数据资产|什么数据/,
  VERDICT_WORDS: /结论|为什么(?:不做|做|暂停)|封存|做还是不做|做不做/,
  PATTERN: /形态|K\s*线|k\s*线|蜡烛|图形|技术面/,
  MARKET_STATE: /市场状态|什么状态|仓位档位|档位|大盘|市场环境|市场怎么样|行情状态/,
});

/**
 * @param {string} question
 * @param {{names?: object[], sessionEntity?: object|null}} ctx
 * @returns {{cls: string, entity: object|null, researchIds: string[]}}
 */
function route(question, { names = [], sessionEntity = null } = {}) {
  const q = norm(question).trim();
  const ids = researchIds(q);
  let entity = resolveEntity(q, names);
  if (!entity && sessionEntity && PRONOUN.test(q)) entity = sessionEntity;
  const out = (cls, extra = {}) => ({ cls, entity, researchIds: ids, ...extra });
  // section 3: the forecast detector runs FIRST, then the market scope (R7); everything else is ordered regex
  const fc = detectForecast(q);
  if (fc.hit) return out('FORECAST_REFUSED', { forecastTerms: fc.terms });
  const mkt = detectOutOfScopeMarket(q);
  if (mkt) return out('NOT_YET', { market: mkt });
  if (!q) return out('GENERAL');
  if (RX.PLAYBOOK.test(q)) return out('PLAYBOOK');
  if (RX.TRIAL_LOOKUP.test(q)) return out('TRIAL_LOOKUP');
  if (RX.DATA_INVENTORY.test(q)) return out('DATA_INVENTORY');
  if (ids.length || RX.VERDICT_WORDS.test(q)) {
    if (ids.length || !entity) return out('VERDICT_LOOKUP');
  }
  if (RX.PATTERN.test(q)) return entity ? out('STOCK_PATTERN') : out('NEED_CODE');
  if (RX.MARKET_STATE.test(q)) return out('MARKET_STATE');
  if (entity) return out('STOCK_PATTERN');
  if (NAME_LIKE.test(q)) return out('NEED_CODE');
  return out('GENERAL');
}

module.exports = { resolveEntity, researchIds, route, PRONOUN };
