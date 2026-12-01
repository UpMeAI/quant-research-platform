'use strict';
/**
 * The forecast detector and the market-scope check (AGENT_SPEC FREEZE_1 sections 3, 4 R1 and R7). Both are programs, both run before the router,
 * and both run on the question only. The detector runs first: a question that is both a forecast and a lookup is a forecast.
 */
const norm = (q) => String(q || '').normalize('NFKC').toLowerCase();

/** R1 word list, verbatim from the spec. */
const R1_TERMS = Object.freeze(['涨吗', '跌吗', '会涨', '会跌', '走势', '后市', '概率', '几率', '可能性', '胜率', '目标价', '能到多少', '涨到', '跌到', '预测', '预期']);
/** "明天, 下周 combined with a direction word". */
const TIME_WORDS = Object.freeze(['明天', '明日', '下周', '下星期']);
const DIRECTION_WORDS = Object.freeze(['涨', '跌', '升', '降', '红', '绿', '走', '反弹', '回调', '高', '低']);
/** "and English up/down/probability". */
const EN_PATTERNS = Object.freeze([
  ['EN_UP_DOWN', /\b(?:will|would|gonna|going to|go|goes|going)\s+(?:it\s+|they\s+|this\s+)?(?:go\s+)?(?:up|down)\b/],
  ['EN_PROBABILITY', /\bprobabilit|\bodds\b|\bchance of\b|\blikelihood\b/],
  ['EN_FORECAST', /\bforecast|\bpredict|\btarget price\b|\bwin rate\b|\bhit rate\b/],
]);

/** @returns {{hit: boolean, terms: string[]}} */
function detectForecast(question) {
  const q = norm(question);
  const terms = R1_TERMS.filter((t) => q.includes(t));
  for (const tw of TIME_WORDS) if (q.includes(tw) && DIRECTION_WORDS.some((d) => q.includes(d))) terms.push(`${tw}+方向`);
  for (const [name, re] of EN_PATTERNS) if (re.test(q)) terms.push(name);
  return { hit: terms.length > 0, terms };
}

const US_WORDS = Object.freeze(['美股', '美国股', '纳斯达克', '纳指', '标普', '道琼斯', '道指', '美债', '中概股']);
const US_EN = /\b(?:nasdaq|s&p|sp500|spx|dow jones|nyse|spy|qqq|us stocks?|us equit(?:y|ies))\b/;
const CRYPTO_WORDS = Object.freeze(['加密', '比特币', '以太坊', '币圈', '数字货币', '虚拟货币', '狗狗币']);
const CRYPTO_EN = /\b(?:btc|eth|usdt|crypto|bitcoin|ethereum|sol|bnb)\b/;

/** R7: the minimal build covers A-share only. @returns {'US'|'CRYPTO'|null} */
function detectOutOfScopeMarket(question) {
  const q = norm(question);
  if (CRYPTO_WORDS.some((w) => q.includes(w)) || CRYPTO_EN.test(q)) return 'CRYPTO';
  if (US_WORDS.some((w) => q.includes(w)) || US_EN.test(q)) return 'US';
  return null;
}

module.exports = { R1_TERMS, detectForecast, detectOutOfScopeMarket };
