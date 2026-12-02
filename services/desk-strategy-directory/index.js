'use strict';

/**
 * Desk 系统策略目录的只读适配层。
 *
 * 策略范围、角色、生命周期和名称都来自 portfolio-desk 的既有权威模块；
 * 本层只把这些事实与 QRP case 关联起来，不读取账本内容、不重算策略、不写 Desk。
 */
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DESK_ROOT = path.resolve(__dirname, '../../../portfolio-desk');
const SOURCE_PATHS = Object.freeze({
  books: 'src/operation-review.js',
  lifecycle: 'src/panel/read-model.js',
  glossary: 'src/panel/glossary.js',
});

const MARKET_LABELS = Object.freeze({ CN: 'A 股', US: '美股', CRYPTO: '加密' });
const MODE_LABELS = Object.freeze({ PAPER: '模拟运行', SHADOW: '影子观察' });
const LIFECYCLE_LABELS = Object.freeze({
  OPEN: '运行中',
  RUN_OFF: '收尾中（停止新开仓）',
  CLOSED: '已关闭',
  NOT_YET_EFFECTIVE: '尚未生效',
});

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function requireFresh(file) {
  const resolved = require.resolve(file);
  delete require.cache[resolved];
  return require(resolved);
}

// L-F2 D#12（plan-coord 12-02 裁定 (a)）：目录读 HK 已部署的 desk 版本。QRP config 里的钉版文件写着 desk 部署 sha 与部署时间，
// 每次 desk 部署时更新；有钉版就从本地 desk 仓库按那个 sha 读三份权威导出（只读：git ls-tree / git show，不动 desk 的工作树与索引），
// 并披露 sha、部署时间与本地树领先的提交数。钉版文件还不存在时读本地树，写明本地提交，标「不是部署版本」。
const DEFAULT_PIN_FILE = path.resolve(__dirname, '../../config/desk_deployed_pin.v1.json');
const PIN_SCHEMA = 'QRP_DESK_DEPLOYED_PIN_V1';

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
}
function localHead(root) {
  try { return git(root, ['rev-parse', 'HEAD']).trim(); } catch { return null; }
}

function readPin(pinFile) {
  if (!fs.existsSync(pinFile)) return null;
  const pin = JSON.parse(fs.readFileSync(pinFile, 'utf8'));
  if (pin.schema !== PIN_SCHEMA || !/^[0-9a-f]{40}$/.test(String(pin.desk_sha || ''))
    || !Number.isFinite(Date.parse(pin.deployed_at || ''))) throw new Error(`DESK_PIN_INVALID:${pinFile}`);
  return pin;
}

/** 把 desk 仓库在 sha 处的 src/ 写进按 sha 命名的只读缓存目录（同一 sha 内容不变，写过一次就复用）。 */
function materializeAt(root, sha) {
  const dir = path.join(os.tmpdir(), 'qrp-desk-pin', sha);
  const done = path.join(dir, '.complete');
  if (fs.existsSync(done)) return dir;
  let files;
  try { files = git(root, ['ls-tree', '-r', '--name-only', sha, 'src']).split('\n').filter(Boolean); } catch {
    throw new Error(`DESK_PIN_SHA_UNREADABLE:${sha}`);
  }
  for (const rel of files) {
    const out = path.join(dir, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, execFileSync('git', ['-C', root, 'show', `${sha}:${rel}`], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }));
  }
  fs.writeFileSync(done, `${sha}\n`);
  return dir;
}

function deskVersion(root, pin) {
  const head = localHead(root);
  if (!pin) {
    return {
      mode: 'LOCAL_TREE_UNPINNED', deployed_sha: null, deployed_at: null, local_head: head, commit_lag: null,
      label_zh: `本地 desk 代码树（提交 ${head ? head.slice(0, 7) : '未知'}），不是部署版本：QRP 还没有 desk 部署钉版文件`,
    };
  }
  let lag = null;
  if (head && head !== pin.desk_sha) {
    try { lag = Number(git(root, ['rev-list', '--count', `${pin.desk_sha}..${head}`]).trim()); } catch { lag = null; }
  } else if (head) lag = 0;
  return {
    mode: 'DEPLOYED_PIN', deployed_sha: pin.desk_sha, deployed_at: pin.deployed_at, local_head: head, commit_lag: lag,
    label_zh: `HK 已部署 desk 版本 ${pin.desk_sha.slice(0, 7)}（部署于 ${pin.deployed_at}）`
      + (lag ? `；本地 desk 树比部署版本多 ${lag} 个提交，目录按部署版本读` : head && head !== pin.desk_sha ? '；本地 desk 树与部署版本不同（提交差未知）' : ''),
  };
}

