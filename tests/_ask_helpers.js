'use strict';
/**
 * Shared helpers for the ask-agent tests (M15 AGENT_SPEC FREEZE_1 f6f50d00, V5_REUSE_MAP FREEZE_1 f8108288).
 * Everything here is synthetic: ids, categorical readings and dates only. No price, amount, position or P&L (QRP is public).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ASKED = '2026-12-02T09:30:00+08:00';

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-test-'));
  const d = { root, exportDir: path.join(root, 'export'), playbookStateDir: path.join(root, 'playbooks'), archiveDir: path.join(root, 'archive') };
  for (const x of [d.exportDir, d.playbookStateDir, d.archiveDir]) fs.mkdirSync(x, { recursive: true });
  return d;
}

function writeJson(dir, rel, doc) {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  fs.writeFileSync(f, text);
  return sha(text);
}

const B_FILE = 'ashare-v6/market_regime_cn.json';
const T_FILE = 'ashare-v6/ta_candle_facts_v1.json';
const N_FILE = 'ashare-v6/security_names_v1.json';
const RC_FILE = 'qrp/research_capital_v1.json';

function writeB(d, facts = [{ name: 'market_regime_cn', value: 'REGIME_SYNTH_RANGE' }, { name: 'timing_tier_cn', value: 'TIER_SYNTH_2' }, { name: 'breadth_ratio_synth', value: 0.6271 }], extra = {}) {
  return writeJson(d.exportDir, B_FILE, { schema: 'JD_EXPORT_FACTS_V1', class: 'B', asOf: '2026-12-01', dataCutoff: '2026-12-01T15:00:00+08:00', facts, ...extra });
}

const BAR_SHA = 'c'.repeat(64);
const tRow = (securityId, session, fn, nameZh, directionSign) => ({ securityId, session, fn, nameZh, directionSign, confirmedAfterClose: session, talibVersion: '0.6.4', inputBarSha: BAR_SHA });
function writeT(d, rows = [tRow('600519.SH', '2026-11-28', 'CDLHAMMER', '锤子线', 100), tRow('600519.SH', '2026-12-01', 'CDLENGULFING', '吞没形态', -100), tRow('000001.SZ', '2026-12-01', 'CDLDOJI', '十字星', 100)], extra = {}) {
  return writeJson(d.exportDir, T_FILE, { schema: 'TA_CANDLE_FACTS_V1', asOf: '2026-12-01', dataCutoff: '2026-12-01T15:00:00+08:00', talibVersion: '0.6.4', rows, ...extra });
}

function writeN(d, names = [{ tsCode: '600519.SH', name: '贵州茅台' }, { tsCode: '300308.SZ', name: '中际旭创' }, { tsCode: '000001.SZ', name: '平安银行' }]) {
  return writeJson(d.exportDir, N_FILE, { schema: 'SECURITY_NAMES_V1', asOf: '2026-12-01', names });
}

/** Research-capital rows as the exporter writes them (trimmed fields). */
const RC_ROWS = {
  sealed_verdict: [
    { market: 'CN', result_id: 'ASV-CN-R-STK-1-aaaaaaaaaaaa', entry_id: 'CN-R-STK-1', kind: 'RESULT', strategy_ref: 'STOCK_BOOK', case_ref: null, sealed_on: '2026-11-11', decision: '不做', file_sha256: 'd'.repeat(64), lock_hash: 'e'.repeat(64), supersedes_ref: null, supersede_reason: null, defect_ref: null },
    { market: 'CN', result_id: 'ASV-CN-SEL1-bbbbbbbbbbbb', entry_id: 'CN-SEL1', kind: 'RESULT', strategy_ref: 'STOCK_BOOK', case_ref: null, sealed_on: '2026-11-13', decision: '做', file_sha256: 'f'.repeat(64), lock_hash: '1'.repeat(64), supersedes_ref: null, supersede_reason: null, defect_ref: null },
  ],
  master_row: [
    { id: 'R-STK-1', market: 'A股', group: 'G-SYNTH', q: '个股趋势规则是否优于基准', status: '已出结论', verdict: '不做', strength: '强', use: '不用于生产', missing: [], next: null },
    { id: 'D-NB-1', market: 'A股', group: 'G-SYNTH', q: '北向资金数据覆盖', status: '缺输入', verdict: null, strength: null, use: null, missing: ['北向资金日度序列'], next: '补数计划' },
  ],
  mechanism: [{ mechanism_id: 'MOM.TS.SYNTH', title_zh: '时间序列动量（合成）' }],
  trial: [
    { trial_id: 'TRL-0000000000000001', row_kind: 'REGISTRATION', family_id: 'CN_SYNTH_MOM', market: 'CN_A', shared_mechanism: 'MOM.TS.SYNTH', study_ref: 'ASV:CN-R-STK-1', stage: 'BOOK', role: 'VERDICT_ARM', registration_mode: 'BACK_REGISTERED', study_verdict: '不做', registered_at: '2026-11-11T01:00:00.000Z', supersedes: null },
    { trial_id: 'TRL-0000000000000002', row_kind: 'REGISTRATION', family_id: 'CN_SYNTH_MOM', market: 'CN_A', shared_mechanism: 'MOM.TS.SYNTH', study_ref: 'ASV:CN-R-STK-1', stage: 'BOOK', role: 'ARM', registration_mode: 'BACK_REGISTERED', study_verdict: null, registered_at: '2026-11-11T01:00:01.000Z', supersedes: null },
  ],
  overfit_disclosure: [],
  data_segment: [
    { mark_id: 'SEG-0000000000000001', family_id: 'CN_SYNTH_MOM', market: 'CN_A', from: '2016-01-04', to: '2023-12-29', label: 'SEEN', seen_kind: null, reason: '合成段', registered_at: '2026-11-10T06:00:00.000Z', supersedes: null },
    { mark_id: 'SEG-0000000000000002', family_id: 'CN_SYNTH_MOM', market: 'CN_A', from: '2024-01-02', to: '2026-09-28', label: 'HOLDOUT', seen_kind: null, reason: '合成段', registered_at: '2026-11-10T06:00:00.000Z', supersedes: null },
  ],
};

