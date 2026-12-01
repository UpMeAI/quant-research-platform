'use strict';
/**
 * Model wrapper (AGENT_SPEC FREEZE_1 section 7, ruling Q1; V5_REUSE_MAP FREEZE_1 section 3): the V6 model-client semantics
 * (Ashare-V6 src/official-reader/model-client.js complete / usageOf / ModelCallFailed) over the QRP research-queue gateway socket.
 *   - no fallback model inside the client: the agent decides the tier order (flash x N, then pro x M);
 *   - finish_reason "length" is TRUNCATED and the call fails;
 *   - token use is read from the response's usage, null when absent, never 0;
 *   - thinking off: deepseek-flash is the non-thinking model and the gateway's closed request shape has no thinking field to send;
 *   - no key: the gateway holds the model key; this process speaks only to a local unix socket (no host, no URL, no Authorization header).
 * The purpose, model and admission sha256 per tier come from the config; the gateway enforces its own purpose, model and prompt admission.
 */
const { createGatewayClient } = require('../../research-queue-agent/gateway-client');

function usageOf(data) {
  const u = data && data.usage;
  if (!u || typeof u !== 'object') return null;
  const n = (v) => (Number.isInteger(v) ? v : null);
  return { prompt_tokens: n(u.prompt_tokens), completion_tokens: n(u.completion_tokens), total_tokens: n(u.total_tokens) };
}

function createAskModel({ config, socketPath = null, client = null }) {
  const c = client || createGatewayClient({ socketPath });
  return {
    async complete({ tier, system, user, taskId }) {
      const t = config.gateway[tier];
      if (!t || (tier === 'pro' && config.modelAttempts.pro === 0)) return { ok: false, error: { rq_code: 'JD_TIER_UNAVAILABLE' }, usage: null };
      if (t.admission_sha256 === null) return { ok: false, error: { rq_code: 'JD_TIER_NOT_ADMITTED' }, usage: null };
      const res = await c.chat({
        purpose: t.purpose, task_id: taskId, admission_sha256: t.admission_sha256,
        body: { model: t.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: t.max_tokens, temperature: 0 },
      });
      if (!res || !res.ok) return { ok: false, error: (res && res.error) || { rq_code: 'RQ_GATEWAY_FAILED' }, usage: null };
      const usage = usageOf(res.data);
      const choice = res.data && Array.isArray(res.data.choices) ? res.data.choices[0] : null;
      const finishReason = choice && typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
      if (finishReason === 'length') return { ok: false, error: { rq_code: 'TRUNCATED' }, usage };
      const content = choice && choice.message && choice.message.content;
      if (typeof content !== 'string') return { ok: false, error: { rq_code: 'RQ_GATEWAY_BAD_REPLY' }, usage };
      return { ok: true, text: content, usage, finishReason };
    },
  };
}

module.exports = { createAskModel, usageOf };
