'use strict';
/**
 * Adapter from the desk's model interface ({tier, system, user, taskId} -> {ok, text} | {ok:false, error}) to the research-queue gateway client.
 * The client speaks only to a local unix socket: no host name, no URL, no Authorization header. The model key lives in the gateway, never here.
 * The purpose, model and admission sha256 per tier come from the desk config; the gateway enforces its own purpose and model whitelist.
 */
const { createGatewayClient } = require('../research-queue-agent/gateway-client');

function createGatewayAdapter({ socketPath, config, client = createGatewayClient({ socketPath }) }) {
  return {
    async complete({ tier, system, user, taskId }) {
      const t = config.gateway[tier];
      if (!t || (tier === 'pro' && config.modelAttempts.pro === 0)) return { ok: false, error: { rq_code: 'JD_TIER_UNAVAILABLE' } };
      if (t.admission_sha256 === null) return { ok: false, error: { rq_code: 'JD_TIER_NOT_ADMITTED' } };
      const res = await client.chat({
        purpose: t.purpose, task_id: taskId, admission_sha256: t.admission_sha256,
        body: { model: t.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: t.max_tokens },
      });
      if (!res.ok) return { ok: false, error: res.error };
      const content = res.data && res.data.choices && res.data.choices[0] && res.data.choices[0].message && res.data.choices[0].message.content;
      return typeof content === 'string' ? { ok: true, text: content } : { ok: false, error: { rq_code: 'RQ_GATEWAY_BAD_REPLY' } };
    },
  };
}

module.exports = { createGatewayAdapter };
