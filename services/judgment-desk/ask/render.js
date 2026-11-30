'use strict';
/**
 * Program-rendered text (AGENT_SPEC FREEZE_1 sections 2 (6), 3, 4). Every fixed reply, the 「数据缺失：…」 line, the fact table and the
 * program-only answers (verdict quote, trial list, data inventory) come from here. The model never writes any of this.
 */
const R1_PREFIX = '这个问题我现在不能回答。';
const r1Text = (offer) => `${R1_PREFIX}系统规定 AI 不预测涨跌；「后续走势」只能由程序用历史数据统计（样本数、置信区间、随机入场对比、样本外检验），这个统计程序还没建，用「概率」作答也还需要你签字（签字页 P14，12-04 签字）。我现在能给你：${offer}。`;
const R1_LOOKUP_POINTER = '可以问它的封存结论。';
const R1_NOTHING = '暂无可用读数';
const R7_TEXT = '美股 / 加密暂未接入，计划 12-05 之后';
const GENERAL_TEXT = '我能回答这几类问题：当前 A 股市场状态与仓位档位；某只股票当前的 K 线形态（给 6 位代码）；某个研究为什么做 / 不做 / 暂停（给研究编号，例如 R-STK-1）；测过哪些试验；有哪些数据；交易手册的应对。我不预测涨跌，也不给概率。';
const NEED_CODE_TEXT = '没认出这只股票，请给出 6 位代码（例如 600519）。';
const MISSING_PREFIX = '缺这些输入';
const PATTERN_FOOTER = '形态是研究读数，不是买卖信号；历史表现统计暂不提供（原因见下）';
const PATTERN_REASON = '原因：系统规定 AI 不预测涨跌；历史频率统计程序还没建，用「概率」作答需要签字页 P14。';
const INVENTORY_HEADING = '数据资产登记未建：按数据段与研究总表列出';
const DO_RUN_STATE_NOTE = '「做」是封存结论，不是运行状态；运行状态见研究总表同一行或账簿，不在这条结论里。';
const VALIDATION_FAILED_TEXT = '回答未通过校验';
const GATEWAY_FAILED_TEXT = '模型暂不可用，下面是程序列出的相关读数。';
const PLAYBOOK_UNAVAILABLE_TEXT = '交易手册应对未接入这个入口。';
const rateLimitedText = (n) => `提问太频繁：每小时最多 ${n} 个问题，请稍后再问。`;

const LABEL = Object.freeze({ B: '市场状态数据', D: '规则文本', T: '形态数据', RC_VERDICT: '封存结论数据', RC_TRIAL: '试验登记数据', RC_INVENTORY: '数据段与研究总表' });

const show = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

/** The 「数据缺失：…」 line, appended by the program from pack.missing (one entry per class or fact), or '' when nothing is missing. */
function missingLine(pack) {
  if (!pack.missing.length) return '';
  const parts = pack.missing.map((m) => { const i = m.indexOf(':'); const c = m.slice(0, i); return `${LABEL[c] || c}（${m.slice(i + 1)}）`; });
  return `数据缺失：${[...new Set(parts)].join('；')}`;
}

const STATE_FIELD_LABEL = Object.freeze({ regimeState: '风险状态', timingTier: '择时档位', v5State: 'V5 市场状态', riskScaleK: '仓位系数 k' });
/** MARKET_STATE_CN: the fields the LATEST session in the pack lacks, each with the export's reason code; '' when none. Never filled from another day. */
function stateMissingLine(pack) {
  const s = pack.facts.filter((f) => f.name === 'market_state_cn_session' && f.status === 'OK').sort((a, b) => (a.value.businessDate < b.value.businessDate ? -1 : 1)).pop();
  if (!s || !s.value.nullReasons) return '';
  const parts = Object.keys(STATE_FIELD_LABEL).filter((k) => s.value.nullReasons[k]).map((k) => `${s.value.businessDate} 的${STATE_FIELD_LABEL[k]}（${s.value.nullReasons[k]}）`);
  return parts.length ? `数据缺失：${parts.join('；')}` : '';
}