function writeRC(d, rows = RC_ROWS, extra = {}) {
  const facts = [];
  for (const [name, list] of Object.entries(rows)) for (const value of list) facts.push({ name, value });
  return writeJson(d.exportDir, RC_FILE, { schema: 'JD_EXPORT_FACTS_V1', class: 'RC', contract: 'RESEARCH_CAPITAL_V1', producerCommit: '0'.repeat(40), generatedAt: '2026-12-01T20:00:00+08:00', trimRule: 'synthetic', asOf: '2026-12-01', dataCutoff: '2026-12-01T20:00:00+08:00', facts, ...extra });
}

function seedAll(d) { writeB(d); writeT(d); writeN(d); writeRC(d); }

function askConfig(over = {}) {
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'ask_agent.v1.json'), 'utf8'));
  return {
    ...shipped,
    askEnabled: true,
    modelAttempts: { flash: 2, pro: 1 },
    sources: { ...shipped.sources, B: [B_FILE] },
    gateway: { flash: { ...shipped.gateway.flash, admission_sha256: require('../services/judgment-desk/ask/prompt').askPromptSha256() }, pro: { ...shipped.gateway.pro, admission_sha256: require('../services/judgment-desk/ask/prompt').askPromptSha256() } },
    ...over,
  };
}

/** A scripted model: each call takes the next entry (string = ok text, object = raw result, function(pack, req) = either); records every call. */
function fakeModel(script = []) {
  const calls = [];
  return {
    calls,
    async complete(req) {
      calls.push(req);
      if (!script.length) throw new Error('MODEL_SHOULD_NOT_BE_CALLED');
      let next = script[Math.min(calls.length - 1, script.length - 1)];
      if (typeof next === 'function') next = next(JSON.parse(req.user).factPack, req);
      return typeof next === 'string' ? { ok: true, text: next, usage: null, finishReason: 'stop' } : next;
    },
  };
}

/** A pack fact id by name (and optional value predicate). */
const fid = (pack, name, pred = () => true) => { const f = pack.facts.find((x) => x.name === name && pred(x.value)); return f ? f.factId : null; };

module.exports = { ROOT, sha, ASKED, makeDirs, writeJson, B_FILE, T_FILE, N_FILE, RC_FILE, writeB, tRow, writeT, writeN, RC_ROWS, writeRC, seedAll, askConfig, fakeModel, fid };
