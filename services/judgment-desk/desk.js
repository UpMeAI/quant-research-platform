'use strict';
/**
 * The judgment desk: one question in, one answer out, read-only. Order of work (spec sections 2-6):
 *   fact pack (program) -> level (program) -> REFUSED without a model call | model text -> validators -> response -> B: one request row -> archive.
 * Default OFF: with config.enabled false nothing is read, called or written. The only files written are the archive and mechanism_requests.jsonl.
 */
const fs = require('fs');
const { MARKETS, need, scrub, JudgmentDeskError } = require('./common');
const { validateConfig, repoPath } = require('./config');
const { checkEnv } = require('./guard');
const { buildFactPack } = require('./factpack');
const { determineLevel } = require('./level');
const { loadActions, composeAction } = require('./actions');
const { buildPrompt } = require('./prompt');
const { validateModelOutput, validateResponse } = require('./validator');
const { assembleResponse, VALIDATION_FAILED_TEXT } = require('./response');
const { buildRequestRow, fileMechanismRequest } = require('./mechanism-request');
const { writeArchive } = require('./archive');
const { validatePosmgmtConfig } = require('./posmgmt-config');
const { composePosmgmtAnswer, validatePosmgmtResponse, composeTriggers } = require('./posmgmt-answer');

function loadRegister(file) {
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  return reg.mechanisms.map((m) => ({ id: m.mechanism_id, text: m.title_zh }));
}

/**
 * @param {{config: object, paths: {exportDir, playbookStateDir, archiveDir}, gateway: {complete: Function}, env: object}} args
 *   env is checked for forbidden variables here too, so a desk cannot even be built in a process that carries a DB account or an exchange key.
 */