const factLine = (f) => `- [${f.factId}] ${f.name}：${show(f.value)}（${f.source.file}，截至 ${f.asOf}）`;
/** The program-rendered list of usable system facts (degraded paths). */
function factList(pack) { return pack.facts.filter((f) => f.class !== 'OWNER' && f.status === 'OK').map(factLine).join('\n'); }

/** id, source file, sha, asOf of each fact the answer cites (or of all usable facts when ids is null). */
function factTable(pack, ids = null) {
  return pack.facts.filter((f) => f.class !== 'OWNER' && (ids ? ids.includes(f.factId) : f.status === 'OK')).map((f) => ({ factId: f.factId, file: f.source.file, sha256: f.source.sha256, asOf: f.asOf }));
}

function renderVerdicts(pack) {
  const lines = []; let doSeen = false;
  for (const f of pack.facts.filter((x) => x.name === 'sealed_verdict')) {
    const v = f.value;
    lines.push(`- ${v.entry_id}：「${v.decision}」，封存于 ${v.sealed_on}，结论文件 sha256 ${v.file_sha256}，锁 ${v.lock_hash}${v.supersede_reason ? `，替代原因：${v.supersede_reason}` : ''} [${f.factId}]`);
    if (v.decision === '做') doSeen = true;
  }
  for (const f of pack.facts.filter((x) => x.name === 'master_row')) {
    const v = f.value;
    lines.push(`- 研究总表 ${v.id}（${v.market}）：状态「${v.status}」，结论「${v.verdict || '无'}」，强度「${v.strength || '无'}」，用途「${v.use || '无'}」；问题：${v.q} [${f.factId}]`);
  }
  if (doSeen) lines.push(DO_RUN_STATE_NOTE);
  return lines.join('\n');
}

function renderTrials(pack) {
  const c = pack.classes.RC_TRIAL;
  const head = c.rows > c.listed ? `共 ${c.rows} 条，列出前 ${c.listed} 条：` : `共 ${c.rows} 条：`;
  const lines = [];
  if (c.keyword && !c.keyword.matched) lines.push(`机制登记表里没有标题含「${c.keyword.word}」的机制，下面按全部试验列出。`);
  lines.push(head);
  for (const f of pack.facts.filter((x) => x.name === 'mechanism')) lines.push(`机制 ${f.value.mechanism_id}：${f.value.title_zh} [${f.factId}]`);
  for (const f of pack.facts.filter((x) => x.name === 'trial')) {
    const v = f.value;
    lines.push(`- ${v.trial_id}｜机制 ${v.shared_mechanism || '未登记'}｜${String(v.registered_at || '').slice(0, 10)}｜${v.row_kind}/${v.role}｜结论 ${v.study_verdict || '无'}｜${v.study_ref || '无'} [${f.factId}]`);
  }
  return lines.join('\n');
}

function renderInventory(pack) {
  const lines = [INVENTORY_HEADING];
  for (const f of pack.facts.filter((x) => x.name === 'data_segment')) {
    const v = f.value;
    lines.push(`- 数据段 ${v.mark_id}｜${v.family_id}｜${v.market}｜${v.from}→${v.to}｜${v.label} [${f.factId}]`);
  }
  for (const f of pack.facts.filter((x) => x.name === 'master_row')) {
    const v = f.value;
    const miss = Array.isArray(v.missing) ? v.missing.join('、') : (v.missing || '');
    lines.push(`- 研究总表 ${v.id}｜${v.market}｜${v.status}｜缺：${miss || '无'}｜${v.q} [${f.factId}]`);
  }
  return lines.join('\n');
}

module.exports = {
  R1_PREFIX, r1Text, R1_LOOKUP_POINTER, R1_NOTHING, R7_TEXT, GENERAL_TEXT, NEED_CODE_TEXT, MISSING_PREFIX, PATTERN_FOOTER, PATTERN_REASON, INVENTORY_HEADING,
  DO_RUN_STATE_NOTE, VALIDATION_FAILED_TEXT, GATEWAY_FAILED_TEXT, PLAYBOOK_UNAVAILABLE_TEXT, rateLimitedText, LABEL, missingLine, stateMissingLine, factList, factTable,
  renderVerdicts, renderTrials, renderInventory,
};
