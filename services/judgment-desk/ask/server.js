'use strict';
/**
 * Loopback entry, option (a) of AGENT_SPEC FREEZE_1 section 7: POST /ask {sessionId, question} -> the agent's JSON reply.
 * Binds 127.0.0.1 only and refuses a request from any other address. No other route, no static files, no auth surface beyond loopback.
 * askedAt is the server's clock at receipt (Asia/Shanghai, +08:00), the only clock read in the ask path.
 */
const http = require('http');

const BODY_MAX = 16 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const nowBeijing = () => `${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 19)}+08:00`;

function createAskServer({ agent, clock = nowBeijing }) {
  const send = (res, status, obj) => { const b = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
  const srv = http.createServer((req, res) => {
    if (!LOOPBACK.has(req.socket.remoteAddress)) return send(res, 403, { error: 'ASK_NOT_LOOPBACK' });
    if (req.url !== '/ask') return send(res, 404, { error: 'ASK_NOT_FOUND' });
    if (req.method !== 'POST') return send(res, 405, { error: 'ASK_METHOD' });
    const chunks = []; let size = 0; let dropped = false;
    req.on('data', (c) => { size += c.length; if (size > BODY_MAX) { dropped = true; req.destroy(); } else chunks.push(c); });
    req.on('end', async () => {
      if (dropped) return undefined;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'ASK_BODY_NOT_JSON' }); }
      if (!body || typeof body.sessionId !== 'string' || typeof body.question !== 'string') return send(res, 400, { error: 'ASK_BODY_INVALID' });
      try { return send(res, 200, await agent.ask({ sessionId: body.sessionId, question: body.question, askedAt: clock() })); } catch (e) { return send(res, 400, { error: e.code || 'ASK_ERROR' }); }
    });
    return undefined;
  });
  /** listen on a loopback host only */
  srv.listenLoopback = (port, host = '127.0.0.1', cb) => {
    if (!LOOPBACK.has(host)) { const e = new Error(`ASK_LISTEN_NOT_LOOPBACK: ${host}`); e.code = 'ASK_LISTEN_NOT_LOOPBACK'; throw e; }
    return srv.listen(port, host, cb);
  };
  return srv;
}

module.exports = { createAskServer, nowBeijing, LOOPBACK };
