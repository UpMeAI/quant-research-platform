'use strict';

/**
 * R-REGIME-FACTOR-1 P1 slice 1 runner: the two daily state series and their manifest.
 *
 * Resumable and idempotent. Stage A (the only heavy part: it reads the stock bars) writes one file per calendar month,
 * each written to a temp name and renamed, so a stop at any moment leaves only whole files. A rerun skips months whose
 * file carries the same fingerprint. Stage B (pure, fast) rebuilds both series from the summaries and publishes them by
 * rename. A finished run with the same fingerprint is a no-op. Nothing is ever deleted: an outdated output is renamed
 * aside. The runner stops between months on SIGTERM/SIGINT or at `deadline` and reports STOPPED (resume later).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { controlStateSeries, DEFINITION: CONTROL_DEFINITION, DEFINITION_SHA256: CONTROL_SHA, INDEX_CODE_MAPPING } = require('./control-state');
const { summarizeChunk, norm } = require('./observations');
const { FLOOR_MODE, compareWithQ0, deriveDates, foldBlocks, replayChain, spliceStressFloor } = require('./chain');

const OUTPUT_ROOT = '/srv/research-lane2/research/regime-factor-1/state';
const LANE2_MOUNT = '/srv/research-lane2';
const LANE2_FLOOR_BYTES = 40e9;
const OUTPUT_CAP_BYTES = 5e9;
const CODE_VERSION = 'RF1_P1S1_STATE_V1';
const DEPLOYED_FLOOR = 4000;

const RULINGS = Object.freeze([
  'R1 era-aware gate before the signed floor (research definition); from the signed floor the replayed state is the signed stress_floor; spans reported from the full start and from the signed start',
  'R2 FX arm correlation-only: the arm cannot be recomputed on history, disclosed; live and replay differ on this arm',
  'R3 research PIT cross-section (all listed stocks with a usable return), distinct from the live shortlist universe',
  'R4 missing structure components stay UNKNOWN before the signed start; the zero-fill in V6 src/market-pivot/inputs.js lines 154-157 is a finding for V6, not changed here',
  'N6 mainline has no history (V6 scores it 0, EXCLUDED_AI): recorded gap',
  'CENSUS_RULINGS_PC_20261130 sha 62d34cf1 incl. Addendum 1: no hard-coded dates, byte-identity only over the overlap where both series are READY',
]);

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function writeAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

/** Bytes free on the filesystem holding `dir` (nearest existing parent). Fails closed when it cannot be read. */
function freeBytes(dir) {
  let d = dir;
  while (!fs.existsSync(d)) d = path.dirname(d);
  const s = fs.statfsSync(d);
  return Number(s.bavail) * Number(s.bsize);
}

function monthChunks(first, last) {
  const out = [];
  let [y, m] = first.split('-').slice(0, 2).map(Number);
  const [ly, lm] = last.split('-').slice(0, 2).map(Number);
  while (y < ly || (y === ly && m <= lm)) {
    const next = m === 12 ? [y + 1, 1] : [y, m + 1];
    const pad = (n) => String(n).padStart(2, '0');
    out.push({ key: `${y}-${pad(m)}`, from: `${y}-${pad(m)}-01`, to: `${next[0]}-${pad(next[1])}-01` });
    [y, m] = next;
  }
  return out;
}

const ndjson = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');

/**
 * @param {object} p
 * @param {object} p.v6        loadV6() result (or an equivalent for tests)
 * @param {object} p.v6Info    { sha, treeShas, filesRead } for the manifest
 * @param {object} p.source    { firstPriceDate, lastPriceDate, sessions(), readRows(from,to), master(), indexBars(), blockFor(), inputFirstDates(), dbLabel }
 * @param {string} p.outDir    output directory (the CLI always passes OUTPUT_ROOT)
 * @param {number} [p.floorBytes]  lane2 free-space floor (default 40e9)
 * @param {Function} [p.shouldStop]
 */
