'use strict';
/**
 * The continuing check of spec section 7: each day, compare every ledger's input-source list with the judgment desk's archive directory.
 * If a ledger lists the archive (or anything inside it) as an input source, that is an alert: the desk's output must feed no ledger.
 * Pure: it is given the lists (produced by ops from each repo's input whitelist); it reads and writes nothing.
 */
const path = require('path');
const { need } = require('./common');

function checkLedgerSources({ sources, archiveDir }) {
  need(Array.isArray(sources) && sources.every((s) => typeof s === 'string'), 'JD_SOURCE_LIST_INVALID');
  need(typeof archiveDir === 'string' && path.isAbsolute(archiveDir), 'JD_SOURCE_LIST_INVALID', 'archiveDir');
  const root = path.resolve(archiveDir);
  const offenders = sources.filter((s) => { const r = path.relative(root, path.resolve(s)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); });
  return { ok: offenders.length === 0, offenders };
}

module.exports = { checkLedgerSources };
