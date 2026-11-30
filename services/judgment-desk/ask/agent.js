'use strict';
/**
 * The M15 ask agent, minimal build (AGENT_SPEC FREEZE_1 body f6f50d00, section 2). One question in, one Chinese answer out, read-only.
 *   (0) forecast detector -> FORECAST_REFUSED, fixed text, 0 model calls      (route(), forecast.js)
 *   (1) router -> class + entity; US / crypto -> fixed reply; unknown name -> ask for the code; PLAYBOOK -> the existing desk.ask() unchanged
 *   (2) fact pack (program); every needed class MISSING -> fixed reply; VERDICT (one row) / TRIAL / DATA_INVENTORY rendered by the program alone
 *   (3) prompt  (4) model through the gateway, flash x N then pro x M  (5) validator chain, retry with the codes as the hint
 *   (6) render: answer + program-appended 「数据缺失：…」 + fact table   (7) archive every ask, refusals and failures included
 * The program decides; the model only phrases. Default OFF: with askEnabled false nothing is read, called or written.
 * The only writes are archive records under <JD_ARCHIVE_DIR>/ask/<factPackSha>/ through the shared archive writer.
 */
const path = require('path');
const { ISO8, need, isText, scrub } = require('../common');
const { checkEnv } = require('../guard');
const { writeArchive } = require('../archive');
const { validateAskConfig } = require('./config');
const { route } = require('./router');
const { buildAskPack, readNames } = require('./pack');
const { buildAskPrompt } = require('./prompt');
const { validateAnswer } = require('./validator');
const { createSessionStore } = require('./session');
const R = require('./render');

const NEEDS = Object.freeze({ MARKET_STATE: ['B', 'D'], STOCK_PATTERN: ['B', 'T'], VERDICT_LOOKUP: ['RC_VERDICT'], TRIAL_LOOKUP: ['RC_TRIAL'], DATA_INVENTORY: ['RC_INVENTORY'] });
/** The classes whose absence leaves nothing to answer from (D, the rule texts, only shapes wording). */
const PRIMARY = Object.freeze({ MARKET_STATE: ['B'], STOCK_PATTERN: ['B', 'T'], VERDICT_LOOKUP: ['RC_VERDICT'], TRIAL_LOOKUP: ['RC_TRIAL'], DATA_INVENTORY: ['RC_INVENTORY'] });
const usable = (pack, c) => pack.classes[c] && (pack.classes[c].status === 'OK' || pack.classes[c].status === 'PARTIAL');
const HOUR_MS = 3600 * 1000;
const NOT_CALLED = new Set(['JD_TIER_NOT_ADMITTED', 'JD_TIER_UNAVAILABLE']);

/**
 * @param {{config: object, paths: {exportDir, playbookStateDir, archiveDir}, model: {complete: Function}, env: object, desk?: {ask: Function}|null}} args
 *   env is checked here too, so an agent cannot be built in a process that carries a DB account, an exchange key or a model key.
 */
