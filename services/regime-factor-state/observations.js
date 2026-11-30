'use strict';

/**
 * Stage A: one session's breadth and correlation readings from that session's stock rows (and nothing else).
 *
 * The functions are V6's own (market-observation.js breadthObservation / correlationObservation, era-eligibility.js
 * admitCrossSection), required from the pinned stage. Two readings per session:
 *   signed  the deployed floor: minimumUniverse 4000 (breadth) and the correlation record's own minimum;
 *   era     MARKET_ELIGIBILITY_ERA_AWARE_V1 as C1 Amendment 1 uses it: a session admitted through ERA_RATIO is read at the
 *           era minimum (500) for breadth and for an in-memory copy of the correlation record; a session admitted through
 *           the deployed floor, or not admitted, is read exactly as `signed`.
 * A session's summary depends on that session's rows and the listing master only, so appending later sessions cannot
 * change it (the PIT property, pinned by a test). Everything is normalised through JSON so a resumed run (summaries read
 * back from disk) and an uninterrupted one are the same bytes.
 */
const norm = (value) => JSON.parse(JSON.stringify(value));

const pickBreadth = (o) => ({ valueState: o.valueState, breadth: o.breadth, universeCount: o.universeCount,
  advanceCount: o.advanceCount, declineCount: o.declineCount, unchangedCount: o.unchangedCount });
const pickCorrelation = (o) => ({ valueState: o.valueState, universeCount: o.universeCount, coMovementRatio: o.coMovementRatio,
  meanReturn: o.meanReturn, dispersion: o.dispersion, limitClippedShare: o.limitClippedShare });

/** Listed names on `date`: listing_date <= date and delisting_date absent or after it (latest master snapshot). */
function listedUniverse(master, date) {
  let n = 0;
  for (const row of master) {
    if (!row.listing_date || row.listing_date > date) continue;
    if (row.delisting_date && row.delisting_date <= date) continue;
    n += 1;
  }
  return n;
}

function summarizeSession(v6, { tradeDate, rows, listed }) {
  const decisionCutoff = `${tradeDate}T10:30:00.000Z`;
  const seen = new Set();
  const unique = [];
  let duplicates = 0;
  for (const row of rows) {
    if (seen.has(row.security_id)) { duplicates += 1; continue; }
    seen.add(row.security_id);
    unique.push(row);
  }
  const admit = v6.admitCrossSection(unique, { listedUniverse: listed > 0 ? listed : undefined });
  const eraFloor = v6.eraDefaults.minAbsolute;
  const patched = (record, minimumUniverse) => ({ ...record, payload: { ...record.payload,
    eligibility: { ...record.payload.eligibility, minimumUniverse } } });
  const signedBreadth = v6.breadthObservation({ businessDate: tradeDate, decisionCutoff, rows: unique });
  const signedCorrelation = v6.correlationObservation({ businessDate: tradeDate, decisionCutoff, rows: unique, record: v6.correlationRecord });
  const viaEra = admit.via === 'ERA_RATIO';
  const eraBreadth = viaEra ? v6.breadthObservation({ businessDate: tradeDate, decisionCutoff, rows: unique, minimumUniverse: eraFloor }) : signedBreadth;
  const eraCorrelation = viaEra
    ? v6.correlationObservation({ businessDate: tradeDate, decisionCutoff, rows: unique, record: patched(v6.correlationRecord, eraFloor) })
    : signedCorrelation;
  return norm({
    tradeDate, rowCount: rows.length, duplicates, eligible: admit.eligible, listedUniverse: admit.listedUniverse,
    admit: { admitted: admit.admitted, via: admit.via, eligibleRatio: admit.eligibleRatio },
    signed: { breadth: pickBreadth(signedBreadth), correlation: pickCorrelation(signedCorrelation) },
    era: { breadth: pickBreadth(eraBreadth), correlation: pickCorrelation(eraCorrelation) },
  });
}

/** Group a chunk's rows by trade date (ascending) and summarise each date. */
function summarizeChunk(v6, { rows, master }) {
  const byDate = new Map();
  for (const row of rows) {
    if (!byDate.has(row.trade_date)) byDate.set(row.trade_date, []);
    byDate.get(row.trade_date).push(row);
  }
  return [...byDate.keys()].toSorted().map((tradeDate) =>
    summarizeSession(v6, { tradeDate, rows: byDate.get(tradeDate), listed: listedUniverse(master, tradeDate) }));
}

/** The observation V6's stress predicate reads, assembled from stored summaries (shape of buildMarketObservation). */
function observationFor({ summaries, dates, index, chain }) {
  const today = summaries.get(dates[index]);
  if (!today) return null;
  const view = today[chain];
  const priorSessions = [1, 2].map((k) => dates[index - k]).filter(Boolean).map((tradeDate) => {
    const v = (summaries.get(tradeDate) || {})[chain];
    return { tradeDate, breadth: v ? v.breadth.breadth : null, breadthState: v ? v.breadth.valueState : 'MISSING',
      coMovementRatio: v ? v.correlation.coMovementRatio : null, correlationState: v ? v.correlation.valueState : 'MISSING' };
  });
  return { businessDate: dates[index], valueState: view.breadth.valueState, breadth: view.breadth.breadth,
    universeCount: view.breadth.universeCount, correlation: { component: 'correlation', ...view.correlation },
    liquidity: null, priorSessions, sourceRecordIds: [] };
}

module.exports = { listedUniverse, norm, observationFor, summarizeChunk, summarizeSession };
