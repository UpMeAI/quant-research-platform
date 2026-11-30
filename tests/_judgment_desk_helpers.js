'use strict';
/**
 * Shared helpers for the judgment-desk tests (JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1 FREEZE_1 0fbcbc0f + NOTE_1 47af057a).
 * Everything here is synthetic and carries ids only: no amounts, prices, positions or P&L (QRP is public).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const CONTRACT_SHA = '561a4f482e1cc73051b691c4afb8321f15ace6051ec8a8ec350719be81fb956d';
const PB = 'PB-CN-PANIC-LEFT';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const REGISTER = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'research_mechanism_register.v1.json'), 'utf8'));
const MECH_IDS = REGISTER.mechanisms.map((m) => m.mechanism_id);

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jd-test-'));
  const dirs = { root, exportDir: path.join(root, 'export'), playbookStateDir: path.join(root, 'playbooks'), archiveDir: path.join(root, 'archive') };
  for (const d of [dirs.exportDir, path.join(dirs.playbookStateDir, PB), dirs.archiveDir]) fs.mkdirSync(d, { recursive: true });
  return dirs;
}

const cond = (id, value, threshold, comparator, met) => ({ id, value, threshold, comparator, met, inputs: ['SERIES_SYNTHETIC_1'] });
function stateDoc(over = {}) {
  return {
    schema: 'PLAYBOOK_STATE_V1', playbookId: PB, contractSha256: CONTRACT_SHA, mode: 'SHADOW',
    evaluatedAt: '2026-12-01T15:30:00+08:00', dataCutoff: '2026-12-01T15:00:00+08:00', sessionDate: '2026-12-01',
    state: 'S1', previousState: 'S0', transition: null, joinedMidway: false,
    episode: { id: `${PB}-2026-11-27`, startedOn: '2026-11-27', batchesBought: 1, firstBigUpDay: null, tradingDaysSinceBigUp: null },
    conditions: [
      cond('V1', 1, 5, 'pct_rank_<=', true), cond('V2', 2, 3, '<=', true), cond('V3', 4, 5, '<=', true),
      cond('D1', 6, 7, '>=', true), cond('D2', 8, 9, '>=', true),
    ],
    pauseCheck: { met: false, value: { shClosePct: 1, volMultiple: 2 } },
    nextAction: { kind: 'BUY_BATCH', earliestSession: '2026-12-02', triggerLevels: [{ securityId: 'SEC_SYNTH_A', level: 11, side: 'BUY' }] },
    inputs: [{ seriesId: 'SERIES_SYNTHETIC_1', source: 'SOURCE_SYNTHETIC', asOf: '2026-12-01', sha256: null }],
    missing: [],
    ...over,
  };
}

/** Writes one state file the way the V6 emitter does (0444, temp + rename, index line); returns {file, sha256}. */
function writeState(dirs, doc, stamp = '20261201_153000') {
  const dir = path.join(dirs.playbookStateDir, doc.playbookId || PB);
  fs.mkdirSync(dir, { recursive: true });
  const name = `PLAYBOOK_STATE_${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}_${stamp.slice(9)}.json`;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  fs.writeFileSync(path.join(dir, name), text, { mode: 0o444 });
  fs.appendFileSync(path.join(dir, 'STATE_INDEX.jsonl'), `${JSON.stringify({ file: name, sha256: sha(text), evaluatedAt: doc.evaluatedAt })}\n`);
  return { file: name, sha256: sha(text) };
}

/** A JD_EXPORT_FACTS_V1 file: facts are {name, value}; values here are categorical ids or flags only. */
function writeExport(dirs, rel, cls, facts, extra = {}) {
  const doc = { schema: 'JD_EXPORT_FACTS_V1', class: cls, asOf: '2026-12-01', dataCutoff: '2026-12-01T15:00:00+08:00', facts, ...extra };
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  fs.mkdirSync(path.dirname(path.join(dirs.exportDir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dirs.exportDir, rel), text);
  return { rel, sha256: sha(text) };
}

function baseConfig(over = {}) {
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'judgment_desk.v1.json'), 'utf8'));
  return {
    ...shipped,
    enabled: true,
    modelAttempts: { flash: 2, pro: 1 }, // the shipped config has pro 0; these tests exercise the pro retry
    sources: { ...shipped.sources, B: ['market_regime_cn.json'], E: ['book_view.json'] },
    gateway: { flash: { ...shipped.gateway.flash, admission_sha256: 'a'.repeat(64) }, pro: { ...shipped.gateway.pro, admission_sha256: 'b'.repeat(64) } },
    ...over,
  };
}

function seedBClassE(dirs) {
  writeExport(dirs, 'market_regime_cn.json', 'B', [{ name: 'market_regime_cn', value: 'REGIME_SYNTH_1' }, { name: 'timing_tier_cn', value: 'TIER_SYNTH_1' }]);
  writeExport(dirs, 'book_view.json', 'E', [{ name: 'book_plan_ref', value: 'PLAN_SYNTH_1' }]);
}

/** A scripted gateway: each call takes the next entry ({ok, text} | string); records every call. */
function fakeGateway(script) {
  const calls = [];
  return {
    calls,
    async complete(req) {
      calls.push(req);
      const next = script[Math.min(calls.length - 1, script.length - 1)];
      if (next === undefined) throw new Error('GATEWAY_SHOULD_NOT_BE_CALLED');
      return typeof next === 'string' ? { ok: true, text: next } : next;
    },
  };
}
const factId = (pack, name) => { const f = pack.facts.find((x) => x.name === name); return f ? f.factId : null; };
const modelA = (pack) => JSON.stringify({
  basis: [{ factId: factId(pack, 'playbook_state'), text: '状态文件给出当前手册状态。' }, { factId: factId(pack, 'playbook_next_action'), text: '状态文件给出下一步动作。' }],
  againstEvidence: [],
});
const modelB = (pack, over = {}) => JSON.stringify({
  action: '系统读数偏向先观察，不新增敞口。',
  basis: [{ factId: factId(pack, 'market_regime_cn'), text: '市场状态读数见该事实。' }, { factId: factId(pack, 'book_plan_ref'), text: '账簿计划引用见该事实。' }],
  invalidation: ['市场状态读数变化后本建议失效。'],
  againstEvidence: [],
  registeredMechanismIds: [MECH_IDS[0]],
  ...over,
});

module.exports = { ROOT, CONTRACT_SHA, PB, sha, MECH_IDS, makeRoot, stateDoc, writeState, writeExport, baseConfig, seedBClassE, fakeGateway, factId, modelA, modelB };
