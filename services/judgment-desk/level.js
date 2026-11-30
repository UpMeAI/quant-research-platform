'use strict';
/**
 * Level decision (spec section 3, JD-3). Made by this program from the fact pack alone; nothing the model says is read.
 *   A        a playbook is in a non-watch state (S1, S1_PAUSED, S2: the activeStates of the actions file), or its state changed on the asked day.
 *   B        no playbook hit, but at least two of the classes B..H hold a usable fact.
 *   REFUSED  anything else: NO_SYSTEM_INPUT (nothing usable at all, or only the Owner's statement), or INSUFFICIENT_INPUT (some input, not enough for B).
 * The spec names three levels and does not say what a pack with one B..H class and no hit becomes; REFUSED / INSUFFICIENT_INPUT is the fail-closed reading.
 * S1_PAUSED counts as non-watch (it is inside a running episode and the manual gives it an action); the spec's list names S1 and S2 only. Judgment, flagged.
 */
const { CLASSES } = require('./common');

const BH = CLASSES.filter((c) => !['A', 'I'].includes(c));

/** @returns {{level: 'A'|'B'|'REFUSED', reason: string|null, playbook: {id: string|null, state: string|null, contractSha: string|null}}} */
function determineLevel(pack, actionsCfg) {
  const none = { id: null, state: null, contractSha: null };
  const st = pack.facts.find((f) => f.name === 'playbook_state' && f.class === 'A' && f.status === 'OK');
  if (st) {
    const v = st.value;
    const active = actionsCfg ? (actionsCfg.playbooks[v.playbookId] || {}).activeStates : ['S1', 'S1_PAUSED', 'S2'];
    const transitionToday = v.transition !== null && v.sessionDate === pack.askedAt.slice(0, 10);
    if ((active || []).includes(v.state) || transitionToday) {
      return { level: 'A', reason: transitionToday && !(active || []).includes(v.state) ? 'STATE_TRANSITION_TODAY' : 'PLAYBOOK_NON_WATCH', playbook: { id: v.playbookId, state: v.state, contractSha: v.contractSha256 } };
    }
  }
  const usable = (c) => pack.facts.some((f) => f.class === c && f.status === 'OK');
  const anySystem = CLASSES.some(usable);
  if (BH.filter(usable).length >= 2) return { level: 'B', reason: 'TWO_OR_MORE_CLASSES', playbook: none };
  return { level: 'REFUSED', reason: anySystem ? 'INSUFFICIENT_INPUT' : 'NO_SYSTEM_INPUT', playbook: none };
}

module.exports = { determineLevel };
