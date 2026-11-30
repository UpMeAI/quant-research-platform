'use strict';
/**
 * The per-ask archive (spec section 5, JD-9): question, fact pack, every raw model output with its validation result, the final answer.
 * One file per ask under <archiveDir>/<factPackSha>/, written 0444 through a temp name and a rename, never overwritten (a second ask at the same
 * instant takes the next sequence number). The weekly review reads by factPackSha with readArchive. This directory lives in the QRP var on the
 * desk host, never in a repository. It is the ONLY place this package writes besides mechanism_requests.jsonl, which sits in the same directory.
 */
const fs = require('fs');
const path = require('path');
const { SCHEMAS, HEX64, ISO8, need } = require('./common');

const insideOrEqual = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const stampOf = (askedAt) => askedAt.replace(/:/g, '').replace('+', 'p');

function writeArchive({ archiveDir, record }, { forbiddenRoots = [] } = {}) {
  need(HEX64.test(record.factPackSha || ''), 'JD_ARCHIVE_BAD_SHA', String(record.factPackSha));
  need(ISO8.test(record.askedAt || ''), 'JD_ARCHIVE_BAD_ASKED_AT', String(record.askedAt));
  const root = path.resolve(archiveDir);
  for (const f of forbiddenRoots) need(!insideOrEqual(root, path.resolve(f)), 'JD_ARCHIVE_IN_READONLY_ROOT', root);
  const dir = path.join(root, record.factPackSha);
  need(path.dirname(dir) === root, 'JD_ARCHIVE_BAD_SHA', 'escape');
  fs.mkdirSync(dir, { recursive: true });
  let n = 1; let final;
  do { final = path.join(dir, `${stampOf(record.askedAt)}.${n}.json`); n += 1; } while (fs.existsSync(final));
  const temp = path.join(dir, `.${path.basename(final)}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify({ schema: SCHEMAS.ARCHIVE, ...record }, null, 2)}\n`, { mode: 0o444, flag: 'wx' });
  fs.renameSync(temp, final);
  return final;
}

/** All archive records of one fact pack, oldest file name first. Read-only. */
function readArchive({ archiveDir, factPackSha }) {
  need(HEX64.test(factPackSha || ''), 'JD_ARCHIVE_BAD_SHA', String(factPackSha));
  const dir = path.join(archiveDir, factPackSha);
  let names; try { names = fs.readdirSync(dir).filter((x) => x.endsWith('.json') && !x.startsWith('.')).sort(); } catch { return []; }
  return names.map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
}

module.exports = { writeArchive, readArchive };
