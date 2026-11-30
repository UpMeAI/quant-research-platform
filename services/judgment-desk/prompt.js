'use strict';
/**
 * The prompt. Built from the fact pack, the level (the program's) and, for A, the manual's action sentence (the program's). Nothing else enters:
 * no host path, no environment value, no file the pack does not name. The system prompt is fixed text; its sha256 is what ops admits at the gateway.
 */
const { sha256 } = require('./common');

const SYSTEM_PROMPT = [
  '你是交易判断台的整理员。你只能读用户消息里的「事实包」，不能使用事实包以外的任何知识，不看新闻，不做任何市场预测。',
  '输出只能是一个 JSON 对象，不要任何解释文字。字段按用户消息里的 required 说明给出。',
  '规则：',
  '1. 每条依据 basis 的 factId 必须是事实包里状态为 OK 的系统事实（F-n）；不得引用 Owner 陈述（owner_statement），不得引用状态为 MISSING 的事实。',
  '2. 不得出现目标价、止盈价位、概率、胜率、预期收益、预期涨跌幅、置信度，也不得自己算任何价位；价格数字只能原样引用事实包里已有的读数。',
  '3. 你不判断级别，不写标签；输出里的 level、label 会被忽略。',
  '4. 缺少的输入不要编造，也不要引用；写进 basis 之外的说明即可，程序会单独列出缺项。',
  '5. registeredMechanismIds 只能从用户消息给出的机制登记表里选，选不出就给空数组。',
].join('\n');
const systemPromptSha256 = () => sha256(SYSTEM_PROMPT);

function buildPrompt({ pack, level, manualAction, registerList, question }) {
  const required = level === 'A'
    ? { basis: '[{factId, text}] 至少一条：每条说明这条读数对本应对意味着什么', againstEvidence: '[{factId, text}] 可为空：相反的读数' }
    : { action: '一句应对建议（文字），不含预测词', basis: '[{factId, text}] 至少一条', invalidation: '[string] 至少一条：什么情况下这条应对失效', againstEvidence: '[{factId, text}] 可为空：相反的读数或封存结论', registeredMechanismIds: '[string] 从 registerList 选，可为空' };
  const body = { level, question, required, factPack: pack };
  if (level === 'A') body.manualAction = manualAction;
  else body.registerList = registerList;
  return { system: SYSTEM_PROMPT, user: JSON.stringify(body) };
}

module.exports = { SYSTEM_PROMPT, systemPromptSha256, buildPrompt };
