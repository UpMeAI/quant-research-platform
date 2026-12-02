#!/usr/bin/env node
'use strict';

/**
 * K2 A0 CRYPTO_RANGE_GRID_V1 runner CLI (freeze page 6fa7e81c...). Research only: reads the sealed klines directory and the FOMC table, writes
 * only under --out. No network, no DB. The operator pins the cpuset and runs it under nice 19.
 *
 *   node tools/k2-a0-range-grid/run.js pass A|B --data <sealed dir> --fomc <FOMC table> --out <dir>
 *        [--fomc-sha256 <hex, default = the pinned smartflow table 7d83a985...>] [--fomc-supplement <file> --fomc-supplement-sha256 <hex> [--fomc-supplement-verified "FOMC_SUPPLEMENT_VERIFIED supplement=<sha256> record=<sha256>" --fomc-supplement-record <file>]] [--capital 10000] [--m 1]
 *        [--slice-from <ISO day> --slice-to <ISO day>]   (smoke run: no verdict)
 *   node tools/k2-a0-range-grid/run.js seal --a <passA dir> --b <passB dir> --out <AB_SEAL.json>
 *
 * Exit codes: 0 ok, 3 refused (unsealed or tampered input, incomplete range), 2 usage or other error.
 */

const { runPass, sealAB } = require('../../services/k2-a0-range-grid/runner');
const { RefusalError, FOMC_TABLE_SHA256 } = require('../../services/k2-a0-range-grid/data');

const arg = (k, d = null) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };

function main() {
  const cmd = process.argv[2];
  if (cmd === 'pass') {
    const pass = process.argv[3];
    const from = arg('slice-from'); const to = arg('slice-to');
    const doc = runPass({
      dataDir: arg('data'), outDir: arg('out'), pass, fomcFile: arg('fomc'), fomcSha256: arg('fomc-sha256', FOMC_TABLE_SHA256), fomcSupplement: arg('fomc-supplement'), fomcSupplementSha256: arg('fomc-supplement-sha256'), fomcSupplementVerified: arg('fomc-supplement-verified'), fomcSupplementRecord: arg('fomc-supplement-record'), parity: arg('parity'), linesFile: arg('lines'),
      capital: arg('capital') ? Number(arg('capital')) : undefined, m: arg('m') ? Number(arg('m')) : undefined,
      slice: from && to ? { from: Date.parse(`${from}T00:00:00Z`), to: Date.parse(`${to}T00:00:00Z`) } : undefined,
      log: (s) => process.stderr.write(`${s}\n`),
    });
    process.stdout.write(`PASS_${pass} ${doc.smoke ? 'SMOKE' : doc.decision.decision.verdict} files=${Object.keys(doc.files).length}\n`);
  } else if (cmd === 'seal') {
    const r = sealAB(arg('a'), arg('b'), arg('out'));
    process.stdout.write(`G-AB ${r.state}\n`);
    if (r.state !== 'PASSED') process.exitCode = 2;
  } else throw new Error('usage: run.js pass A|B ... | seal ...');
}

try { main(); } catch (e) {
  process.stderr.write(`${e.message}\n`);
  process.exitCode = e instanceof RefusalError ? 3 : 2;
}
