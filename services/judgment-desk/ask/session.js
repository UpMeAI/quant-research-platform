'use strict';
/**
 * Session memory (AGENT_SPEC FREEZE_1 section 6; V5_REUSE_MAP FREEZE_1 section 1, port of Ashare-V5 services/ai_assistant/session_memory.js).
 * In process only: 30 min TTL, 5 turns, 1,000 sessions, keyed by session id. Stores {q <= 200 chars, class, entity}; V5's ansSummary is dropped,
 * so no model text is ever fed back. It carries only the entity: the fact pack is rebuilt on every turn. Never written to disk.
 * Time is the ask's own askedAt (an input), so the same inputs behave the same way.
 */
const TTL_MS = 30 * 60 * 1000;
const MAX_TURNS = 5;
const MAX_SESSIONS = 1000;

function createSessionStore({ ttlMs = TTL_MS, maxTurns = MAX_TURNS, maxSessions = MAX_SESSIONS } = {}) {
  const map = new Map(); // sessionId -> {lastMs, turns: [{q, cls, entity}]}
  const live = (s, nowMs) => s && nowMs - s.lastMs <= ttlMs;

  /** The entity of the latest turn that had one, if the session is still live. */
  function entityOf(sessionId, nowMs) {
    const s = map.get(sessionId);
    if (!live(s, nowMs)) { map.delete(sessionId); return null; }
    for (let i = s.turns.length - 1; i >= 0; i--) if (s.turns[i].entity) return s.turns[i].entity;
    return null;
  }

  function remember(sessionId, { q, cls, entity }, nowMs) {
    let s = map.get(sessionId);
    if (!live(s, nowMs)) s = { lastMs: nowMs, turns: [] };
    s.turns.push({ q: String(q).slice(0, 200), cls, entity: entity ? { tsCode: entity.tsCode, name: entity.name } : null });
    if (s.turns.length > maxTurns) s.turns = s.turns.slice(-maxTurns);
    s.lastMs = nowMs;
    map.delete(sessionId); map.set(sessionId, s); // newest last
    while (map.size > maxSessions) map.delete(map.keys().next().value);
  }

  return { entityOf, remember, size: () => map.size };
}

module.exports = { createSessionStore, TTL_MS, MAX_TURNS, MAX_SESSIONS };