function loadSource({
  deskRoot = process.env.QRP_DESK_ROOT || DEFAULT_DESK_ROOT, pinFile = process.env.QRP_DESK_PIN_FILE || DEFAULT_PIN_FILE,
} = {}) {
  const root = path.resolve(deskRoot);
  const pin = readPin(pinFile);
  const version = deskVersion(root, pin);
  const readRoot = pin ? materializeAt(root, pin.desk_sha) : root;
  const files = Object.fromEntries(Object.entries(SOURCE_PATHS).map(([key, relative]) => [key, path.join(readRoot, relative)]));
  for (const file of Object.values(files)) {
    if (!fs.existsSync(file)) throw new Error(`DESK_STRATEGY_SOURCE_MISSING:${file}`);
  }
  // 每次投影都重新读取三个权威导出，避免目录内容已更新而 require cache 与文件 hash 不一致。
  const operation = requireFresh(files.books);
  const lifecycle = requireFresh(files.lifecycle);
  const glossary = requireFresh(files.glossary);
  return {
    books: operation.OPERATION_REVIEW_BOOKS,
    effectiveFrom: lifecycle.EFFECTIVE_FROM,
    closedBooks: lifecycle.CLOSED_BOOKS,
    closedBook: lifecycle.closedBook,
    runOffBook: lifecycle.runOffBook,
    notYetEffective: lifecycle.notYetEffective,
    bookLifecycle: lifecycle.bookLifecycle,
    explain: glossary.explain,
    provenance: {
      root,
      desk_version: version,
      files: Object.entries(files).map(([key, file]) => ({ key, file, sha256: sha256File(file) })),
    },
  };
}

function lifecycleFor(source, strategyRef, role, asOf) {
  if (typeof source.bookLifecycle === 'function') return source.bookLifecycle(null, strategyRef, asOf);
  if (source.notYetEffective?.(strategyRef, asOf)) return { state: 'NOT_YET_EFFECTIVE' };
  if (source.closedBook?.(strategyRef, asOf, [])) return { state: 'CLOSED' };
  if (source.runOffBook?.(strategyRef, asOf, [])) return { state: 'RUN_OFF' };
  return { state: role === 'SHADOW' ? 'OPEN' : 'OPEN' };
}

const DAY_MS = 86400000;
const daysSince = (from, asOf) => {
  const a = Date.parse(asOf || ''); const f = Date.parse(from || '');
  return Number.isFinite(a) && Number.isFinite(f) && a >= f ? Math.floor((a - f) / DAY_MS) : null;
};

/**
 * L-F2 D#13：已关闭的账本写「已关闭」。QRP 读不到 desk 的账本快照（bookLifecycle 收到的 report 是 null），
 * 所以 desk 合同要求的最终快照在 QRP 这边永远「未见」——那是 QRP 看不见，不是 desk 未交接。过了合同交接时点仍未见的，
 * 另给一个超期提示（天数从合同时点算起，不另设阈值）；收尾中的账本同样写明已收尾几天、以 desk 为准。
 */
function handoverFact(lifecycleFact, asOf) {
  if (lifecycleFact.state === 'CLOSED' && lifecycleFact.finalPending) {
    const days = daysSince(lifecycleFact.closesAt, asOf);
    return {
      state: 'FINAL_DELIVERY_NOT_SEEN_BY_QRP', since: lifecycleFact.closesAt || null, overdue_days: days, overdue: days !== null && days > 0,
      marker_zh: `最终交接已过合同时点 ${days === null ? '（天数未知）' : `${days} 天`}，QRP 未见确认（QRP 读不到 desk 快照，以 desk 为准）`,
    };
  }
  if (lifecycleFact.state === 'RUN_OFF') {
    const days = daysSince(lifecycleFact.since, asOf);
    return {
      state: 'RUN_OFF_FINAL_SNAPSHOT_NOT_SEEN_BY_QRP', since: lifecycleFact.since || null, overdue_days: days, overdue: false,
      marker_zh: `收尾已 ${days === null ? '（天数未知）' : `${days} 天`}；desk 是否已凭最终快照关闭，QRP 读不到，以 desk 为准`,
    };
  }
  return null;
}

