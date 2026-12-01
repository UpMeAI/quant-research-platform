'use strict';

/**
 * Alert check code → Chinese page title (al-alert-titles-zh; plan-coord 2026-12-01 17:04:23; REQUIREMENT_ALERTS_ON_PAGES_V1 35c108d6).
 *
 * ONE source: config/alert-titles/ALERT_TITLES_ZH_V1.json, bytes pinned by its .sha256 sidecar (a mismatch throws at require).
 * QRP pages read it through GET /api/alert-titles; the desk vendors the same file by this sha (follow-up row), never a hand copy.
 * Display only: the alert records, their states and the producer's English title are unchanged (AL1); English goes to 技术详情.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '..', 'config', 'alert-titles', 'ALERT_TITLES_ZH_V1.json');
const SCHEMA = 'ALERT_TITLES_ZH_V1';
const SOURCE = 'UpMeAI/quant-research-platform:config/alert-titles/ALERT_TITLES_ZH_V1.json';
const CHECK_RE = /^[a-z0-9][a-z0-9_.:-]{0,127}$/; // same as services/alert-ledger
const CJK = /[一-鿿]/;

function load(file = FILE) {
  const bytes = fs.readFileSync(file);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const pinned = fs.readFileSync(`${file}.sha256`, 'utf8').trim().split(/\s+/)[0];
  if (pinned !== sha256) throw new Error(`ALERT_TITLES_SHA256_MISMATCH:${sha256}`);
  const doc = JSON.parse(bytes);
  if (!doc || doc.schema !== SCHEMA || !doc.titles || typeof doc.titles !== 'object') throw new Error('ALERT_TITLES_SCHEMA');
  for (const [code, title] of Object.entries(doc.titles)) {
    if (!CHECK_RE.test(code)) throw new Error(`ALERT_TITLES_CODE:${code}`);
    if (typeof title !== 'string' || !CJK.test(title) || title.length > 40 || /[`<>]/.test(title)) throw new Error(`ALERT_TITLES_TITLE:${code}`);
  }
  return Object.freeze({ schema: SCHEMA, version: doc.version, sha256, source: SOURCE, titles: Object.freeze({ ...doc.titles }) });
}

const TABLE = load();

/** Chinese title for a check code, or null when the code is not registered. */
const titleOf = (check) => (Object.prototype.hasOwnProperty.call(TABLE.titles, check) ? TABLE.titles[check] : null);
/** The view served at /api/alert-titles. */
const view = () => ({ schema: TABLE.schema, version: TABLE.version, sha256: TABLE.sha256, source: TABLE.source, titles: { ...TABLE.titles } });

module.exports = { FILE, SCHEMA, SOURCE, SHA256: TABLE.sha256, load, titleOf, view };
