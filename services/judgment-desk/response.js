'use strict';
/** Assembly of JUDGMENT_DESK_RESPONSE_V1 (spec 4.1). Level, label, playbook, factPackSha and the missing list are the program's; the model supplies only text and citations. */
const { SCHEMAS } = require('./common');
const { composeAction } = require('./actions');

const REFUSAL_TEXT = Object.freeze({ NO_SYSTEM_INPUT: '没有系统输入，不给交易应对。', INSUFFICIENT_INPUT: '系统输入不足，不给交易应对。' });
const LABELS = Object.freeze({ A: 'PLAYBOOK', B: '未经验证', REFUSED: null });
const VALIDATION_FAILED_TEXT = '回答未通过校验';

function assembleResponse({ pack, packSha, level, market, askedAt, parsed, actionsCfg, mechanismRequest }) {
  const base = { schema: SCHEMAS.RESPONSE, askedAt, factPackSha: packSha, level: level.level, market, label: LABELS[level.level], mechanismRequest };
  if (level.level === 'REFUSED') {
    return { ...base, playbook: { id: null, state: null, contractSha: null }, response: { action: REFUSAL_TEXT[level.reason], basis: [], invalidation: [], againstEvidence: [], missing: [...pack.missing] } };
  }
  if (level.level === 'A') {
    const a = composeAction(pack, actionsCfg);
    return { ...base, playbook: { ...level.playbook }, response: { action: a.action, basis: parsed.basis, invalidation: a.invalidation, againstEvidence: parsed.againstEvidence, missing: [...pack.missing] } };
  }
  return { ...base, playbook: { id: null, state: null, contractSha: null }, response: { action: parsed.action, basis: parsed.basis, invalidation: parsed.invalidation, againstEvidence: parsed.againstEvidence, missing: [...pack.missing] } };
}

module.exports = { REFUSAL_TEXT, LABELS, VALIDATION_FAILED_TEXT, assembleResponse };
