'use strict';
/** 测试隔离:每个测试进程独立临时数据目录(必须在任何平台模块 require 前加载)。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.QRP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qrp-test-'));
// F2（LOOP_1130）：新开的轮默认用 MINING_VALIDATION_SELECTION_V2；旧测试的合成市场在 V2（扣费后多空差）下没有幸存者，所以测试默认走 V1（口子见 round-runner newRoundSelectionRule）。V2 的测试文件自己删掉它。
process.env.QRP_TEST_SELECTION_RULE_V1 = '1';
module.exports = { dataRoot: process.env.QRP_DATA_DIR };
