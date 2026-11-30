'use strict';

/**
 * Read-only readers of the replay DB copy for the state replay. Plain SELECTs only, in a connection opened with
 * default_transaction_read_only=on; the first thing checked is that the session really is read-only. The connection
 * string comes from an environment variable and is never printed or recorded.
 *
 * The heavy reads (stock bars) are per calendar month; the V5 inputs (index bars, SW industry bars, FX, cross-section)
 * are V6's own loader (`loadV5Inputs`, WORLD_KNEW), the same one the V6 replay script uses.
 */
const REQUIRED_PRICE_COLUMNS = Object.freeze(['security_id', 'trade_date', 'close', 'previous_close', 'quality_state']);

const STOCKS = `SELECT security_id FROM canonical_security_observation WHERE asset_class = 'STOCK' AND security_id IS NOT NULL`;

function makePool({ pgModule, urlEnv }) {
  const { Pool } = require(pgModule);
  const connectionString = process.env[urlEnv];
  if (!connectionString) throw new Error(`DATABASE_URL_ENV_NOT_SET:${urlEnv}`);
  return new Pool({ connectionString, max: 2, statement_timeout: 900000, options: '-c default_transaction_read_only=on' });
}

async function assertReadOnly(pool) {
  const r = await pool.query('SHOW transaction_read_only');
  if (!r.rows.length || r.rows[0].transaction_read_only !== 'on') throw new Error('DB_NOT_READ_ONLY');
}

async function assertColumns(pool) {
  const r = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'prices_daily'`);
  const have = new Set(r.rows.map((row) => row.column_name));
  const missing = REQUIRED_PRICE_COLUMNS.filter((c) => !have.has(c));
  if (missing.length) throw new Error(`PRICES_DAILY_COLUMNS_MISSING:${missing.join(',')}`);
}

async function openDbSource({ pool, v6, to = null, dbLabel }) {
  await assertReadOnly(pool);
  await assertColumns(pool);
  const range = await pool.query(`SELECT to_char(min(trade_date),'YYYY-MM-DD') AS first, to_char(max(trade_date),'YYYY-MM-DD') AS last FROM prices_daily`);
  const first = range.rows[0].first;
  const last = to && to < range.rows[0].last ? to : range.rows[0].last;
  const loaded = await v6.v5Inputs.loadV5Inputs({ pool, businessDate: last, decisionCutoff: new Date().toISOString(), pit: 'WORLD_KNEW',
    fromDate: first, ruleDate: v6.floorRecord.effectiveFrom });
  if (!loaded.series) throw new Error(`PIVOT_RULE_NOT_READY:${loaded.pivotResolution && loaded.pivotResolution.reasonCode}`);
  const masterRows = (await pool.query(`SELECT to_char(listing_date,'YYYY-MM-DD') AS listing_date, to_char(delisting_date,'YYYY-MM-DD') AS delisting_date
      FROM (SELECT DISTINCT ON (security_id) security_id, listing_date, delisting_date FROM canonical_security_observation
             WHERE asset_class = 'STOCK' AND security_id IS NOT NULL
             ORDER BY security_id, business_date DESC, revision DESC, first_available_at DESC) t`)).rows;
  const barRows = (await pool.query(`SELECT DISTINCT ON (trade_date) to_char(trade_date,'YYYY-MM-DD') AS trade_date, values
      FROM market_index_daily_observation WHERE index_code = '000985.CSI' AND trade_date <= $1::date
      ORDER BY trade_date, revision DESC, first_available_at DESC, record_id DESC`, [last])).rows;
  const cell = (c) => (c && ['PRESENT', 'READY', 'DEGRADED'].includes(String(c.state).toUpperCase()) && Number.isFinite(Number(c.value)) ? Number(c.value) : null);
  const bars = barRows.map((r) => ({ date: r.trade_date, close: cell(r.values.close), amount: cell(r.values.amount) }));
  const sessions = loaded.openSessions.filter((d) => d <= last);
  return {
    dbLabel, firstPriceDate: first, lastPriceDate: last, loaded,
    sessions: () => sessions,
    master: () => masterRows,
    indexBars: () => bars,
    blockFor: require('./chain').v6BlockFor(v6, loaded),
    inputFirstDates() {
      const industryDates = new Map();
      for (const rows of loaded.series.industries.values()) for (const r of rows) industryDates.set(r.date, (industryDates.get(r.date) || 0) + 1);
      const fxDates = [...new Set(loaded.series.fx.map((r) => r.date))].toSorted();
      return {
        crossSection: (loaded.series.crossSections[0] || {}).date, csi300: (loaded.csi300Ohlc[0] || {}).date, csiAll: (loaded.csiAll[0] || {}).date,
        fx30thSession: fxDates[29], industryBreadth25: [...industryDates].filter(([, n]) => n >= v6.minL1Industries).map(([d]) => d).toSorted()[0],
        controlIndexBars: (bars.find((b) => b.close && b.amount) || {}).date,
      };
    },
    async readRows(from, toExclusive, lastDate) {
      const r = await pool.query(`SELECT p.security_id, to_char(p.trade_date,'YYYY-MM-DD') AS trade_date, p.close, p.previous_close, p.quality_state
          FROM prices_daily p
         WHERE p.trade_date >= $1::date AND p.trade_date < $2::date AND p.trade_date <= $3::date AND p.security_id IN (${STOCKS})
         ORDER BY p.trade_date, p.security_id`, [from, toExclusive, lastDate]);
      return r.rows;
    },
  };
}

module.exports = { REQUIRED_PRICE_COLUMNS, assertColumns, assertReadOnly, makePool, openDbSource };
