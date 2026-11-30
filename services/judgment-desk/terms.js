'use strict';
/**
 * Forbidden wording and numbers (spec section 4.2). The answer has no place for a target price, a take-profit level, a probability, a win rate,
 * an expected return or a confidence. The text scan is the desk list (PREDICTIVE_TERMS, parity with portfolio-desk and QRP lexicon, pinned by
 * tests/fixtures/qrp-prediction-terms.json) plus number patterns. A hit voids the whole answer.
 */
const { numbersIn } = require('./common');

const PREDICTIVE_TERMS = Object.freeze([
  '预计', '预测', '目标价', '概率', '看涨', '看跌', '大概率', '将会', '必然', '必将', '预期收益',
  '会涨', '会跌', '上涨概率', '看多', '看空',
  'forecast', 'expected return', 'probability', 'target price', 'hit rate', 'win rate', 'expectancy',
  'will rise', 'expect', 'target', 'outperform',
]);

/** Extra patterns the spec adds: price targets, probabilities written as numbers, "see X yuan", and the neighbouring words (take-profit, win rate, confidence, expected move). */
const PATTERNS = Object.freeze([
  ['TARGET_PRICE', /目标价|目标位|止盈价|止盈位|止盈点/],
  ['PROBABILITY_PERCENT', /\d+(?:\.\d+)?\s*%\s*(?:的)?\s*概率|概率\s*(?:约|大约|为|是|在)?\s*\d/],
  ['SEE_PRICE', /看到\s*[¥￥$]?\s*\d+(?:\.\d+)?\s*(?:元|块|点|美元)?/],
  ['WIN_RATE', /胜率|赔率|命中率/],
  ['CONFIDENCE', /置信度|把握度|confidence/i],
  ['EXPECTED_MOVE', /预期涨跌幅|预期涨幅|预期跌幅|预期收益率|涨跌幅预期/],
]);

// a number next to a price marker is a price: it must already be a reading in the pack
const PRICE_NUMBER = [
  /(\d+(?:\.\d+)?)\s*(?:元|块钱|块|美元|美金|USDT|点位)/g,
  /[¥￥$]\s*(\d+(?:\.\d+)?)/g,
  /(?:价位|价格|位于|跌到|涨到|冲到|站上|跌破|突破)\s*[:：]?\s*(\d+(?:\.\d+)?)/g,
];

/** @returns {string[]} codes FORBIDDEN_TERM:<term> / FORBIDDEN_PATTERN:<name> (empty = clean) */
function scanText(text) {
  const out = [];
  const t = String(text);
  const low = t.toLowerCase();
  for (const term of PREDICTIVE_TERMS) if (low.includes(term.toLowerCase())) out.push(`FORBIDDEN_TERM:${term}`);
  for (const [name, re] of PATTERNS) if (re.test(t)) out.push(`FORBIDDEN_PATTERN:${name}`);
  return out;
}

/** Price-like numbers in a text that are not in the allowed set (numbers present in the pack's facts). */
function priceNumbersNotIn(text, allowed) {
  const bad = [];
  for (const re of PRICE_NUMBER) for (const m of String(text).matchAll(re)) if (!allowed.has(String(Number(m[1])))) bad.push(m[1]);
  return [...new Set(bad)];
}

/** Numbers (canonical strings) of a pack's non-Owner facts. */
const packNumbers = (pack) => numbersIn(pack.facts.filter((f) => f.class !== 'OWNER').map((f) => f.value));

module.exports = { PREDICTIVE_TERMS, PATTERNS, scanText, priceNumbersNotIn, packNumbers };
