'use strict';

/**
 * MINING_VALIDATION_SELECTION_V2（协调会话裁定 LOOP_1130 F2，RULING_LOOP_1130.md sha256 3b1d44af…，冻结于合并时）。V1 原样保留给已开的轮；V2 只用于合并之后开的轮。
 * 目的：只把「彼此不同、扣费后还成立」的候选送去留出段。多重检验的折扣（DSR、PBO）仍只在 G-MINE（8a36e15b），这里不重复。
 *   数据：只有前推验证折（selector.assertValidationPanel 已拒绝其他段）；不读留出段、不读检验段。
 *   候选被选中，需同时满足：
 *     1  V1 的条件（全折 IC 均值 > 0、正折 ≥ 4、挖掘段分数 > 0），保留；
 *     2  扣费后的多空差在 ≥ 4 / 6 折为正：不重叠的 5 日调仓，前 20% 做多、后 20% 做空，等权；
 *        成本不在这里另写：同一个 holdout-scoring.longOnly（G-MINE 第 6 项的佣金 + 滑点 + 卖出印花税 + 涨跌停规则，数值来自 cost-gate 的 CN_A 下限），
 *        多头腿用因子值、空头腿用因子值取负（同一套成本与涨跌停规则，按实现的换手收费）；
 *     3  家族去重：逐日因子值的 |Spearman| 在验证期内取均值（先逐日算横截面 Spearman，再取均值，再取绝对值），≥ 0.80 单连接聚类；
 *        每簇留扣费后均值最高者（并列取编号小的），其余记 NOT_SELECTED_DUPLICATE_OF:<编号>；
 *     4  每轮最多 20 个，按扣费后均值排序，其余记 NOT_SELECTED_CAP。
 *   规则作为数据写进清单；每条新的选择记录带规则的 sha256。
 */
const crypto = require('crypto');
const segs = require('../segments');
const scoring = require('../scoring');
const selector = require('./selector');
const holdoutScoring = require('./holdout-scoring');

const SCHEMA = 'MINING_VALIDATION_SELECTION_V2';
const RULING_SHA256 = '3b1d44afd19ea01f3a159716b10984142f874fdba1cbf43ccbaa396616544fcb';

const RULE_V2 = Object.freeze({
  schema: SCHEMA, state: 'FROZEN', ruling: 'LOOP_1130_F2', ruling_sha256: RULING_SHA256, ic: selector.RULE.ic,
  folds: selector.RULE.folds,
  mean_ic_gt: 0, positive_folds_min: 4, mining_score_gt: 0,
  net_of_cost: Object.freeze({
    positive_folds_min: 4, horizon_days: 5, legs: 'TOP20_LONG_BOTTOM20_SHORT_EQUAL_WEIGHT',
    cost_basis: 'holdout-scoring.NET.cost (G-MINE item 6; CN_A floors of cost-gate; stamp duty on sells)',
    cost_registry: Object.freeze({ contract: 'PAPER_TRADING_COST_MODEL_V1', revision: 2, sha256_prefix: '44cdebd5' }),
  }),
  dedup: Object.freeze({ method: 'SINGLE_LINKAGE_ABS_MEAN_DAILY_SPEARMAN', rho_min: 0.8, keep: 'HIGHEST_NET_OF_COST_MEAN' }),
  cap: 20,
});

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ruleSha = (rule) => crypto.createHash('sha256').update(JSON.stringify(rule)).digest('hex');
const isV2 = (rule) => isObj(rule) && rule.schema === SCHEMA;

/** 清单里 V2 规则的额外字段检查（V1 的字段由 mining-rounds 的 checkSelectionRule 查）。返回 true / false。 */
function extraFieldsValid(rule) {
  const n = rule.net_of_cost; const d = rule.dedup;
  return isObj(n) && Number.isInteger(n.positive_folds_min) && n.positive_folds_min >= 1 && n.positive_folds_min <= rule.folds.length && Number.isInteger(n.horizon_days) && n.horizon_days >= 1
    && isObj(d) && isNum(d.rho_min) && d.rho_min > 0 && d.rho_min <= 1 && Number.isInteger(rule.cap) && rule.cap >= 1;
}

