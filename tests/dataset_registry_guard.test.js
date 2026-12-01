'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const datasetRegistry = require('../services/dataset-registry');

/**
 * KG 数据集登记表的 QRP 钉版守卫（RESEARCH_LIVE_PARITY_V1 ★5 (a)，签字页 f0fe8e5c，签字文本 ceb35505）。
 * 同 smartflow tests/dataset-registry-guard.test.js（DRS-*）与 V6 的做法：登记表与扫描器按 sha256 钉在 config/dataset-registry/，
 * 与生产两端（V6、smartflow）钉的是同一个 KG 提交、同一组 sha256。
 */
const DIR = path.join(__dirname, '..', 'config', 'dataset-registry');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const PIN = JSON.parse(fs.readFileSync(path.join(DIR, 'PIN.json'), 'utf8'));
const scan = require(path.join(DIR, 'dataset-registry-scan.cjs'));

test('DRQ-0 登记表与扫描器是钉住的 KG 副本（29dab278，登记表 0c794248…，1.23.1，51 个数据集，CYCLE_ATLAS 两条 INTERIM 续到 2026-12-31，KG #389）；生产两端：V6 596b58d6（#182，1.23.1），smartflow 11a7ffd9（#250，1.23.1）——同一 KG 提交、同一登记表（qrp-drq1-interim-renew）', () => {
  assert.equal(PIN.repository, 'wendy926/knowledge-graph');
  assert.equal(PIN.commit, '29dab278f1d325a326cf5f86c24e41835050ebf3');
  assert.equal(PIN.files['datasets.v1.json'], '0c7942488ba92d582de4ba6ba64b8c0f3e1818fe719b1866028bce4d8cd1fa8d');
  assert.equal(PIN.files['dataset-registry-scan.cjs'], '1560ddc6281254909212fbbcd8371c0d90e79f278da740c251e70d3ab2380e1b');
  for (const [file, hash] of Object.entries(PIN.files)) assert.equal(sha256(fs.readFileSync(path.join(DIR, file))), hash, file);
  const pinned = datasetRegistry.pinned();
  assert.deepEqual([pinned.commit, pinned.registry_version, pinned.registry_sha256, pinned.datasets.size], [PIN.commit, '1.23.1', PIN.files['datasets.v1.json'], 51]);
  assert.deepEqual(PIN.production_pins.map((p) => [p.repository, p.commit]), [
    ['ashare-v6', '596b58d63e341e8839192cc3abc7176e69adaac3'],
    ['smartflow', '11a7ffd9e76b6c927226d589a76d4da2ee352238'],
  ]);
});

test('DRQ-5 生产两端钉的是 QRP 这份：每个 production_pin 记下它钉的 KG 提交与登记表 sha256，与 PIN.json 相同（qrp-drq1-interim-renew；V6 #182、smartflow #250 合并提交里的 PIN.json gh 只读核对）', () => {
  assert.equal(PIN.production_pins.length, 2);
  for (const p of PIN.production_pins) {
    assert.match(p.commit, /^[0-9a-f]{40}$/, p.repository);
    assert.equal(p.kg_commit, PIN.commit, `${p.repository} pins another KG commit`);
    assert.equal(p.registry_version, PIN.registry_version, p.repository);
    assert.equal(p.registry_sha256, PIN.files['datasets.v1.json'], p.repository);
  }
  assert.deepEqual(PIN.production_pins.map((p) => p.path), ['test/fixtures/dataset-registry/PIN.json', 'trading-system-v2/tests/fixtures/dataset-registry/PIN.json']);
});

test('DRQ-1 登记表有效（每个数据集一个所有者、例外类别认得、没有过期的 INTERIM）', () => {
  assert.deepEqual(scan.validateRegistry(datasetRegistry.pinned().registry), []);
});

test('DRQ-2 QRP 不采集、不生产任何不归它的登记数据集（扫描 QRP 仓库，同 smartflow DRS-2；config/ 里的钉版副本不扫）', () => {
  const result = scan.scanRepository({ root: path.join(__dirname, '..'), system: 'QRP', registry: datasetRegistry.pinned().registry });
  assert.equal(scan.describe(result), '');
  assert.deepEqual([result.findings.length, result.uncovered.length, result.stale.length], [0, 0, 0]);
});

test('DRQ-4 钉过的每一份都留在 history/（按 sha，逐个文件复验），并包含现在钉的这一份；历史里的一份被改即拒', () => {
  const history = datasetRegistry.history();
  const pinned = datasetRegistry.pinned();
  assert.ok(history.has(`${pinned.registry_version}#${pinned.registry_sha256}`));
  // 1.13.0、1.14.0 留着：K2 里可能已有钉在这两版的记号（1.15.0、1.16.0 QRP 没钉过，不在历史里）
  assert.deepEqual([...history.values()].map((h) => h.registry_version), ['1.11.0', '1.13.0', '1.14.0', '1.17.0', '1.20.0', '1.23.0', '1.23.1']);
  for (const h of history.values()) assert.equal(h.dir, `${h.registry_version}-${h.registry_sha256.slice(0, 8)}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-drq-h-'));
  fs.cpSync(DIR, dir, { recursive: true });
  const first = [...history.values()][0];
  fs.appendFileSync(path.join(dir, 'history', first.dir, 'dataset-registry-scan.cjs'), '\n// drift\n');
  assert.throws(() => datasetRegistry.history({ dir }), /DATASET_REGISTRY_PIN_DRIFT/);
  fs.rmSync(path.join(dir, 'history', 'HISTORY.json'));
  assert.throws(() => datasetRegistry.history({ dir }), /DATASET_REGISTRY_FILE_MISSING/);
});

test('DRQ-3 副本漂移即拒：登记表或扫描器的字节与 PIN 不符、登记表版本与 PIN 不符、PIN 缺文件', () => {
  const copy = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-drq-')); fs.cpSync(DIR, dir, { recursive: true }); return dir; };
  const drifted = copy();
  const doc = JSON.parse(fs.readFileSync(path.join(drifted, 'datasets.v1.json'), 'utf8'));
  doc.datasets[0].title += ' (edited)';
  fs.writeFileSync(path.join(drifted, 'datasets.v1.json'), JSON.stringify(doc, null, 2));
  assert.throws(() => datasetRegistry.pinned({ dir: drifted }), /DATASET_REGISTRY_PIN_DRIFT:datasets\.v1\.json/);
  const scanner = copy();
  fs.appendFileSync(path.join(scanner, 'dataset-registry-scan.cjs'), '\n// drift\n');
  assert.throws(() => datasetRegistry.pinned({ dir: scanner }), /DATASET_REGISTRY_PIN_DRIFT:dataset-registry-scan\.cjs/);
  const version = copy();
  const pin = JSON.parse(fs.readFileSync(path.join(version, 'PIN.json'), 'utf8'));
  fs.writeFileSync(path.join(version, 'PIN.json'), JSON.stringify({ ...pin, registry_version: '1.12.0' }));
  assert.throws(() => datasetRegistry.pinned({ dir: version }), /DATASET_REGISTRY_VERSION_MISMATCH/);
  const missing = copy();
  fs.rmSync(path.join(missing, 'datasets.v1.json'));
  assert.throws(() => datasetRegistry.pinned({ dir: missing }), /DATASET_REGISTRY_FILE_MISSING/);
});
