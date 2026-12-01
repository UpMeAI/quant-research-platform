'use strict';
// L-F2 slice 2 (row l-f2-qrp-authorities): audit 2026-11-30 findings D#12, D#13, D#18; plan-coord ruling (a) 12-02 for D#12.
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const directory = require('../services/desk-strategy-directory');
const observability = require('../services/observability');
const workspace = require('../services/research-workspace');

const NOW = '2026-12-02T00:00:00.000Z';

function source(lifecycleById) {
  return {
    books: { US: { US_CORE_6000: 'PAPER', US_V5_6000: 'PAPER', US_NEW: 'PAPER' } },
    effectiveFrom: {}, closedBooks: {},
    notYetEffective: () => null, closedBook: () => null, runOffBook: () => null,
    bookLifecycle: (_r, id) => lifecycleById[id] || { state: 'OPEN' },
    explain: (id) => `策略 ${id}`, provenance: { files: [] },
  };
}

test('D#13 已关闭的 6000 账本写「已关闭」，不写「待确认」；超期交接另给提示，天数从合同时点算起', () => {
  const model = directory.readModel({
    asOf: NOW,
    source: source({
      US_CORE_6000: { state: 'CLOSED', since: '2026-10-08', closesAt: '2026-10-08T13:30:00.000Z', finalDay: null, finalPending: true },
      US_V5_6000: { state: 'RUN_OFF', since: '2026-10-08' },
    }),
  });
  const core = model.strategies.find((s) => s.strategy_ref === 'US_CORE_6000');
  assert.equal(core.lifecycle.label, '已关闭');
  assert.doesNotMatch(core.lifecycle.label, /待确认/);
  assert.equal(core.lifecycle.handover.overdue, true);
  assert.equal(core.lifecycle.handover.overdue_days, 54);
  assert.match(core.lifecycle.handover.marker_zh, /54 天/);
  const runOff = model.strategies.find((s) => s.strategy_ref === 'US_V5_6000');
  assert.equal(runOff.lifecycle.handover.overdue_days, 55);
  assert.match(runOff.lifecycle.handover.marker_zh, /以 desk 为准/);
  assert.equal(model.strategies.find((s) => s.strategy_ref === 'US_NEW').lifecycle.handover, null);
});

function deskRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-desk-pin-'));
  const g = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
  const write = (role) => {
    fs.mkdirSync(path.join(root, 'src/panel'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/operation-review.js'), `module.exports = { OPERATION_REVIEW_BOOKS: { US: { BOOK_A: '${role}' } } };\n`);
    fs.writeFileSync(path.join(root, 'src/panel/read-model.js'), [
      'module.exports = { EFFECTIVE_FROM: {}, CLOSED_BOOKS: {}, closedBook: () => null, runOffBook: () => null,',
      "  notYetEffective: () => null, bookLifecycle: () => ({ state: 'OPEN' }) };", ''].join('\n'));
    fs.writeFileSync(path.join(root, 'src/panel/glossary.js'), "module.exports = { explain: (id) => 'name ' + id };\n");
  };
  g('init', '-q');
  write('PAPER'); g('add', '-A'); g('commit', '-q', '-m', 'deployed');
  const deployed = g('rev-parse', 'HEAD');
  write('SHADOW'); g('add', '-A'); g('commit', '-q', '-m', 'local only');
  return { root, deployed, head: g('rev-parse', 'HEAD') };
}

test('D#12 有部署钉版时按部署 sha 读目录，披露 sha、部署时间与提交差', () => {
  const desk = deskRepo();
  const pinFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-pin-')), 'pin.json');
  fs.writeFileSync(pinFile, JSON.stringify({ schema: 'QRP_DESK_DEPLOYED_PIN_V1', desk_sha: desk.deployed, deployed_at: '2026-11-28T10:00:00+08:00' }));
  const model = directory.readModel({ asOf: NOW, deskRoot: desk.root, pinFile });
  assert.equal(model.state, 'AVAILABLE', model.error);
  assert.equal(model.strategies[0].role, 'PAPER'); // 部署版本的内容，不是本地树（本地树是 SHADOW）
  const v = model.provenance.desk_version;
  assert.equal(v.mode, 'DEPLOYED_PIN');
  assert.equal(v.deployed_sha, desk.deployed);
  assert.equal(v.deployed_at, '2026-11-28T10:00:00+08:00');
  assert.equal(v.local_head, desk.head);
  assert.equal(v.commit_lag, 1);
  assert.match(v.label_zh, /多 1 个提交/);
});

test('D#12 还没有钉版文件时读本地树，写明本地提交并标「不是部署版本」', () => {
  const desk = deskRepo();
  const model = directory.readModel({ asOf: NOW, deskRoot: desk.root, pinFile: path.join(os.tmpdir(), 'no-such-pin-file.json') });
  assert.equal(model.state, 'AVAILABLE', model.error);
  assert.equal(model.strategies[0].role, 'SHADOW');
  const v = model.provenance.desk_version;
  assert.equal(v.mode, 'LOCAL_TREE_UNPINNED');
  assert.equal(v.local_head, desk.head);
  assert.match(v.label_zh, /不是部署版本/);
  assert.match(v.label_zh, new RegExp(desk.head.slice(0, 7)));
});

test('D#12 钉版文件格式不对时整目录 fail closed', () => {
  const desk = deskRepo();
  const pinFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-pin-')), 'pin.json');
  fs.writeFileSync(pinFile, JSON.stringify({ schema: 'QRP_DESK_DEPLOYED_PIN_V1', desk_sha: 'abc', deployed_at: 'x' }));
  const model = directory.readModel({ asOf: NOW, deskRoot: desk.root, pinFile });
  assert.equal(model.state, 'UNAVAILABLE');
  assert.match(model.error, /DESK_PIN_INVALID/);
});

test('D#12 工作台按当前时间评估策略目录，不按最新案例日期', async () => {
  const model = await workspace.readModel({ now: () => NOW });
  assert.equal(model.strategy_directory.as_of, NOW);
});

test('D#18 数据超过 3 天未更新时健康降为 DEGRADED；没有快照也不说健康', () => {
  const stale = observability.freshnessHealth('HEALTHY', { as_of: '2026-08-28', age_days: 94 });
  assert.equal(stale.health_status, 'DEGRADED');
  assert.equal(stale.declared_health_status, 'HEALTHY');
  assert.equal(stale.freshness_status, 'STALE');
  assert.equal(stale.problem, 'DATA_STALE:94d>3d');
  assert.equal(observability.freshnessHealth('HEALTHY', { as_of: '2026-11-30', age_days: 3 }).health_status, 'HEALTHY');
  const none = observability.freshnessHealth('HEALTHY', { status: 'NO_SNAPSHOT' });
  assert.equal(none.health_status, 'DEGRADED');
  assert.equal(none.freshness_status, 'NO_SNAPSHOT');
});

test('D#18 运行健康接口：无数据时 A 股演示适配器不报 HEALTHY，并标为工程样例', async () => {
  const health = await observability.operationalHealth('CN_A', { today: '2026-12-02' });
  assert.notEqual(health.adapter.health_status, 'HEALTHY');
  assert.equal(health.adapter.declared_health_status, 'HEALTHY');
  assert.equal(health.adapter.sample_label, '工程样例');
});

test('D#18 MVP 演示写入的行（影子、晋级、实验）标为工程样例，其他行不动', () => {
  const rows = observability.labelEngineeringSamples([
    { candidate_id: 'C1', market: 'CN_A', status: 'RUNNING' },
    { candidate_id: 'C2', market: 'NOT_A_MARKET', decisionCn: 'MVP 演示批准(PAPER only)' },
    { candidate_id: 'C3', market: 'NOT_A_MARKET', status: 'RUNNING' },
  ]);
  assert.equal(rows[0].sample_label, '工程样例');
  assert.equal(rows[1].sample_label, '工程样例');
  assert.equal(rows[2].sample_label, undefined);
});