/**
 * 一个候选在验证折上扣费后的多空差（只读验证面板）。
 * @returns {{fold_net: Array<{fold, periods, net_mean}>, net_mean: number|null, periods: number, positive_folds: number, limit_events: {long, short}}}
 */
function netLongShort(values, panel, days, rule) {
  selector.assertValidationPanel(panel);
  const H = rule.net_of_cost.horizon_days;
  const L = holdoutScoring.longOnly(values, panel, H, days);
  const S = holdoutScoring.longOnly(values.map((row) => row.map((v) => (isNum(v) ? -v : v))), panel, H, days);
  const short = new Map(S.periods.map((p) => [p.t, p]));
  const spread = L.periods.filter((p) => short.has(p.t)).map((p) => ({ t: p.t, net: p.gross - p.cost - (short.get(p.t).gross + short.get(p.t).cost) }));
  const fold_net = rule.folds.map((f) => {
    const xs = spread.filter((p) => panel.dates[p.t] >= f.from && panel.dates[p.t] <= f.to).map((p) => p.net);
    return { fold: f.fold, from: f.from, to: f.to, periods: xs.length, net_mean: xs.length ? scoring.meanFinite(xs) : null };
  });
  return { fold_net, net_mean: spread.length ? scoring.meanFinite(spread.map((p) => p.net)) : null, periods: spread.length,
    positive_folds: fold_net.filter((f) => isNum(f.net_mean) && f.net_mean > 0).length, limit_events: { long: L.events, short: S.events } };
}

/** 每对候选在验证期内逐日横截面 Spearman 的均值（矩阵，对角为 1；没有可比的日子为 null）。valueSets[k][t][j]，days = 验证期的日下标。 */
function meanDailySpearman(valueSets, panel, days) {
  const K = valueSets.length;
  const sum = Array.from({ length: K }, () => new Array(K).fill(0)); const cnt = Array.from({ length: K }, () => new Array(K).fill(0));
  for (const t of days) {
    const mask = panel.universe[t];
    const idx = valueSets.map((vs) => { const r = []; for (let j = 0; j < vs[t].length; j += 1) if (mask[j] && isNum(vs[t][j])) r.push(j); return r; });
    const sameAsFirst = idx.map((a) => a.length === idx[0].length && a.every((j, i) => j === idx[0][i]));
    const z = valueSets.map((vs, k) => {
      if (!sameAsFirst[k] || idx[0].length < scoring.MIN_NAMES) return null;
      const r = scoring.internals.averageRanks(idx[k].map((j) => vs[t][j])); const n = r.length;
      const m = r.reduce((a, b) => a + b, 0) / n; const c = r.map((x) => x - m); const norm = Math.sqrt(c.reduce((a, b) => a + b * b, 0));
      return norm > 0 ? c.map((x) => x / norm) : null;
    });
    for (let a = 0; a < K; a += 1) {
      for (let b = a + 1; b < K; b += 1) {
        let rho;
        if (z[a] && z[b]) { rho = 0; for (let i = 0; i < z[a].length; i += 1) rho += z[a][i] * z[b][i]; } else rho = scoring.rankIcOfDay(valueSets[a][t], valueSets[b][t], mask); // 名字集不同：精确地在交集上算
        if (isNum(rho)) { sum[a][b] += rho; cnt[a][b] += 1; }
      }
    }
  }
  return sum.map((row, a) => row.map((s, b) => (a === b ? 1 : (() => { const [i, j] = a < b ? [a, b] : [b, a]; return cnt[i][j] ? sum[i][j] / cnt[i][j] : null; })())));
}

