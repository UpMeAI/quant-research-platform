'use strict';

/**
 * l-f2-qrp-authorities D#6（审计 L2 D#6；plan-coord 12-01 23:5x 经 ops-coord 转：现在用 FORWARD_SHADOW_TSTART_REGISTRY_20261114.json v5，
 * 标明来源与截至日；m9-159-install 12-02 20:00 之后改读总表输出）：#shadow 的前向影子数量从登记表来，不再从手写的
 * config/hk_forward_observations.v1.json 数「HK 上已在跑 N 条」；登记表超过 7 天未更新就标过期。
 */
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const reg = require('../services/forward-shadow-register');
const workspace = require('../services/research-workspace');

const FILE = path.join(__dirname, '..', 'config', 'master-table', 'FORWARD_SHADOW_TSTART_REGISTRY_20261114.json');

test('L-F2-6a the register summary: counts tallied from the rows, source and as-of date named; stale after 7 days', () => {
  const doc = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const fresh = reg.summary({ today: '2026-11-20' });
  assert.deepEqual(fresh.counts, { STARTED: 16, NOT_STARTED: 8, RESERVED: 3, other_live_on_hk: 6 });
  assert.deepEqual(fresh.counts.STARTED, doc.rows.filter((r) => r.status === 'STARTED').length);
  assert.deepEqual([fresh.source, fresh.version, fresh.as_of, fresh.stale], ['config/master-table/FORWARD_SHADOW_TSTART_REGISTRY_20261114.json', 5, '2026-11-14', false]);
  assert.equal(fresh.sentence_zh, '前向影子登记表（v5，截至 2026-11-14）：已开始 16 条，未开始 8 条，预留 3 条；另有 HK 上其他在跑影子 6 条');
  const old = reg.summary({ today: '2026-12-02' });
  assert.equal(old.stale, true);
  assert.equal(old.age_days, 18);
  assert.match(old.sentence_zh, /；登记表 18 天未更新（超过 7 天，已过期）$/);
  assert.equal(reg.summary({ today: '2026-11-21' }).stale, false, 'exactly 7 days is not stale');
});

test('L-F2-6b #shadow answers from the register, not from the hand-written HK list', async () => {
  const model = await workspace.readModel();
  const shadow = model.views.shadow;
  assert.equal(shadow.forward_register.source, 'config/master-table/FORWARD_SHADOW_TSTART_REGISTRY_20261114.json');
  assert.ok(shadow.answer.startsWith(`${shadow.forward_register.sentence_zh}。`) || shadow.answer.includes(`${shadow.forward_register.sentence_zh}；`), shadow.answer);
  assert.doesNotMatch(shadow.answer, /HK 上已在跑 \d+ 条前向影子/);
});