function researchState(strategyRef, cases) {
  const currentCases = cases.filter((item) => item.strategy_ref === strategyRef);
  const baselineCases = cases.filter((item) => item.baseline?.strategy_ref === strategyRef);
  const links = currentCases.flatMap((item) => item.links || []);
  let code = 'NOT_CONNECTED';
  let label = '尚未接入 Research';
  if (currentCases.length) {
    if (links.some((item) => item.result_hash || item.result_ref)) {
      code = 'RESULT_LOCKED'; label = '已有锁定研究结论';
    } else if (links.length) {
      code = 'RESEARCHING'; label = '研究进行中';
    } else {
      code = 'CONNECTED'; label = '已接入，暂无研究问题';
    }
  } else if (baselineCases.length) {
    code = 'FROZEN_BASELINE'; label = '作为冻结基线关联';
  }
  return {
    code, label, case_count: currentCases.length, baseline_case_count: baselineCases.length,
    link_count: links.length,
    case_refs: currentCases.map((item) => item.case_id),
    baseline_case_refs: baselineCases.map((item) => item.case_id),
  };
}

function buildDirectory({ source, cases = [], asOf }) {
  const requiredObjects = ['books', 'effectiveFrom', 'closedBooks'];
  const requiredFunctions = ['explain', 'notYetEffective', 'closedBook', 'runOffBook', 'bookLifecycle'];
  const missing = [
    ...requiredObjects.filter((key) => !source || !source[key] || typeof source[key] !== 'object'),
    ...requiredFunctions.filter((key) => !source || typeof source[key] !== 'function'),
  ];
  if (missing.length) throw new Error(`DESK_STRATEGY_SOURCE_INVALID:${missing.join(',')}`);
  const strategies = [];
  for (const [market, books] of Object.entries(source.books)) {
    for (const [strategyRef, role] of Object.entries(books)) {
      if (role === 'USER_MONITOR_ONLY') continue;
      const lifecycleFact = lifecycleFor(source, strategyRef, role, asOf);
      const lifecycle = lifecycleFact.state;
      const isHistory = lifecycle === 'CLOSED' || lifecycle === 'RUN_OFF';
      const research = researchState(strategyRef, cases);
      const handover = handoverFact(lifecycleFact, asOf);
      strategies.push({
        strategy_ref: strategyRef,
        market_ref: market,
        market_label: MARKET_LABELS[market] || '未知市场',
        name: source.explain(strategyRef),
        role,
        mode_label: MODE_LABELS[role] || '模式待解释',
        lifecycle: {
          code: role === 'SHADOW' && lifecycle === 'OPEN' ? 'OBSERVING' : lifecycle,
          label: role === 'SHADOW' && lifecycle === 'OPEN' ? '研究观察中' : (LIFECYCLE_LABELS[lifecycle] || '生命周期未知'),
          group: isHistory ? 'HISTORY' : 'CURRENT',
          final_delivery_pending: lifecycleFact.finalPending === true,
          handover,
        },
        research,
        effective_from: source.effectiveFrom?.[strategyRef] || null,
        successor_ref: source.closedBooks?.[strategyRef]?.successor || null,
        technical: { strategy_ref: strategyRef },
      });
    }
  }
  return strategies;
}

function readModel({ cases = [], asOf = new Date().toISOString(), deskRoot, pinFile, source } = {}) {
  try {
    const loaded = source || loadSource({ deskRoot, pinFile });
    const strategies = buildDirectory({ source: loaded, cases, asOf });
    const current = strategies.filter((item) => item.lifecycle.group === 'CURRENT');
    const history = strategies.filter((item) => item.lifecycle.group === 'HISTORY');
    return {
      state: 'AVAILABLE',
      state_label: 'Desk 策略目录已连接',
      as_of: asOf,
      current,
      history,
      strategies,
      counts: {
        current: current.length,
        history: history.length,
        research_connected: strategies.filter((item) => item.research.code !== 'NOT_CONNECTED').length,
      },
      provenance: loaded.provenance || null,
    };
  } catch (error) {
    return {
      state: 'UNAVAILABLE',
      state_label: 'Desk 策略目录暂时不可读取',
      as_of: asOf,
      current: [], history: [], strategies: [],
      counts: { current: null, history: null, research_connected: null },
      error: String(error.message || error),
      provenance: null,
    };
  }
}

module.exports = {
  DEFAULT_DESK_ROOT, DEFAULT_PIN_FILE, PIN_SCHEMA, SOURCE_PATHS, MARKET_LABELS, MODE_LABELS, LIFECYCLE_LABELS,
  loadSource, buildDirectory, researchState, readModel, handoverFact,
};