/**
 * 纯决策（没有 I/O）：入参是每个候选的 V1 判定、扣费统计，和（只对过了前两条的）候选两两的均值 Spearman。
 * cands: [{ candidate_id, v1_pass, net: {net_mean, positive_folds} }]；rho(a, b) → 均值 Spearman 或 null。
 * @returns {Map<string, string>} 候选编号 → 'SELECTED' | 'NOT_SELECTED_V1_CONDITIONS' | 'NOT_SELECTED_NET_OF_COST' | 'NOT_SELECTED_DUPLICATE_OF:<id>' | 'NOT_SELECTED_CAP'
 */
function decide(cands, rho, rule = RULE_V2) {
  const status = new Map();
  const survivors = [];
  for (const c of cands) {
    if (!c.v1_pass) status.set(c.candidate_id, 'NOT_SELECTED_V1_CONDITIONS');
    else if (!(isNum(c.net.net_mean) && c.net.positive_folds >= rule.net_of_cost.positive_folds_min)) status.set(c.candidate_id, 'NOT_SELECTED_NET_OF_COST');
    else survivors.push(c);
  }
  const best = (a, b) => (b.net.net_mean - a.net.net_mean) || (a.candidate_id < b.candidate_id ? -1 : 1);
  survivors.sort(best);
  const parent = survivors.map((_, i) => i); const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let a = 0; a < survivors.length; a += 1) {
    for (let b = a + 1; b < survivors.length; b += 1) {
      const r = rho(survivors[a].candidate_id, survivors[b].candidate_id);
      if (isNum(r) && Math.abs(r) >= rule.dedup.rho_min) { const x = find(a); const y = find(b); if (x !== y) parent[Math.max(x, y)] = Math.min(x, y); } // 单连接；根 = 排序最靠前（扣费后均值最高）的成员
    }
  }
  const keepers = [];
  survivors.forEach((c, i) => { const r = find(i); if (r === i) keepers.push(c); else status.set(c.candidate_id, `NOT_SELECTED_DUPLICATE_OF:${survivors[r].candidate_id}`); });
  keepers.forEach((c, i) => status.set(c.candidate_id, i < rule.cap ? 'SELECTED' : 'NOT_SELECTED_CAP'));
  return status;
}

const countBy = (status) => {
  const v = [...status.values()]; const has = (p) => v.filter((s) => s.startsWith(p)).length;
  const sel = has('SELECTED'); const dup = has('NOT_SELECTED_DUPLICATE_OF'); const cap = has('NOT_SELECTED_CAP'); const net = has('NOT_SELECTED_NET_OF_COST');
  return { evaluated: v.length, pass_v1_conditions: v.length - has('NOT_SELECTED_V1_CONDITIONS'), pass_net_of_cost: sel + dup + cap, after_dedup: sel + cap, selected: sel,
    rejected_net_of_cost: net, rejected_duplicate: dup, rejected_cap: cap };
};

/**
 * 一轮的 V2 选择（纯计算）。cands: [{ candidate_id, v1_pass, values, net }]（values 只对过了前两条的需要）。panel 是验证面板；days = 验证期日下标。
 * 返回 { status: Map, rho: [{a, b, rho}]（过了前两条的候选两两）, counts }。
 */
function select(cands, panel, days, rule = RULE_V2) {
  selector.assertValidationPanel(panel);
  const first = days.length ? days[0] : null;
  need(first === null || panel.dates[first] >= segs.SEGMENTS.VALIDATION.from, 'V2_DAYS_BEFORE_VALIDATION');
  const alive = cands.filter((c) => c.v1_pass && isNum(c.net.net_mean) && c.net.positive_folds >= rule.net_of_cost.positive_folds_min).sort((a, b) => (a.candidate_id < b.candidate_id ? -1 : 1));
  const M = alive.length > 1 ? meanDailySpearman(alive.map((c) => c.values), panel, days) : [[1]];
  const at = new Map(alive.map((c, i) => [c.candidate_id, i]));
  const rho = (a, b) => M[at.get(a)][at.get(b)];
  const status = decide(cands, rho, rule);
  const pairs = []; for (let a = 0; a < alive.length; a += 1) for (let b = a + 1; b < alive.length; b += 1) pairs.push({ a: alive[a].candidate_id, b: alive[b].candidate_id, rho: M[a][b] });
  return { status, pairs, counts: countBy(status) };
}
function need(c, code) { if (!c) throw new selector.SelectorError(`MINE_SELECT_${code}`); }