function createDesk({ config, paths, gateway, env, posmgmt = null }) {
  need(env && typeof env === 'object', 'JD_ENV_REQUIRED');
  checkEnv(env);
  validateConfig(config);
  if (posmgmt) validatePosmgmtConfig(posmgmt);
  const actionsCfg = loadActions(repoPath(config.actionsFile));
  const registerList = loadRegister(repoPath(config.registerFile));
  const registerIds = registerList.map((r) => r.id);
  const forbiddenRoots = [paths.exportDir, paths.playbookStateDir];

  const archive = (record) => writeArchive({ archiveDir: paths.archiveDir, record }, { forbiddenRoots });

  async function ask({ question, market, askedAt }) {
    if (!config.enabled) return { status: 'OFF' };
    need(MARKETS.includes(market), 'JD_MARKET_INVALID', String(market));
    const { pack, packSha } = buildFactPack({ askedAt, question, config, paths });
    const decision = determineLevel(pack, actionsCfg);
    const mkt = decision.level === 'A' ? actionsCfg.playbooks[decision.playbook.id].market : market;
    const record = { askedAt, question, market: mkt, factPackSha: packSha, factPack: pack, level: decision, attempts: [], finalStatus: null, finalResponse: null, mechanismRequest: null };
    const finish = (status, extra) => { record.finalStatus = status; archive(record); return { status, ...extra }; };

    if (decision.level === 'REFUSED') {
      const response = assembleResponse({ pack, packSha, level: decision, market: mkt, askedAt, parsed: null, actionsCfg, mechanismRequest: { filed: false, requestId: null } });
      const v = validateResponse(response, { pack, actionsCfg });
      if (!v.ok) throw new JudgmentDeskError('JD_INTERNAL_REFUSAL_INVALID', v.codes.join(','));
      record.finalResponse = response;
      return finish('REFUSED', { response, refusalReason: decision.reason });
    }

    let manualAction = null;
    if (decision.level === 'A') manualAction = composeAction(pack, actionsCfg).action;
    const prompt = buildPrompt({ pack, level: decision.level, manualAction, registerList, question });
    const tiers = [...Array(config.modelAttempts.flash).fill('flash'), ...Array(config.modelAttempts.pro).fill('pro')];
    let parsed = null;
    for (let i = 0; i < tiers.length && !parsed; i++) {
      let res;
      try { res = await gateway.complete({ tier: tiers[i], system: prompt.system, user: prompt.user, taskId: `jd-${packSha.slice(0, 16)}-${i + 1}` }); } catch { res = { ok: false, error: { rq_code: 'JD_GATEWAY_EXCEPTION' } }; }
      if (!res || !res.ok) {
        record.attempts.push({ tier: tiers[i], rawOutput: null, gatewayError: (res && res.error && res.error.rq_code) || 'JD_GATEWAY_FAILED', validation: { ok: false, codes: ['GATEWAY_FAILED'] } });
        return finish('GATEWAY_FAILED', { error: (res && res.error) || null });
      }
      const raw = scrub(res.text);
      const v = validateModelOutput(raw, { pack, level: decision.level, registerIds });
      record.attempts.push({ tier: tiers[i], rawOutput: raw, validation: { ok: v.ok, codes: v.codes } });
      if (v.ok) parsed = v.value;
    }
    if (!parsed) return finish('VALIDATION_FAILED', { message: VALIDATION_FAILED_TEXT });

    let mechanismRequest = { filed: false, requestId: null };
    if (decision.level === 'B') {
      const row = buildRequestRow({ pack, packSha, parsed, askedAt, question });
      const f = fileMechanismRequest({ archiveDir: paths.archiveDir, row, askedAt, windowDays: config.dedup.windowDays });
      mechanismRequest = { filed: f.filed, requestId: f.requestId };
      record.mechanismRequest = { ...f, row };
    }
    const response = assembleResponse({ pack, packSha, level: decision, market: mkt, askedAt, parsed, actionsCfg, mechanismRequest });
    const fin = validateResponse(response, { pack, actionsCfg });
    if (!fin.ok) { record.attempts.push({ tier: 'final', rawOutput: null, validation: { ok: false, codes: fin.codes } }); return finish('VALIDATION_FAILED', { message: VALIDATION_FAILED_TEXT }); }
    record.finalResponse = response;
    return finish('ANSWERED', { response });
  }

  /**
   * M2 / M3 readings (POSITION_MGMT_LAYER_V1 FREEZE_1 P3). Program-composed from exported class E facts: no model, no computation, no write
   * besides the same per-ask archive. Off unless BOTH the desk switch and the posmgmt switch are on.
   */
  const posmgmtOn = () => config.enabled && posmgmt && posmgmt.enabled;
  async function askPosition({ kind, ref, market, askedAt }) {
    if (!posmgmtOn()) return { status: 'OFF' };
    need(['M2', 'M3'].includes(kind), 'JD_POSMGMT_KIND_INVALID', String(kind));
    need(MARKETS.includes(market), 'JD_MARKET_INVALID', String(market));
    need(typeof ref === 'string' && ref.trim() !== '' && ref.length <= 100, 'JD_POSMGMT_REF_INVALID');
    const question = `POSMGMT_${kind} ${ref}`;
    const { pack, packSha } = buildFactPack({ askedAt, question, config, paths });
    const record = { askedAt, question, market, factPackSha: packSha, factPack: pack, level: { level: 'POSMGMT', kind }, attempts: [], finalStatus: null, finalResponse: null, mechanismRequest: null };
    const finish = (status, extra) => { record.finalStatus = status; archive(record); return { status, ...extra }; };
    const composed = composePosmgmtAnswer({ pack, packSha, kind, ref, market, askedAt });
    if (!composed.ok) return finish('NO_READING', { response: null, reason: composed.reason, missing: pack.missing });
    const v = validatePosmgmtResponse(composed.response, { pack });
    if (!v.ok) { record.attempts.push({ tier: 'final', rawOutput: null, validation: { ok: false, codes: v.codes } }); return finish('VALIDATION_FAILED', { message: VALIDATION_FAILED_TEXT }); }
    record.finalResponse = composed.response;
    return finish('ANSWERED', { response: composed.response });
  }

  /** The re-check triggers of ruling 2: the exported manual-record count (a read-only fact from the smartflow E6 manual ledger) against 20 T / 10 roll. */
  async function askRecheckTriggers({ market, askedAt }) {
    if (!posmgmtOn()) return { status: 'OFF' };
    need(MARKETS.includes(market), 'JD_MARKET_INVALID', String(market));
    const question = 'POSMGMT_RECHECK_TRIGGERS';
    const { pack, packSha } = buildFactPack({ askedAt, question, config, paths });
    const record = { askedAt, question, market, factPackSha: packSha, factPack: pack, level: { level: 'POSMGMT', kind: 'RECHECK' }, attempts: [], finalStatus: null, finalResponse: null, mechanismRequest: null };
    const t = composeTriggers({ pack, thresholds: posmgmt.recheckThresholds });
    record.finalStatus = t ? 'ANSWERED' : 'NO_READING'; record.finalResponse = t;
    archive(record);
    return t ? { status: 'ANSWERED', factPackSha: packSha, factId: t.factId, triggers: t.triggers } : { status: 'NO_READING', factPackSha: packSha, missing: pack.missing };
  }

  return { ask, askPosition, askRecheckTriggers, config, actionsCfg };
}

module.exports = { createDesk };
