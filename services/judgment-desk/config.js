'use strict';
/** Judgment desk config. Every parameter is required config; the code holds no defaults. The shipped file is OFF. */
const fs = require('fs');
const path = require('path');
const { SCHEMAS, CLASSES, HEX64, need, isObj, isText } = require('./common');

const REPO = path.join(__dirname, '..', '..');
const DEFAULT_FILE = path.join(REPO, 'config', 'judgment_desk.v1.json');
const KEYS = ['schema', 'enabled', 'playbookId', 'playbookContractSha256', 'playbookStateMaxAgeDays', 'dedup', 'modelAttempts', 'sources', 'gateway', 'registerFile', 'actionsFile', '_comment'];

const bad = (detail) => need(false, 'JD_CONFIG_INVALID', detail);

function validateConfig(cfg) {
  if (!isObj(cfg)) bad('not an object');
  for (const k of Object.keys(cfg)) if (!KEYS.includes(k)) bad(`unknown key ${k}`);
  for (const k of KEYS.filter((x) => x !== '_comment')) if (!(k in cfg)) bad(`missing ${k}`);
  if (cfg.schema !== SCHEMAS.CONFIG) bad('schema');
  if (typeof cfg.enabled !== 'boolean') bad('enabled');
  if (!isText(cfg.playbookId)) bad('playbookId');
  if (!HEX64.test(cfg.playbookContractSha256 || '')) bad('playbookContractSha256');
  if (!Number.isInteger(cfg.playbookStateMaxAgeDays) || cfg.playbookStateMaxAgeDays < 0) bad('playbookStateMaxAgeDays');
  if (!isObj(cfg.dedup) || !Number.isInteger(cfg.dedup.windowDays) || cfg.dedup.windowDays < 1 || !isText(cfg.dedup.basis)) bad('dedup');
  if (!isObj(cfg.modelAttempts) || !Number.isInteger(cfg.modelAttempts.flash) || cfg.modelAttempts.flash < 1 || ![0, 1].includes(cfg.modelAttempts.pro)) bad('modelAttempts');
  if (!isObj(cfg.sources)) bad('sources');
  for (const c of CLASSES) {
    if (c === 'A') continue;
    if (!Array.isArray(cfg.sources[c]) || !cfg.sources[c].every((f) => isText(f) && !f.startsWith('/') && !f.split('/').includes('..'))) bad(`sources.${c}`);
  }
  if (!isObj(cfg.gateway)) bad('gateway');
  for (const tier of ['flash', 'pro']) {
    const t = cfg.gateway[tier];
    if (!isObj(t) || !isText(t.purpose) || !isText(t.model) || !Number.isInteger(t.max_tokens) || t.max_tokens < 1) bad(`gateway.${tier}`);
    if (t.admission_sha256 !== null && !HEX64.test(t.admission_sha256 || '')) bad(`gateway.${tier}.admission_sha256`);
  }
  // an enabled desk must be able to call the flash tier: its system prompt has to be admitted by the gateway
  if (cfg.enabled && cfg.gateway.flash.admission_sha256 === null) bad('gateway.flash.admission_sha256 is required when enabled');
  if (!isText(cfg.registerFile) || !isText(cfg.actionsFile)) bad('registerFile / actionsFile');
  return cfg;
}

function loadConfig(file = DEFAULT_FILE) { return validateConfig(JSON.parse(fs.readFileSync(file, 'utf8'))); }
const repoPath = (rel) => path.join(REPO, rel);

module.exports = { DEFAULT_FILE, REPO, validateConfig, loadConfig, repoPath };