function createAgent({ config, paths, model, env, desk = null, session = createSessionStore() }) {
  need(env && typeof env === 'object', 'JD_ENV_REQUIRED');
  checkEnv(env);
  validateAskConfig(config);
  const archiveDir = path.join(paths.archiveDir, 'ask');
  const forbiddenRoots = [paths.exportDir, paths.playbookStateDir];
  const recent = []; // askedAt ms of accepted asks in the last hour (R8)

  async function ask({ sessionId, question, askedAt }) {
    if (!config.askEnabled) return { status: 'OFF' };
    need(isText(sessionId) && sessionId.length <= 100, 'ASK_SESSION_INVALID');
    need(ISO8.test(askedAt || ''), 'ASK_ASKED_AT_INVALID', String(askedAt));
    need(isText(question) && question.length <= 2000, 'ASK_QUESTION_INVALID');
    const nowMs = Date.parse(askedAt);

    const finish = ({ status, cls, entity, text, built, attempts = [], cited = null, extra = {} }) => {
      const { pack, packSha } = built;
      const response = { schema: 'ASK_RESPONSE_V1', askedAt, sessionId, class: cls, entity, status, text, missing: [...pack.missing], facts: R.factTable(pack, cited), factPackSha: packSha, modelCalls: attempts.filter((a) => a.called).length, ...extra };
      writeArchive({ archiveDir, record: { schema: 'ASK_ARCHIVE_V1', askedAt, sessionId, question, class: cls, entity, factPackSha: packSha, factPack: pack, attempts, finalStatus: status, finalResponse: response } }, { forbiddenRoots });
      session.remember(sessionId, { q: question, cls, entity }, nowMs);
      return response;
    };
    const packFor = (needs, entity, researchIds = []) => buildAskPack({ askedAt, question, needs, entity, researchIds, config, exportDir: paths.exportDir });

    // R8 rate limit, before anything is read
    while (recent.length && nowMs - recent[0] >= HOUR_MS) recent.shift();
    if (recent.length >= config.rateLimitPerHour) return finish({ status: 'RATE_LIMITED', cls: 'RATE_LIMITED', entity: null, text: R.rateLimitedText(config.rateLimitPerHour), built: packFor([], null) });
    recent.push(nowMs);

    const names = readNames(paths.exportDir, config.sources.N);
    const r = route(question, { names, sessionEntity: session.entityOf(sessionId, nowMs) });
    const { cls, entity, researchIds } = r;

    if (cls === 'FORECAST_REFUSED') {
      const built = packFor(['B', 'T', 'RC_VERDICT'], entity);
      const offer = [];
      if (entity && usable(built.pack, 'T')) offer.push(`${entity.tsCode} 的当前形态`);
      if (usable(built.pack, 'B')) offer.push('当前市场状态');
      if (usable(built.pack, 'RC_VERDICT')) offer.push('相关策略的封存结论');
      let text = R.r1Text(offer.length ? offer.join('、') : R.R1_NOTHING);
      if (researchIds.length) text += `\n${R.R1_LOOKUP_POINTER}`;
      return finish({ status: 'REFUSED', cls, entity, text, built, cited: [], extra: { forecastTerms: r.forecastTerms } }); // the pack only decides the offer list; no fact is quoted
    }
    if (cls === 'NOT_YET') return finish({ status: 'NOT_YET', cls, entity: null, text: R.R7_TEXT, built: packFor([], null), extra: { market: r.market } });
    if (cls === 'NEED_CODE') return finish({ status: 'NEED_CODE', cls, entity: null, text: R.NEED_CODE_TEXT, built: packFor([], null) });
    if (cls === 'GENERAL') return finish({ status: 'GENERAL', cls, entity, text: R.GENERAL_TEXT, built: packFor([], null) });
    if (cls === 'PLAYBOOK') {
      const built = packFor([], null);
      if (!desk) return finish({ status: 'PLAYBOOK_UNAVAILABLE', cls, entity, text: R.PLAYBOOK_UNAVAILABLE_TEXT, built });
      const deskResult = await desk.ask({ question, market: 'CN', askedAt }); // the existing judgment desk, unchanged; it archives its own record
      const deskSha = deskResult && deskResult.response ? deskResult.response.factPackSha : null;
      return finish({ status: 'PLAYBOOK', cls, entity, text: null, built, extra: { desk: deskResult, deskFactPackSha: deskSha } });
    }

    const built = packFor(NEEDS[cls], entity, researchIds);
    const { pack, packSha } = built;
    const ml = R.missingLine(pack);
    if (!PRIMARY[cls].some((c) => usable(pack, c))) {
      const parts = ml.replace(/^数据缺失：/, '');
      return finish({ status: 'MISSING_INPUTS', cls, entity, text: `${R.MISSING_PREFIX}：${parts}。现在不能回答这个问题。`, built });
    }
    const sl = cls === 'MARKET_STATE' ? R.stateMissingLine(pack) : ''; // the latest session's null fields, with their reasons
    const withMissing = (t) => [t, ml, sl].filter(Boolean).join('\n');

    // program-only answers (V5's "deterministic intent" idea): 0 model calls
    if (cls === 'DATA_INVENTORY') return finish({ status: 'PROGRAM_ANSWER', cls, entity, text: withMissing(R.renderInventory(pack)), built });
    if (cls === 'TRIAL_LOOKUP') return finish({ status: 'PROGRAM_ANSWER', cls, entity, text: withMissing(R.renderTrials(pack)), built });
    if (cls === 'VERDICT_LOOKUP') {
      const n = pack.facts.filter((f) => f.name === 'sealed_verdict' || f.name === 'master_row').length;
      if (!(/为什么|原因|理由/.test(question) && n >= 2)) return finish({ status: 'PROGRAM_ANSWER', cls, entity, text: withMissing(R.renderVerdicts(pack)), built });
    }

    // the model phrases cited facts; the validator decides
    const tiers = [...Array(config.modelAttempts.flash).fill('flash'), ...Array(config.modelAttempts.pro).fill('pro')];
    const attempts = []; let answer = null; let hint = [];
    for (let i = 0; i < tiers.length && !answer; i++) {
      const p = buildAskPrompt({ cls, question, pack, hintCodes: hint });
      let res;
      try { res = await model.complete({ tier: tiers[i], system: p.system, user: p.user, taskId: `ask-${packSha.slice(0, 16)}-${i + 1}` }); } catch { res = { ok: false, error: { rq_code: 'JD_GATEWAY_EXCEPTION' } }; }
      const code = res && !res.ok ? ((res.error && res.error.rq_code) || 'JD_GATEWAY_FAILED') : null;
      if (code === 'TRUNCATED') { attempts.push({ tier: tiers[i], called: true, rawOutput: null, usage: res.usage || null, validation: { ok: false, codes: ['TRUNCATED'] } }); hint = ['TRUNCATED']; continue; }
      if (code) {
        attempts.push({ tier: tiers[i], called: !NOT_CALLED.has(code), rawOutput: null, gatewayError: code, usage: (res && res.usage) || null, validation: { ok: false, codes: ['GATEWAY_FAILED'] } });
        return finish({ status: 'GATEWAY_FAILED', cls, entity, text: withMissing(`${R.GATEWAY_FAILED_TEXT}\n${R.factList(pack)}`), built, attempts });
      }
      const raw = scrub(res.text);
      const v = validateAnswer(raw, { pack, cls });
      attempts.push({ tier: tiers[i], called: true, rawOutput: raw, usage: res.usage === undefined ? null : res.usage, finishReason: res.finishReason || null, validation: { ok: v.ok, codes: v.codes } });
      if (v.ok) answer = { text: raw.trim(), cited: v.cited }; else hint = v.codes;
    }
    if (!answer) return finish({ status: 'VALIDATION_FAILED', cls, entity, text: withMissing(`${R.VALIDATION_FAILED_TEXT}\n${R.factList(pack)}`), built, attempts });
    let text = withMissing(answer.text);
    if (cls === 'STOCK_PATTERN') text += `\n${R.PATTERN_FOOTER}\n${R.PATTERN_REASON}`;
    return finish({ status: 'ANSWERED', cls, entity, text, built, attempts, cited: answer.cited });
  }

  return { ask, config };
}

module.exports = { createAgent, CLASS_NEEDS: NEEDS };
