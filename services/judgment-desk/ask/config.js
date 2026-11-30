'use strict';
/** Ask-agent config (AGENT_SPEC FREEZE_1 sections 4 R8, 5, 7). Closed keys, every value required, no defaults in code. The shipped file is OFF. */
const fs = require('fs');
const path = require('path');
const { HEX64, need, isObj, isText } = require('../common');
const { askPromptSha256 } = require('./prompt');

const REPO = path.join(__dirname, '..', '..', '..');
const DEFAULT_FILE = path.join(REPO, 'config', 'ask_agent.v1.json');
const KEYS = ['_comment', 'schema', 'askEnabled', 'rateLimitPerHour', 'maxAgeDays', 'patternSessions', 'stateSessions', 'listMax', 'modelAttempts', 'sources', 'gateway'];
const bad = (detail) => need(false, 'ASK_CONFIG_INVALID', detail);
const relPath = (f) => isText(f) && !f.startsWith('/') && !f.split('/').includes('..');
const posInt = (v) => Number.isInteger(v) && v > 0;

function validateAskConfig(cfg) {
  if (!isObj(cfg)) bad('not an object');
  for (const k of Object.keys(cfg)) if (!KEYS.includes(k)) bad(`unknown key ${k}`);
  for (const k of KEYS.filter((x) => x !== '_comment')) if (!(k in cfg)) bad(`missing ${k}`);
  if (cfg.schema !== 'ASK_AGENT_CONFIG_V1') bad('schema');
  if (typeof cfg.askEnabled !== 'boolean') bad('askEnabled');
  if (!posInt(cfg.rateLimitPerHour)) bad('rateLimitPerHour');
  if (!isObj(cfg.maxAgeDays) || Object.keys(cfg.maxAgeDays).sort().join() !== 'B,T' || !Object.values(cfg.maxAgeDays).every((v) => Number.isInteger(v) && v >= 0)) bad('maxAgeDays');
  if (!posInt(cfg.patternSessions) || !posInt(cfg.stateSessions) || !posInt(cfg.listMax)) bad('patternSessions / stateSessions / listMax');
  const ma = cfg.modelAttempts;
  if (!isObj(ma) || !posInt(ma.flash) || ![0, 1].includes(ma.pro)) bad('modelAttempts');
  const s = cfg.sources;
  if (!isObj(s) || Object.keys(s).sort().join() !== 'B,D,N,RC,T') bad('sources keys');
  for (const c of ['B', 'D']) if (!Array.isArray(s[c]) || !s[c].every(relPath)) bad(`sources.${c}`);
  for (const c of ['T', 'N', 'RC']) if (!relPath(s[c])) bad(`sources.${c}`);
  if (!isObj(cfg.gateway) || Object.keys(cfg.gateway).sort().join() !== 'flash,pro') bad('gateway');
  for (const tier of ['flash', 'pro']) {
    const t = cfg.gateway[tier];
    if (!isObj(t) || Object.keys(t).sort().join() !== 'admission_sha256,max_tokens,model,purpose' || !isText(t.purpose) || !isText(t.model) || !posInt(t.max_tokens)) bad(`gateway.${tier}`);
    if (t.admission_sha256 !== null && !HEX64.test(t.admission_sha256 || '')) bad(`gateway.${tier}.admission_sha256`);
    // an admission must name THIS system prompt: a stale sha after a prompt edit is refused here, not at the gateway
    if (t.admission_sha256 !== null && t.admission_sha256 !== askPromptSha256()) bad(`gateway.${tier}.admission_sha256 is not the ask prompt sha`);
  }
  if (cfg.askEnabled && cfg.gateway.flash.admission_sha256 === null) bad('gateway.flash.admission_sha256 is required when askEnabled');
  return cfg;
}

function loadAskConfig(file = DEFAULT_FILE) { return validateAskConfig(JSON.parse(fs.readFileSync(file, 'utf8'))); }

module.exports = { DEFAULT_FILE, validateAskConfig, loadAskConfig };