async function runState({ v6, v6Info, source, outDir, floorBytes = LANE2_FLOOR_BYTES, shouldStop = () => false, q0Facts = null, q0FactsSha256 = null, codeSha = null, now = () => new Date() }) {
  const sessions = source.sessions();
  const first = source.firstPriceDate;
  const last = source.lastPriceDate;
  const estimate = Math.ceil(sessions.length * 6000) + 5e6;
  if (estimate > OUTPUT_CAP_BYTES) throw new Error(`OUTPUT_ESTIMATE_OVER_CAP:${estimate}`);
  const free = freeBytes(outDir);
  if (free - estimate < floorBytes) throw new Error(`LANE2_FLOOR_WOULD_BE_CROSSED:free=${free}:estimate=${estimate}:floor=${floorBytes}`);

  // Stage A fingerprint: everything the month summaries depend on (q0 facts do not change them).
  const obsFingerprint = sha256(JSON.stringify({ CODE_VERSION, v6: v6Info.sha, files: v6Info.filesRead, control: CONTROL_SHA, mode: FLOOR_MODE,
    first, last, sessions: sessions.length, dbLabel: source.dbLabel }));
  // Run fingerprint (rf1-tool-fingerprint-q0): the q0 facts sha is part of it, so a run with other (or no) q0 facts is never
  // ALREADY_COMPLETE and q0Identity is always computed for the facts given. Without q0 facts it equals the stage A fingerprint,
  // so q0-less outputs keep their old fingerprint.
  const q0Sha = q0Facts ? (q0FactsSha256 || sha256(ndjson(q0Facts))) : null;
  const fingerprint = q0Sha ? sha256(JSON.stringify({ obsFingerprint, q0FactsSha256: q0Sha })) : obsFingerprint;
  const finalFiles = ['stress_floor.ndjson', 'control_price_only.ndjson', 'MANIFEST.json'];
  const manifestPath = path.join(outDir, 'MANIFEST.json');
  fs.mkdirSync(path.join(outDir, 'obs'), { recursive: true });
  if (fs.existsSync(manifestPath)) {
    const old = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (old.runFingerprint === fingerprint) return { status: 'ALREADY_COMPLETE', fingerprint };
    const stamp = now().toISOString().replace(/[:.]/g, '');
    for (const f of finalFiles) if (fs.existsSync(path.join(outDir, f))) fs.renameSync(path.join(outDir, f), path.join(outDir, `${f}.aside-${stamp}`));
  }

  // Stage A: per-month summaries (resumable).
  const master = source.master();
  const chunks = monthChunks(first, last);
  let done = 0;
  let resumed = 0;
  for (const chunk of chunks) {
    const file = path.join(outDir, 'obs', `obs-${chunk.key}.ndjson`);
    const header = JSON.stringify({ chunk: chunk.key, fingerprint: obsFingerprint, upTo: last });
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n', 1)[0] === header) { resumed += 1; continue; }
    if (shouldStop()) return { status: 'STOPPED', completedMonths: done + resumed, totalMonths: chunks.length, fingerprint };
    if (fs.existsSync(file)) fs.renameSync(file, `${file}.aside-${now().toISOString().replace(/[:.]/g, '')}`);
    const rows = await source.readRows(chunk.from, chunk.to, last); // [from, to) and trade_date <= last
    const summaries = summarizeChunk(v6, { rows, master });
    writeAtomic(file, `${header}\n${ndjson(summaries)}`);
    done += 1;
  }

  // Stage B.
  const summaries = new Map();
  for (const chunk of chunks) {
    const lines = fs.readFileSync(path.join(outDir, 'obs', `obs-${chunk.key}.ndjson`), 'utf8').split('\n').slice(1).filter(Boolean);
    for (const line of lines) { const s = JSON.parse(line); summaries.set(s.tradeDate, s); }
  }
  const dates = sessions.filter((d) => d <= last);
  const blocks = foldBlocks({ dates, blockFor: source.blockFor });
  const derived = deriveDates({ dates, summaries, floor: DEPLOYED_FLOOR, inputFirstDates: { stockPrices: first, ...source.inputFirstDates() } });
  const signedRows = replayChain({ v6, chain: 'signed', dates, from: first, summaries, blocks });
  const eraRows = replayChain({ v6, chain: 'era', dates, from: first, summaries, blocks, r4Until: derived.signedStart });
  const { rows: stressRows, chainDiffAfterSignedStart } = spliceStressFloor({ signedRows, eraRows, signedStart: derived.signedStart });
  const controlRows = controlStateSeries({ sessions: dates, bars: source.indexBars() }).filter((r) => r.date >= first)
    .map((r) => ({ ...r }));

  const firstReady = (rows) => (rows.find((r) => r.status === 'READY') || {}).date || null;
  const counts = (rows, key) => rows.reduce((m, r) => { const k = r[key] === null ? 'UNKNOWN' : r[key]; m[k] = (m[k] || 0) + 1; return m; }, {});
  const stressText = ndjson(stressRows);
  const controlText = ndjson(controlRows);
  const q0 = q0Facts ? compareWithQ0({ rows: stressRows, q0Facts }) : null;
  const r4Count = (rows) => rows.filter((r) => r.structureComponentsMissing.length > 0).length;
  const manifest = {
    schemaVersion: 'RF1_P1S1_STATE_MANIFEST_V1', codeVersion: CODE_VERSION, codeSha, runFingerprint: fingerprint, obsFingerprint,
    createdAt: now().toISOString(),
    v6: { sha: v6Info.sha, treeShas: v6Info.treeShas, filesRead: v6Info.filesRead, record: 'MARKET_RISK_REGIME@v5-systemic-stress-floor',
      floorMode: FLOOR_MODE, readThrough: 'git archive of the pinned sha from a V6 git dir; no main checkout touched' },
    inputs: { db: source.dbLabel, readOnly: true, tables: ['prices_daily', 'canonical_security_observation', 'market_index_daily_observation',
      'macro_series_observation', 'industry_daily_observation', 'calendar'], stockPriceFirst: first, stockPriceLast: last, sessions: dates.length,
      duplicatePriceRows: [...summaries.values()].reduce((n, s) => n + s.duplicates, 0),
      masterRowsWithoutListingDate: master.filter((m) => !m.listing_date).length },
    derivedDates: derived,
    ranges: { from: first, to: last,
      fullSpan: { from: firstReady(eraRows), basis: 'first READY day of the ERA chain' },
      signedOnlySpan: { from: derived.signedStart, basis: 'fifth contiguous session at or above the deployed floor' } },
    series: {
      'stress_floor.ndjson': { rows: stressRows.length, bytes: Buffer.byteLength(stressText), sha256: sha256(stressText),
        status: counts(stressRows, 'status'), regimeState: counts(stressRows, 'regimeState'), source: counts(stressRows, 'source'),
        firstReady: firstReady(stressRows), firstSignedReady: firstReady(signedRows) },
      'control_price_only.ndjson': { rows: controlRows.length, bytes: Buffer.byteLength(controlText), sha256: sha256(controlText),
        state: counts(controlRows, 'state'), firstKnown: (controlRows.find((r) => r.state) || {}).date || null,
        definition: CONTROL_DEFINITION, definitionSha256: CONTROL_SHA, indexCodeMapping: INDEX_CODE_MAPPING },
    },
    chains: { signed: { firstReady: firstReady(signedRows) }, era: { firstReady: firstReady(eraRows) }, chainDiffAfterSignedStart },
    q0Identity: q0 ? { ...q0, factsSha256: q0Sha, note: 'overlap = days where both series are READY; no verdict made here' } : { state: 'NOT_RUN', reason: 'no --q0-facts file given' },
    findings: { v6StructureZeroFill: { where: 'src/market-pivot/inputs.js lines 154-157', signedChainDaysWithMissingComponents: r4Count(signedRows),
      eraChainDaysWithMissingComponents: r4Count(eraRows), eraDaysForcedUnknown: eraRows.filter((r) => r.r4Forced).length } },
    rulings: RULINGS,
    unknowns: [
      'FX arm of the stress predicate: not replayable at any date (R2); every day records the arm as unavailable',
      'N6 mainline dimension: no history; V6 scores it 0 (EXCLUDED_AI)',
      'policy phase input, credit-crowding overlay and market liquidity: not replayed (none changes regimeState)',
      'listing master is the latest snapshot (listing/delisting dates are static attributes); unknown listing dates are excluded and counted',
    ],
    resume: { monthsComputed: done, monthsReused: resumed, months: chunks.length },
  };
  writeAtomic(path.join(outDir, 'stress_floor.ndjson'), stressText);
  writeAtomic(path.join(outDir, 'control_price_only.ndjson'), controlText);
  writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { status: 'COMPLETE', fingerprint, manifest, stressRows, controlRows, signedRows, eraRows };
}

module.exports = { CODE_VERSION, DEPLOYED_FLOOR, LANE2_FLOOR_BYTES, LANE2_MOUNT, OUTPUT_CAP_BYTES, OUTPUT_ROOT, freeBytes, monthChunks, norm, runState };
