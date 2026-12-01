#!/usr/bin/env node
'use strict';

/**
 * 写出 STRATEGY_STATUS_PROJECTION_V1（desk 文件名 STRATEGY_STATUS.json）——策略总览同一份投影的字节，
 * 不重算（services/research-workspace/strategy-status.js；workplan l-f3-verdict-split）。
 *
 * 用法：node tools/export-strategy-status.js <输出文件路径>
 * 只写命令行给的那一个文件；不写账本，不碰 desk inbox（投递由协调会话的同步任务负责）。
 * Desk 策略目录不可读时退出码 2，不写文件（缺数据不写零）。
 */

const fs = require('fs');
const path = require('path');
const workspace = require('../services/research-workspace');
const strategyStatus = require('../services/research-workspace/strategy-status');

async function main(argv) {
  const out = argv[2];
  if (!out) {
    process.stderr.write('usage: export-strategy-status.js <output path>\n');
    return 64;
  }
  const model = await workspace.readModel();
  const overview = model.views && model.views.strategies && model.views.strategies.overview;
  if (!overview || !overview.status) {
    process.stderr.write(`STRATEGY_STATUS_UNAVAILABLE: ${model.strategy_directory ? model.strategy_directory.state : 'NO_DIRECTORY'}\n`);
    return 2;
  }
  const file = strategyStatus.toFile(overview.status);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`);
  process.stdout.write(`${out} ${file.contentHash}\n`);
  return 0;
}

if (require.main === module) main(process.argv).then((code) => { process.exitCode = code; });

module.exports = { main };
