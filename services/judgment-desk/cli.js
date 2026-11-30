#!/usr/bin/env node
'use strict';
/**
 * Judgment desk CLI. The only entry the systemd unit starts.
 *   node cli.js ask --market CN|US|CRYPTO --question TEXT [--config FILE] [--asked-at ISO+08:00]
 * The environment must carry exactly JD_EXPORT_DIR, JD_PLAYBOOK_STATE_DIR, JD_ARCHIVE_DIR, JD_GATEWAY_SOCKET (guard.js); the process refuses to start
 * with a database account, an exchange key or a model key in it. With the config switch OFF (the shipped default) it prints {"status":"OFF"} and does nothing.
 */
const { startupGuard, pathsFromEnv: pathsFromEnvCli } = require('./guard');
const { loadConfig } = require('./config');
const { createDesk } = require('./desk');
const { createGatewayAdapter } = require('./gateway-adapter');

function argsOf(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { a[argv[i].slice(2)] = argv[i + 1]; i++; }
  return a;
}
const nowBeijing = () => `${new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 19)}+08:00`;

async function main(argv, env) {
  const [cmd, ...rest] = argv;
  if (cmd === 'unknown-count') {
    const a = argsOf(rest); const { archiveDir } = pathsFromEnvCli(env);
    process.stdout.write(`${JSON.stringify(require('./mechanism-request').unknownCount({ archiveDir, week: a.week }))}\n`);
    return 0;
  }
  if (cmd !== 'ask') { process.stderr.write('usage: cli.js ask --market CN|US|CRYPTO --question TEXT [--config FILE] [--asked-at ISO] | unknown-count --week YYYY-Www\n'); return 2; }
  const a = argsOf(rest);
  const { paths } = startupGuard({ env });
  const config = loadConfig(a.config);
  const desk = createDesk({ config, paths, gateway: createGatewayAdapter({ socketPath: paths.gatewaySocket, config }), env });
  const r = await desk.ask({ question: a.question, market: a.market, askedAt: a['asked-at'] || nowBeijing() });
  process.stdout.write(`${JSON.stringify(r)}\n`);
  return r.status === 'ANSWERED' || r.status === 'REFUSED' || r.status === 'OFF' ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2), process.env).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.code || 'JD_ERROR'}: ${e.message}\n`); process.exitCode = 3; });

module.exports = { main };
