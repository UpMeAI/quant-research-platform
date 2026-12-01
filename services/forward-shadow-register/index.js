'use strict';

/**
 * 前向影子登记表的只读摘要（l-f2-qrp-authorities D#6；plan-coord 12-01 23:5x：现在用 v5 登记表并标明来源与截至日，
 * m9-159-install 12-02 20:00 之后改读总表输出）。
 *
 * 来源：config/master-table/FORWARD_SHADOW_TSTART_REGISTRY_20261114.json（FORWARD_SHADOW_TSTART_REGISTRY_V1）。
 * 计数从 rows[].status 现数，并与文件自带的 counts 核对，不符即抛错（不信手写的数）；otherLiveShadowsOnHk 单列。
 * 截至日 = generatedAt 的日期；距今天（Asia/Shanghai）超过 7 天标「已过期」。不读 HK、不补数。
 */
const fs = require('fs');
const path = require('path');

const REL = 'config/master-table/FORWARD_SHADOW_TSTART_REGISTRY_20261114.json';
const FILE = path.join(__dirname, '..', '..', REL);
const SCHEMA = 'FORWARD_SHADOW_TSTART_REGISTRY_V1';
const STALE_DAYS = 7;
const DAY_MS = 86400e3;

const todayCst = (nowMs = Date.now()) => new Date(nowMs + 8 * 3600e3).toISOString().slice(0, 10);

function load(file = FILE) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!doc || doc.schema !== SCHEMA || !Array.isArray(doc.rows) || !Array.isArray(doc.otherLiveShadowsOnHk)) throw new Error('FORWARD_SHADOW_REGISTER_SCHEMA');
  const tally = { STARTED: 0, NOT_STARTED: 0, RESERVED: 0 };
  for (const row of doc.rows) {
    if (!(row.status in tally)) throw new Error(`FORWARD_SHADOW_REGISTER_STATUS:${row.status}`);
    tally[row.status] += 1;
  }
  const c = doc.counts || {};
  if (c.rows !== doc.rows.length || c.STARTED !== tally.STARTED || c.NOT_STARTED !== tally.NOT_STARTED || c.RESERVED !== tally.RESERVED
    || c.otherLiveShadowsOnHk !== doc.otherLiveShadowsOnHk.length) throw new Error('FORWARD_SHADOW_REGISTER_COUNTS_MISMATCH');
  const asOf = String(doc.generatedAt || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error('FORWARD_SHADOW_REGISTER_AS_OF');
  return { doc, tally, asOf };
}

/** @param {{today?: string, file?: string}} [o] */
function summary({ today = todayCst(), file = FILE } = {}) {
  const { doc, tally, asOf } = load(file);
  const ageDays = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / DAY_MS);
  const stale = ageDays > STALE_DAYS;
  const counts = { ...tally, other_live_on_hk: doc.otherLiveShadowsOnHk.length };
  const base = `前向影子登记表（v${doc.version}，截至 ${asOf}）：已开始 ${counts.STARTED} 条，未开始 ${counts.NOT_STARTED} 条，预留 ${counts.RESERVED} 条；另有 HK 上其他在跑影子 ${counts.other_live_on_hk} 条`;
  return {
    source: REL, schema: SCHEMA, version: doc.version, as_of: asOf, age_days: ageDays, stale, stale_after_days: STALE_DAYS, counts,
    next_source_zh: 'm9-159-install（12-02 20:00）之后改读研究总表输出',
    sentence_zh: stale ? `${base}；登记表 ${ageDays} 天未更新（超过 ${STALE_DAYS} 天，已过期）` : base,
  };
}

module.exports = { FILE, REL, SCHEMA, STALE_DAYS, todayCst, load, summary };
