#!/usr/bin/env node
'use strict';
/**
 * Ask-agent CLI (AGENT_SPEC FREEZE_1 section 7, entry option (a)). The systemd unit starts `serve`; ops and tests use `ask`.
 *   node cli.js serve [--port N] [--config FILE]                      loopback POST /ask (127.0.0.1 only)
 *   node cli.js ask --question TEXT [--session ID] [--asked-at ISO+08:00] [--config FILE]
 *   node cli.js retry-stats                                            AG-21 rerun over the ask archive (read-only)
 * The environment must carry exactly the four JD_* paths (../guard.js); the process refuses to start with a database account, an exchange key
 * or a model key in it, or when the export or playbook dir accepts a write. With askEnabled false (the shipped config) every ask returns OFF.
 * PLAYBOOK questions go to the existing desk, built from its own shipped config (which is OFF unless ops switches it).
 */
const { startupGuard, pathsFromEnv } = require('../guard');
const { loadConfig } = require('../config');
const { createDesk } = require('../desk');
const { createGatewayAdapter } = require('../gateway-adapter');
const { loadAskConfig } = require('./config');
const { createAgent } = require('./agent');
const { createAskModel } = require('./model');
const { createAskServer, nowBeijing } = require('./server');
const { retryStats, readAskArchive } = require('./retry-stats');

function argsOf(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { a[argv[i].slice(2)] = argv[i + 1]; i++; }
  return a;
}

function build(a, env) {
  const { paths } = startupGuard({ env });
  const config = loadAskConfig(a.config);
  const deskConfig = loadConfig();
  const desk = createDesk({ config: deskConfig, paths, gateway: createGatewayAdapter({ socketPath: paths.gatewaySocket, config: deskConfig }), env });
  return createAgent({ config, paths, model: createAskModel({ config, socketPath: paths.gatewaySocket }), env, desk });
}

async function main(argv, env) {
  const [cmd, ...rest] = argv;
  const a = argsOf(rest);
  if (cmd === 'retry-stats') { process.stdout.write(`${JSON.stringify(retryStats(readAskArchive(pathsFromEnv(env).archiveDir)))}\n`); return 0; }
  if (cmd === 'ask') {
    const r = await build(a, env).ask({ sessionId: a.session || 'cli', question: a.question, askedAt: a['asked-at'] || nowBeijing() });
    process.stdout.write(`${JSON.stringify(r)}\n`);
    return 0;
  }
  if (cmd === 'serve') {
    const port = Number(a.port || env.ASK_PORT);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) { process.stderr.write('serve needs --port or ASK_PORT (1024..65535)\n'); return 2; }
    const srv = createAskServer({ agent: build(a, env) });
    srv.listenLoopback(port, '127.0.0.1', () => process.stdout.write(`${JSON.stringify({ listening: `127.0.0.1:${port}` })}\n`));
    return null;
  }
  process.stderr.write('usage: cli.js serve --port N | ask --question TEXT [--session ID] [--asked-at ISO] | retry-stats\n');
  return 2;
}

if (require.main === module) main(process.argv.slice(2), process.env).then((c) => { if (c !== null) process.exitCode = c; }, (e) => { process.stderr.write(`${e.code || 'ASK_ERROR'}: ${e.message}\n`); process.exitCode = 3; });

module.exports = { main };
