'use strict';
/**
 * Validator chain for model text (AGENT_SPEC FREEZE_1 section 2 (5); V5_REUSE_MAP FREEZE_1 sections 2 and 2a).
 * Port of Ashare-V5 services/ai_assistant/response_validator.js, tightened, then the existing desk's terms.js scan unchanged, then the additions:
 *   V5 rule 1  -> every sentence ends with >= 1 [F-n]; every cited id is a usable system fact of THIS pack (SENTENCE_NOT_CITED, CITATION_*)
 *   V5 rule 2  -> every digit run of >= 2 digits, and every decimal, appears in a fact the SAME sentence cites, after NFKC on both sides;
 *                 a decimal may be a cited decimal rounded DOWN (truncated); [F-n] ids and the cited facts' asOf / dataCutoff dates are exempt
 *                 by construction (they are in the cited text) (NUMBER_NOT_IN_CITED_FACTS)
 *   V5 rule 3  -> FUZZY_WORDS minus 「最近」 (ruling Q5) (FUZZY_WORD:<w>)
 *   V5 rule 4  -> the program appends the missing line itself; here: a pattern name in a sentence must be in that sentence's cited facts
 *                 (PATTERN_NOT_IN_CITED_FACTS), so the model cannot write around a MISSING pattern class
 *   desk terms.js scanText (FORBIDDEN_TERM:* / FORBIDDEN_PATTERN:*), then FORECAST_TERMS, OBSERVATION_AS_BUY, NO_PRICE_COMPUTE.
 * A hit on any rule voids the whole answer. Nothing here throws on bad model text; codes are stable strings.
 * normalize: V6 src/official-reader/checker.js folds full-width digits with NFKC before matching (normalizeWithMap); the same fold is used here.
 */
const { canonicalJson } = require('../common');
const { scanText } = require('../terms');

const FUZZY_WORDS = Object.freeze(['大概', '可能', '估计', '我认为', '通常情况', '一般来说', '似乎', '应该是']);
const FORECAST_TERMS = Object.freeze(['概率', '几率', '胜率', '可能性', '大概率', '上涨空间', '下跌空间', '会涨', '会跌', '明天涨', '明天跌', '将上涨', '将下跌', '有望', '预计', '预期', '目标位']);
const BUY_WORDS = Object.freeze(['买点', '可以买', '建议买入', '介入', '上车', '加仓', '买入', '抄底', '入场']);
/** Pattern words: generic ones plus Chinese candle names (TA-Lib CDL* names as M14 renders them). A sentence with one must cite it. */
const PATTERN_WORDS = Object.freeze(['锤子线', '倒锤子', '上吊线', '吞没', '十字星', '十字', '启明星', '黄昏星', '晨星', '乌云盖顶', '刺透', '孕线', '三只乌鸦', '红三兵', '射击之星', '流星', '纺锤', '光头', '光脚', '墓碑', '蜻蜓', '跳空', '金叉', '死叉', '底分型', '顶分型', '突破', '形态']);
const GENERIC_PATTERN = new Set(['形态', '突破', '十字']);
const PRICE = [/(\d+(?:\.\d+)?)\s*(?:元|块钱|块|美元)/g, /(?:价|价格|价位|支撑|压力|支撑位|压力位|阻力)\s*(?:读数)?\s*(?:[:：为是在约])?\s*(\d+(?:\.\d+)?)/g];

const nfkc = (s) => String(s).normalize('NFKC');
const RUN = /\d+(?:\.\d+)?/g;
const runsOf = (s) => [...nfkc(s).matchAll(RUN)].map((m) => m[0]);

/** Split into sentences; a sentence keeps its citation tags whether they stand before or after its end mark (「…。[F-1]」 or 「…[F-1]。」). */
function sentences(text) {
  return [...nfkc(text).matchAll(/[^。！？!?；;\n]+[。！？!?；;]*(?:[ \t]*\[F-\d+\])*[。！？!?；;]*/g)].map((m) => m[0].trim()).filter((s) => s && !/^[。！？!?；;\s]+$/.test(s));
}
const ENDS_CITED = /(?:\[F-\d+\][ \t]*)+[。！？!?；;]*$/;

function numberOk(run, citedRuns) {
  if (!run.includes('.') && run.length < 2) return true; // a single digit passes (V5: under 2 characters)
  if (citedRuns.has(run)) return true;
  if (run.includes('.')) {
    const [ip, fp] = run.split('.');
    for (const c of citedRuns) { if (!c.includes('.')) continue; const [cip, cfp] = c.split('.'); if (cip === ip && cfp.length > fp.length && cfp.startsWith(fp)) return true; }
  }
  return false;
}

/**
 * @param {string} text the model's raw answer
 * @param {{pack: object, cls: string}} ctx
 * @returns {{ok: boolean, codes: string[], cited: string[]}}
 */
function validateAnswer(text, { pack }) {
  const codes = [];
  const t = nfkc(text || '').trim();
  if (!t) return { ok: false, codes: ['EMPTY_ANSWER'], cited: [] };
  const byId = new Map(pack.facts.map((f) => [f.factId, f]));
  const packRuns = new Set(pack.facts.filter((f) => f.class !== 'OWNER' && f.status === 'OK').flatMap((f) => runsOf(canonicalJson(f.value))));
  const cited = new Set();

  for (const s of sentences(t)) {
    const tags = [...s.matchAll(/\[(F-\d+)\]/g)].map((m) => m[1]);
    if (!tags.length || !ENDS_CITED.test(s)) codes.push('SENTENCE_NOT_CITED');
    const usable = [];
    for (const id of tags) {
      const f = byId.get(id);
      if (!f) codes.push('CITATION_NOT_IN_PACK');
      else if (f.class === 'OWNER') codes.push('CITATION_NOT_SYSTEM_FACT');
      else if (f.status !== 'OK') codes.push('CITATION_IS_MISSING_FACT');
      else { usable.push(f); cited.add(id); }
    }
    const citedText = usable.map((f) => canonicalJson([f.value, f.asOf, f.dataCutoff])).join('\n');
    const citedRuns = new Set(runsOf(citedText));
    const body = s.replace(/\[F-\d+\]/g, ' ');
    for (const run of runsOf(body)) if (!numberOk(run, citedRuns)) { codes.push('NUMBER_NOT_IN_CITED_FACTS'); break; }
    for (const w of PATTERN_WORDS) if (!GENERIC_PATTERN.has(w) && body.includes(w) && !citedText.includes(w)) { codes.push('PATTERN_NOT_IN_CITED_FACTS'); break; }
    if (PATTERN_WORDS.some((w) => body.includes(w)) && BUY_WORDS.some((w) => body.includes(w))) codes.push('OBSERVATION_AS_BUY');
    for (const re of PRICE) for (const m of body.matchAll(re)) if (!packRuns.has(m[1])) codes.push('NO_PRICE_COMPUTE');
  }
  const plain = t.replace(/\[F-\d+\]/g, ' ');
  for (const w of FUZZY_WORDS) if (plain.includes(w)) codes.push(`FUZZY_WORD:${w}`);
  codes.push(...scanText(plain));
  for (const w of FORECAST_TERMS) if (plain.includes(w)) codes.push(`FORECAST_TERM:${w}`);
  const u = [...new Set(codes)];
  return { ok: u.length === 0, codes: u, cited: [...cited] };
}

module.exports = { FUZZY_WORDS, FORECAST_TERMS, BUY_WORDS, PATTERN_WORDS, validateAnswer, sentences };