/**
 * 可交易性审计（只报告，不门控任何东西；第一个 V2 轮打分之前对低换手 / 低波动一族跑一次，只用验证折）：
 * 对每个候选，在验证期每个调仓日重建多、空两腿的目标名字，数：当天 ST、全日停牌（没有开盘价）、开盘封涨停、开盘封跌停各占腿的多少，
 * 以及打分器（holdout-scoring.longOnly）实际挡掉的事件数。股票池本身在决策日已剔除 ST 与全日停牌；封板只由 longOnly 的买不进 / 卖不出处理。
 * 空头腿在 longOnly 里按取负的因子值走同一套规则（买不进涨停 = 照镜像近似），审计里分别报告空头腿的封跌停，让协调会话看到近似的大小。
 */
function tradabilityAudit(values, panel, days, rule = RULE_V2) {
  selector.assertValidationPanel(panel);
  const H = rule.net_of_cost.horizon_days; const L = panel.labels; const ex = L.exec_open; const limits = require('../price-limits');
  const quote = (t, j) => ({ open: L.open_raw[t][j], prevClose: L.prev_close_raw[t][j], pct: limits.bandOf({ board: panel.board[j], st: panel.st[t][j], date: panel.dates[t] }).pct });
  const tot = { rebalance_days: 0, long_names: 0, short_names: 0, st: 0, no_open: 0, long_open_limit_up: 0, short_open_limit_down: 0, long_open_limit_down: 0, short_open_limit_up: 0 };
  days.filter((_, k) => k % H === 0).forEach((t) => {
    if (t + H >= panel.dates.length) return;
    const pool = []; for (let j = 0; j < panel.codes.length; j += 1) if (panel.universe[t][j] && ex[t][j] > 0 && isNum(values[t][j])) pool.push(j);
    if (pool.length < scoring.MIN_NAMES) return;
    pool.sort((a, b) => values[t][b] - values[t][a] || a - b);
    const n = Math.max(1, Math.floor(holdoutScoring.NET.top_fraction * pool.length)); tot.rebalance_days += 1;
    const leg = (names, side) => names.forEach((j) => {
      tot[`${side}_names`] += 1; if (panel.st[t][j]) tot.st += 1; if (!(ex[t][j] > 0)) tot.no_open += 1;
      const q = quote(t, j); const o = q.open; const lim = limits.limitPrices(q.prevClose, q.pct);
      if (isNum(o) && o > 0) { if (o >= lim.up - limits.AT_LIMIT_EPS) tot[`${side}_open_limit_up`] += 1; if (o <= lim.down + limits.AT_LIMIT_EPS) tot[`${side}_open_limit_down`] += 1; }
    });
    leg(pool.slice(0, n), 'long'); leg(pool.slice(-n), 'short');
  });
  const book = { long: holdoutScoring.longOnly(values, panel, H, days).events, short: holdoutScoring.longOnly(values.map((r) => r.map((v) => (isNum(v) ? -v : v))), panel, H, days).events };
  return { schema: 'MINING_TRADABILITY_AUDIT_V1', gating: false, horizon_days: H, legs: tot, scorer_blocked_events: book,
    findings: { st_in_legs: tot.st, suspended_at_open_in_legs: tot.no_open, long_leg_limit_up_names_blocked_by_scorer: book.long.entry_blocked_limit_up,
      short_leg_limit_down_names_seen: tot.short_open_limit_down } };
}

module.exports = { SCHEMA, RULING_SHA256, RULE_V2, ruleSha, isV2, extraFieldsValid, netLongShort, meanDailySpearman, decide, select, countBy, tradabilityAudit };
