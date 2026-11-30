'use strict';
/**
 * The A-level action (spec 4.3, JD-5). Composed by the program from the frozen playbook wording (config/judgment_desk_playbook_actions.v1.json,
 * quoted from OWNER_PLAYBOOKS_V1_FREEZE_1) and from values of the PLAYBOOK_STATE_V1 file: earliestSession, batchesBought, triggerLevels.
 * Trigger levels are quoted as the state file gives them; no level is computed here. The model never writes this sentence.
 */
const fs = require('fs');
const { SCHEMAS, HEX64, JudgmentDeskError, need, isObj, isText } = require('./common');
const DEFAULT_ACTIONS_FILE = require('path').join(__dirname, '..', '..', 'config', 'judgment_desk_playbook_actions.v1.json');

const KINDS = ['NONE', 'BUY_BATCH', 'SELL_QUARTER', 'HAND_OVER_TO_RULE_C', 'TIMEOUT_TO_RULE_C'];
const STATES = ['S0', 'S1', 'S1_PAUSED', 'S2', 'ENDED'];

function loadActions(file = DEFAULT_ACTIONS_FILE) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = (d) => need(false, 'JD_ACTIONS_INVALID', d);
  if (!isObj(cfg) || cfg.schema !== SCHEMAS.ACTIONS || !isObj(cfg.playbooks)) bad('header');
  for (const [id, pb] of Object.entries(cfg.playbooks)) {
    if (!isObj(pb) || !HEX64.test(pb.contractSha256 || '') || !isText(pb.market)) bad(`${id}: header`);
    if (!Array.isArray(pb.activeStates) || !pb.activeStates.every((s) => STATES.includes(s))) bad(`${id}: activeStates`);
    for (const s of STATES) if (!isText(pb.stateText && pb.stateText[s])) bad(`${id}: stateText.${s}`);
    for (const k of KINDS) if (!isText(pb.kindText && pb.kindText[k])) bad(`${id}: kindText.${k}`);
    for (const k of ['batchesText', 'triggerLevelsText', 'earliestSessionNull']) if (!isText(pb[k])) bad(`${id}: ${k}`);
    if (!isObj(pb.sideText) || !isText(pb.sideText.BUY) || !isText(pb.sideText.SELL)) bad(`${id}: sideText`);
    if (!Array.isArray(pb.invalidation) || !pb.invalidation.length || !pb.invalidation.every(isText)) bad(`${id}: invalidation`);
  }
  return cfg;
}

const fill = (tpl, vals) => tpl.replace(/\{(\w+)\}/g, (_, k) => String(vals[k]));

/** @returns {{action: string, invalidation: string[], citedFactIds: string[], playbookId: string}} */
function composeAction(pack, actionsCfg) {
  const st = pack.facts.find((f) => f.name === 'playbook_state' && f.class === 'A' && f.status === 'OK');
  const next = pack.facts.find((f) => f.name === 'playbook_next_action' && f.class === 'A');
  const ep = pack.facts.find((f) => f.name === 'playbook_episode' && f.class === 'A');
  if (!st || !next || !ep) throw new JudgmentDeskError('JD_ACTION_NO_PLAYBOOK_FACTS');
  const pb = actionsCfg.playbooks[st.value.playbookId];
  need(pb, 'JD_ACTION_PLAYBOOK_UNKNOWN', st.value.playbookId);
  const cited = [st.factId];
  const kind = fill(pb.kindText[next.value.kind], { earliestSession: next.value.earliestSession === null ? pb.earliestSessionNull : next.value.earliestSession });
  cited.push(next.factId);
  const parts = [`${pb.stateText[st.value.state]}：${kind}`];
  if (['S1', 'S1_PAUSED', 'S2'].includes(st.value.state)) { parts.push(fill(pb.batchesText, { batchesBought: ep.value.batchesBought })); cited.push(ep.factId); }
  if (next.value.triggerLevels.length) {
    parts.push(`${pb.triggerLevelsText}：${next.value.triggerLevels.map((l) => `${l.securityId} ${l.level}（${pb.sideText[l.side]}）`).join('、')}`);
  }
  const ids = [...new Set(cited)].sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
  return { action: `${parts.join('；')}。（${ids.join('、')}）`, invalidation: [...pb.invalidation], citedFactIds: ids, playbookId: st.value.playbookId };
}

module.exports = { DEFAULT_ACTIONS_FILE, KINDS, loadActions, composeAction };
