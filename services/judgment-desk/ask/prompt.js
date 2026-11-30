'use strict';
/**
 * The ask prompt (AGENT_SPEC FREEZE_1 section 2 (3); V5_REUSE_MAP FREEZE_1 section 1, prompt_builder.js COMMON_SYSTEM constraints kept,
 * citations rewritten as [F-n], every V5 north-star / intent guide dropped, short per-class guides written new).
 * The system text is fixed; its sha256 (askPromptSha256) is what ops admits at the research-queue gateway before the switch goes ON.
 * The user message carries only {class, question, guide, fact pack, and on a retry the validator codes}: no host path, no env value.
 */
const { sha256 } = require('../common');

const ASK_SYSTEM_PROMPT = [
  '你是研究系统的读数整理员，只为一位用户用中文回答问题。你只能读用户消息里的「事实包」（factPack），不能使用事实包以外的任何知识，不看新闻，不做任何市场预测，不预测涨跌。',
  '输出只能是中文纯文本，不要 JSON，不要标题，不要列表符号。',
  '规则：',
  '1. 每一句话都必须以引用结尾，写成 [F-n]，n 是事实包里状态为 OK 的系统事实的编号；一句可以引用多条，例如 [F-1][F-2]。不得引用 owner_statement，不得引用状态为 MISSING 的事实，不得编造编号。',
  '2. 句子里的每个数字都必须原样出现在这句所引用的事实里；不得自己计算、换算、四舍五入或估算任何数字，不得写价位。',
  '3. 不得出现这些词：概率、几率、胜率、可能性、大概率、有望、预计、预期、目标价、目标位、上涨空间、下跌空间、会涨、会跌、看涨、看跌；也不得用 大概、可能、估计、我认为、通常情况、一般来说、似乎、应该是。',
  '4. 形态、状态、结论都只是读数，不得说成买点或操作建议，不得出现 买点、可以买、建议买入、介入、上车、加仓。',
  '5. 事实包里没有的东西不要说；缺少的输入不要编造，也不要引用，程序会在你的回答后面单独写出「数据缺失：…」。',
  '6. 封存结论的 做 / 不做 / 暂停 原样引用，不得改写成更强或更弱的说法。',
  '7. 回答尽量短，最多 6 句。',
].join('\n');
const askPromptSha256 = () => sha256(ASK_SYSTEM_PROMPT);

const GUIDES = Object.freeze({
  MARKET_STATE: '说出事实包里最新一个交易日（businessDate 最大）的风险状态、择时档位、V5 市场状态和仓位系数 k，以及这一天。值为 null 的字段不要说，也不要用别的交易日的值代替，程序会单独列出缺项。只用事实包里规则文本（若有）给出的说法解释含义；没有规则文本就不解释。',
  STOCK_PATTERN: '列出这只股票已确认的 K 线形态：形态名（TA-Lib 名和中文名）与确认日期。事实包里没有的形态一律不提。',
  VERDICT_LOOKUP: '说明这项研究的封存结论（做 / 不做 / 暂停）、封存日期，以及研究总表同一行的状态和强度，逐字引用，不加推断。',
});

/**
 * @param {{cls: string, question: string, pack: object, hintCodes?: string[]}} args
 * @returns {{system: string, user: string}}
 */
function buildAskPrompt({ cls, question, pack, hintCodes = [] }) {
  const body = { class: cls, question, guide: GUIDES[cls] || '', factPack: pack };
  if (hintCodes.length) body.previousAttemptRejected = { codes: hintCodes, note: '上一次回答未通过校验，按这些代码改正后重写；仍须遵守全部规则。' };
  return { system: ASK_SYSTEM_PROMPT, user: JSON.stringify(body) };
}

module.exports = { ASK_SYSTEM_PROMPT, askPromptSha256, GUIDES, buildAskPrompt };
