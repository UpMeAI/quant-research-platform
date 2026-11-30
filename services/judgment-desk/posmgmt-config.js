'use strict';
/** Config of the position-management readings (POSITION_MGMT_LAYER_V1 FREEZE_1 5beff2f4, P3). No defaults in code; the shipped file is OFF. */
const fs = require('fs');
const path = require('path');
const { need, isObj } = require('./common');

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'config', 'posmgmt_desk.v1.json');
const KEYS = ['schema', 'enabled', 'recheckThresholds', '_comment'];
const bad = (d) => need(false, 'JD_POSMGMT_CONFIG_INVALID', d);

function validatePosmgmtConfig(cfg) {
  if (!isObj(cfg)) bad('not an object');
  for (const k of Object.keys(cfg)) if (!KEYS.includes(k)) bad(`unknown key ${k}`);
  for (const k of KEYS.filter((x) => x !== '_comment')) if (!(k in cfg)) bad(`missing ${k}`);
  if (cfg.schema !== 'POSMGMT_DESK_CONFIG_V1') bad('schema');
  if (typeof cfg.enabled !== 'boolean') bad('enabled');
  const t = cfg.recheckThresholds;
  if (!isObj(t) || Object.keys(t).sort().join() !== 'ROLL,T' || !Number.isInteger(t.T) || t.T < 1 || !Number.isInteger(t.ROLL) || t.ROLL < 1) bad('recheckThresholds');
  return cfg;
}
const loadPosmgmtConfig = (file = DEFAULT_FILE) => validatePosmgmtConfig(JSON.parse(fs.readFileSync(file, 'utf8')));

module.exports = { DEFAULT_FILE, validatePosmgmtConfig, loadPosmgmtConfig };
