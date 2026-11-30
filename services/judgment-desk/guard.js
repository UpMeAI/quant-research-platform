'use strict';
/**
 * Startup guard (spec section 7, layer 2). The desk process gets exactly four things from its environment: the read-only export dir, the read-only
 * playbook state dir, its own archive dir, and the model gateway socket. It refuses to start if the environment carries anything that could
 * write elsewhere or trade: a database account, an exchange key, a model key (the gateway holds the model key, never the desk), a token or a secret.
 * It also refuses to start if a directory that is meant to be read-only accepts a write.
 */
const fs = require('fs');
const path = require('path');
const { JudgmentDeskError, need, isText } = require('./common');

const FORBIDDEN_ENV = Object.freeze([
  /^PG/i, /^(DATABASE|DB)_/i, /POSTGRES/i, /MYSQL/i, /MONGO/i, /^REDIS/i, /SQLITE/i,
  /BINANCE|OKX|BYBIT|COINBASE|KRAKEN|HUOBI|BITGET|DERIBIT|EXCHANGE/i,
  /API_?KEY|API_?SECRET|SECRET|PASSWORD|PASSWD|(^|_)PWD$|(^|_)TOKEN$|CREDENTIAL|PRIVATE_?KEY/i,
  /^(DEEPSEEK|OPENAI|ANTHROPIC|TUSHARE)/i,
]);

/** Throws JD_FORBIDDEN_ENV naming every offending variable (names only: values are never read into a message). */
function checkEnv(env) {
  const names = Object.keys(env).filter((k) => FORBIDDEN_ENV.some((re) => re.test(k)));
  if (names.length) throw new JudgmentDeskError('JD_FORBIDDEN_ENV', names.join(','));
  return true;
}

function pathsFromEnv(env) {
  const p = { exportDir: env.JD_EXPORT_DIR, playbookStateDir: env.JD_PLAYBOOK_STATE_DIR, archiveDir: env.JD_ARCHIVE_DIR, gatewaySocket: env.JD_GATEWAY_SOCKET };
  need(Object.values(p).every((v) => isText(v) && path.isAbsolute(v)), 'JD_PATHS_MISSING', 'JD_EXPORT_DIR, JD_PLAYBOOK_STATE_DIR, JD_ARCHIVE_DIR, JD_GATEWAY_SOCKET (absolute paths)');
  return p;
}

const inside = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

/**
 * A read-only dir must refuse a write. The cheap test first: if access(W_OK) says it is writable we refuse WITHOUT creating anything.
 * Only when access says no do we attempt the write itself, to confirm the refusal (it must fail).
 */
function probeReadOnly(dir, name) {
  need(fs.existsSync(dir) && fs.statSync(dir).isDirectory(), 'JD_READONLY_DIR_MISSING', name);
  let writable = true;
  try { fs.accessSync(dir, fs.constants.W_OK); } catch { writable = false; }
  need(!writable, 'JD_READONLY_DIR_WRITABLE', name);
  const probe = path.join(dir, `.jd_probe_${process.pid}`);
  let fd = null;
  try { fd = fs.openSync(probe, 'wx'); } catch { return 'WRITE_REFUSED'; }
  fs.closeSync(fd);
  throw new JudgmentDeskError('JD_READONLY_DIR_WRITABLE', `${name} accepted a write (${path.basename(probe)} left in place)`);
}

/** @returns {{paths: object, probes: object}} */
function startupGuard({ env = process.env } = {}) {
  checkEnv(env);
  const paths = pathsFromEnv(env);
  const ro = { exportDir: path.resolve(paths.exportDir), playbookStateDir: path.resolve(paths.playbookStateDir) };
  const archive = path.resolve(paths.archiveDir);
  for (const [n, d] of Object.entries(ro)) need(!inside(archive, d) && !inside(d, archive), 'JD_ARCHIVE_IN_READONLY_ROOT', `${archive} vs ${n}`);
  const probes = {};
  for (const [n, d] of Object.entries(ro)) probes[n] = probeReadOnly(d, n);
  fs.mkdirSync(archive, { recursive: true });
  try { fs.accessSync(archive, fs.constants.W_OK); } catch { throw new JudgmentDeskError('JD_ARCHIVE_NOT_WRITABLE', archive); }
  return { paths, probes };
}

module.exports = { FORBIDDEN_ENV, checkEnv, pathsFromEnv, startupGuard };
