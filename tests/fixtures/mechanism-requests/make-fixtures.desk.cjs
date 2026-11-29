'use strict';
// Provenance of the fixtures in this directory. Run from the root of a portfolio-desk tree at head 06c6dfdf (PR #149, loop-f3-f4-1130):
//   node make-fixtures.desk.cjs <out-dir>
// It is NOT run by the QRP tests. QRP is a public repository (services/desk-review-routing: desk facts do not go into git), so the outputs are SKELETONS:
// the real producer's rows and the keys of the week the importer reads (contract, schemaVersion, weekId, revision, routes, hash, findings[findingId, triggerId, market, ledgerId]),
// with every ledger id and evidence file name replaced by a neutral one (sha256 values and $-paths are kept as delivered). No fact text, no numbers.
// Outputs: week-W47-v2.skeleton.json (the real W47 inputs, HK run 20261123T020000Z, through the desk compile with the v3 switch ON: schemaVersion 2, three rows, all routedTo F4);
// week-W46-R1-v1.skeleton.json (the real delivered schemaVersion 1 week); week-W47-{cn,us,crypto}-select.skeleton.json (the W47 week with ONE finding, RLF-2026W47-14, re-labelled with the market and its
// decision block set to "selection", its row produced by the desk own mechanismRequestOf: derived, not delivered; the real W47 has no CN SELECT finding).
const fs = require('node:fs');
const path = require('node:path');
const out = process.argv[2];
const FIX = path.join('test', 'fixtures', 'review-loop-f3f4');
const { evidenceReader, compileWeek, nodeAt } = require(path.resolve('ops/review-loop/compile-week.cjs'));
const V3 = require(path.resolve('ops/review-loop/loop-v3.cjs'));
const reader = evidenceReader(path.join(FIX, 'evidence'));
const rd = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const W47 = { draft: rd('draft-W47.json'), scan: rd('scan-W47.json'), previous: rd('evidence/coordinator/review-loop/REVIEW_LOOP_WEEK_2026-W46_R1.json') };
const { week, weekBytes } = compileWeek({
  draft: W47.draft, scan: W47.scan, evidence: reader, previous: W47.previous,
  shas: { '2026-W46:0': 'a'.repeat(40), '2026-W46:1': 'b'.repeat(40), '2026-W45:0': 'c'.repeat(40), '2026-W45:1': 'd'.repeat(40), '2026-W44:0': 'e'.repeat(40), '2026-W44:1': 'f'.repeat(40) },
  generatedAt: '2026-11-23T02:30:00.000Z', loopV3: true,
});
const NEUTRAL_LEDGER = (market, i) => `LEDGER_${market}_${i}`;
function skeleton(w, ledgerMap, fileMap) {
  const nl = (l) => (l === null ? null : ledgerMap.get(l) || ledgerMap.set(l, NEUTRAL_LEDGER('X', ledgerMap.size + 1)).get(l));
  const nf = (f) => fileMap.get(f) || fileMap.set(f, `desk-evidence/FILE_${fileMap.size + 1}.json`).get(f);
  return {
    contract: w.contract, schemaVersion: w.schemaVersion, weekId: w.weekId, revision: w.revision, routes: w.routes === undefined ? null : w.routes, hash: w.hash,
    findings: w.findings.map((f) => ({ findingId: f.findingId, triggerId: f.triggerId, market: f.market, ledgerId: nl(f.ledgerId) })),
    ...(w.mechanismRequests ? { mechanismRequests: w.mechanismRequests.map((r) => ({ ...r, ledgerId: nl(r.ledgerId), evidenceRefs: r.evidenceRefs.map((e) => ({ file: nf(e.file), sha256: e.sha256, path: e.path })) })) } : {}),
  };
}
const ledgerMap = new Map(); const fileMap = new Map();
const write = (name, o) => fs.writeFileSync(path.join(out, name), `${JSON.stringify(o, null, 2)}\n`);
fs.mkdirSync(out, { recursive: true });
write('week-W47-v2.skeleton.json', skeleton(week, ledgerMap, fileMap)); // real compile output (three F4 rows), skeleton
write('week-W46-R1-v1.skeleton.json', skeleton(W47.previous, ledgerMap, fileMap)); // the real delivered schemaVersion 1 week, skeleton
const dec = JSON.parse(JSON.stringify(rd('evidence/smartflow/review/US/REVIEW_DECOMPOSITION_V2_2026-11-20.json')));
dec.lossAttribution.books[0].windows[0].mostNegative.block = 'selection';
const f22 = week.findings.find((f) => f.findingId === 'RLF-2026W47-14');
const files = { [f22.evidence[0].file]: dec };
const ctx = { file: (ev) => files[ev.file], at: (ev) => nodeAt(files[ev.file], ev.path) };
for (const market of ['CN', 'US', 'CRYPTO']) {
  const derived = JSON.parse(weekBytes.toString('utf8'));
  const f = derived.findings.find((x) => x.findingId === 'RLF-2026W47-14');
  f.market = market;
  const row = V3.mechanismRequestOf({ weekId: derived.weekId, finding: f, ctx });
  derived.mechanismRequests = derived.mechanismRequests.map((r) => (r.findingId === f.findingId ? row : r));
  write(`week-W47-${market.toLowerCase()}-select.skeleton.json`, skeleton(derived, ledgerMap, fileMap));
}
console.log('ok', week.mechanismRequests.length);
