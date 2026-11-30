# 因子库 · FACTOR_LIBRARY_V1（P0）

- 依据：研究框架修订 2026-11-16「因子库、AI 自动挖掘、赛马与样本外模拟盘验证」，**Owner 2026-11-16 23:50 CST 签字**（「签研究修订（默认）」）。
  - 签字页 `RESEARCH_FRAMEWORK_AMENDMENT_20261116_SIGNATURE_1.md`（sha256 `39f8c17c…`）；
  - 签字文本：修订 4 `RESEARCH_FRAMEWORK_AMENDMENT_20261116_FACTOR_LIBRARY_AI_MINING.signed.fd22876f.md`（sha256 `fd22876f…`），§2、§3.6、§8；
  - `EFFECTIVE_FROM = 2026-11-16T23:50:00+08:00`。
  - 协调会话目录的文件，不在 git 里，按 path + sha256 绑定（`contract_ref`），做法同 QRP #92。P0（#95）绑的是草稿 ddeb2eea，签字后改绑到这里。
- 状态：已签字。挖掘仍未开：P1 合并、★e 门槛、`MINING_SPACE_V1` 和留出段日期冻结之前，任何挖掘都不跑（遗传规划也不跑）。本库没有 DSL、没有生成方、没有任何模型接口调用。
- 代码：
  - `services/factor-library/index.js`：结构校验、构建、源文件核对；
  - `services/factor-library/legacy.js`：旧规则因子补登记的数据（改这里，不改 JSON）；
  - `services/factor-library/build.js`：唯一写出口；
  - `services/factor-library/correlation.js`：相关性与去重的纯函数；
  - `services/mining-gate/index.js`：G-MINE 九项骨架；
  - `services/research-mechanism-register/index.js` 的 `isRegistered`：因子挂机制的引用检查。
- 测试：`tests/factor_library.test.js`、`tests/factor_library_dedupe.test.js`、`tests/mining_gate.test.js`，全部是合成夹具或钉版源文件的只读 `git show`。
- production_effect: NONE。不读行情，不写生产，不接任何导入器。

## 1. 文件与生产者

`config/research_factor_library.v1.json` 只有一个生产者，做法同主表「一个生产者」：

```
node services/factor-library/build.js            # 核对：文件字节 = build() 输出，且每条绑定 MATCH
node services/factor-library/build.js --write    # 全部绑定 MATCH 才写
```

测试核对提交的字节等于 `build()` 的输出，手改会让测试失败。源文件只用 `git show <commit>:<path>` 读，不 checkout；兄弟仓位置取 `QRP_V6_ROOT` / `QRP_SMARTFLOW_ROOT`，否则取 QRP 仓的同级目录 `Ashare-V6`、`smartflow`。兄弟仓或钉版提交不在本机时，源文件核对的测试跳过（标「非通过」），`--write` 拒写。

顶层字段：`schema`、`contract_ref`、`producer`、`registered_at`、`registered_by`、`sources[]`（钉版提交）、`dedupe`（去重门槛）、`factors[]`、`not_registered[]`、`production_effect`。

## 2. 每个因子（`FACTOR_LIBRARY_ENTRY_V1`，草稿 §2.2）

| 字段 | 规则 |
|---|---|
| `factor_id` | `<市场>[_<子池>].<类标>.<名>`，例如 `CN_A.MOM.RS60_MARKET_PCT`；不重复 |
| `market` / `universe` | `CN_A` / `US_EQUITY`；股票池写 `{id, version, definition_zh}` |
| `layer` | 只开 `SELECTION_CROSS_SECTION` |
| `class` / `class_reason_zh` | `VALUE`、`QUALITY`、`MOMENTUM`、`LOW_VOL`、`LIQUIDITY`、`SENTIMENT`、`VOLUME_PRICE`、`OTHER`；`OTHER` 必须写理由，其余写 `null` |
| `definition_zh` | 源文件定义的算式，一行 |
| `formula` | P0 只收代码引用 `CF:<repo>:<path>#<entry>`。其余文本都当作 DSL，留给 P1（`MINING_SPACE_V1`），P0 一律拒绝：`FACTOR_LIBRARY_FORMULA_DSL_RESERVED` |
| `inputs[]` | 读数，写成 `<命名空间>:<名>`（如 `V6_FEATURE:relative_strength_60`）。登记读数表在 P1，P0 只查写法 |
| `pit_available_at` | 何时可得，必填 |
| `horizon` | `{trading_days, state, note_zh}`：`DEFINED` 时为正整数；源文件没定义时 `trading_days = null`、`state = NOT_DEFINED_BY_SOURCE`，不填 0 |
| `economic_logic_zh` | 必填，一行 |
| `origin` / `mining` | `LEGACY_RULE`、`HUMAN`、`AI_MINED_LLM`、`AI_MINED_GP`；挖出的写 `mining{round_id, candidate_id}`，其余写 `null` |
| `status` | `LIVE_IN_RULE`、`RESEARCH`、`CANDIDATE`、`RETIRED`。`LIVE_IN_RULE` = 钉版提交上有在用的规则记录读它（V6 记录多为 `APPROVED_FOR_SHADOW`，模拟簿，不动真实资金）；只有补登记的旧规则因子能是 `LIVE_IN_RULE`，新因子上线照旧走 K2、封存、签字 |
| `mechanism_id` | 可选；写了就必须在机制登记表里（`FACTOR_LIBRARY_MECHANISM_UNKNOWN`） |
| `rule_ref` | 源规则记录的 key、version、authority_state、生效区间 |
| `weight_in_rule` / `composite` | 合成分写 `composite.components[]{factor_id, rule_component, weight}`；分量写 `weight_in_rule`，两边必须一致 |
| `correlation` | `NOT_COMPUTED`（写理由）或 `COMPUTED`（参考样本段、代码 sha256、与库内因子的 `pairs[]`） |
| `dedupe` | 去重决定；旧规则因子只能是 `LEGACY_BASELINE` |
| `evidence` | `{state, refs[]}`；旧规则因子只能是 `NOT_REJUDGED` |
| `source` / `code_refs[]` | 绑定：`{repo, commit(40 位), path, sha256, role, entry, extract[]}`。`extract` 写从源文件读到的值：`JSON_POINTER`（指针处的值，深相等）或 `TEXT`（逐字包含的算式）。旧规则因子必须有 `source` |
| `unverified[]` | 读不到或没核实的事实 `{field, reason_zh}`，不猜 |

## 3. 旧规则因子补登记（草稿 §2.4）

钉版：Ashare-V6 `83ab3af1`（origin/main）、smartflow `3b25fb61`（origin/main）。逐条的 sha256 与 extract 写在 JSON 里，测试逐条核对。

- ③ 复合分（`stock_book_five_stage_v4.json`，`55b818a1…`）：六个分量各一条，加合成分一条（`CN_A.COMPOSITE.STOCK_BOOK_V4`）。
- 主线排序 v7（`mainline_ranking_v7.json`，`69a9471a…`）：四个行业单元特征各一条，加合成分一条。`leaderQuantile` 是 `industry_leader_rs20` 的分位参数，`maxMissingShare` 是覆盖守卫，都不是读数，记在 `not_registered[]`。
- 核心池排序键（`core_pool_stock_momentum_transform_v2.json`）：`relative_strength_20`。消费者 `CORE_POOL_SELECTION` 已退役（2026-10-08 起不是 Paper 输入，`research-configuration.js`），登记为 `RETIRED`。
- 分析师上调信号（`analyst_revision_aggregation_v2.json`）。
- 行业 ETF 短名单排序键（`index_sector_selection_v3.json`，窗口在 `etf_realized_momentum_transform_v1.json`）。
- 美股 A23 行业相对强度（`us-v5-sector-rs.js`，S17 记录 `production-parameter-versions.json`），挂 `SEL.SECTOR_RS.RANK`。

## 4. 相关性与去重（草稿 §2.3，`correlation.js`）

- 截面值相关：每期两边都有值的证券（≥ 5 只）算 Spearman（平均秩），取各期均值；一期都没有 → `UNKNOWN`。
- 因子收益：每期收益对因子截面 z 分的 OLS 斜率；两条序列按日期对齐取 Pearson（≥ 12 期）。
- 去重读两者 |ρ| 的较大者，任一读不到即 `UNKNOWN`（`CORRELATION_UNKNOWN`，不判去留）。
- |ρ| > 0.7（严格大于）算冲突。0.7 标 `PENDING_FREEZE`（草稿「冻结时写定」）。
  - `KEEP_ONE`：挖掘段 ICIR 比每个冲突的已有因子都高才留新的；打平、读不到 ICIR，都留已有的；
  - `ORTHOGONALISE`：对冲突的已有因子做截面正交化（候选 z 分对已有因子 z 分加截距 OLS，取残差），算一次新尝试（`new_attempt`、`counts_toward_n`）。
- 去重决定只是研究读数，从不改任何规则；改生产照旧走 K2。

## 5. G-MINE 骨架（草稿 §4，`services/mining-gate`）

九项各一个函数，作用于一个候选结果对象；`evaluate()` 依次跑完，全过时 `eligible_status = RESEARCH`。门只拒绝，不改写输入对象的任何字段（包括 `status` 与结论），失败即关，错误码 `MINE_*`。P0 不接任何导入器。

| # | 项 | 门槛来源 | 错误码 |
|---|---|---|---|
| 1 | DSR ≥ `DSR_MIN`，`n_trials` = 本族累计尝试数（调用方给 `familyTrialCount`） | `services/trial-ledger/overfit.js` | `MINE_DSR_BELOW_MIN` / `_UNKNOWN` / `_N_NOT_CUMULATIVE` / `_N_UNKNOWN` |
| 2 | PBO ≤ `PBO_MAX`，`pbo_scope = ROUND_CANDIDATE_SET` | 同上 | `MINE_PBO_ABOVE_MAX` / `_UNKNOWN` / `_SCOPE` |
| 3 | 留出段 IC ≥ 0.02、ICIR ≥ 0.3（不重叠持有期） | ★e | `MINE_IC_BELOW_MIN` / `MINE_ICIR_BELOW_MIN` / `MINE_ICIR_OVERLAPPING` |
| 4 | 五组 Spearman ≥ 0.9（门自己算） | ★e | `MINE_MONOTONICITY_BELOW_MIN` / `_INPUT` |
| 5 | 持有期加倍的 IC ≥ 0.5 × 原 IC | ★e | `MINE_DECAY_BELOW_HALF` / `_BASE_NOT_POSITIVE` |
| 6 | 只做多前 20%、相对等权股票池；成本 ≥ G-COST `FLOORS`（CN_A 2.5 + 10 bps，卖出印花税）；年化超额 > 0 | `services/cost-gate` | `MINE_NET_COST_BELOW_FLOOR` / `_EXCESS_NOT_POSITIVE` / `_SCOPE` |
| 7 | 对现有账本（库里同市场 `LIVE_IN_RULE`）：净信息比提高 > 0，或截距 t ≥ 2 | ★e | `MINE_MARGINAL_NOT_POSITIVE` / `_BOOK_MISMATCH` |
| 8 | 覆盖库内同市场每个因子；|ρ| ≤ 0.7，或冲突的都已正交化且计入 N | 因子库 `DEDUPE` | `MINE_CORRELATION_ABOVE_MAX` / `_LIBRARY_INCOMPLETE` / `_UNKNOWN` / `_ORTHOGONALISED_NOT_COUNTED`；市值暴露（RF1116 修订 SIZE_V2 N3，见下）：`MINE_SIZE_EXPOSURE_ABOVE_MAX` / `_UNKNOWN` |
| 9 | 机制已登记、写了经济逻辑与失效方式、写成早于留出段打分；G-MECH 分诊不是 `NOT_DO_SETTLED` | 机制登记表 | `MINE_MECHANISM_UNKNOWN` / `_FIELDS` / `_AFTER_HOLDOUT` / `_NOT_DO_SETTLED` |

★e 的数（第 3–5、7 项）在 `THRESHOLDS` 一个常量块里，`state = PENDING_FREEZE`。冻结前 `evaluate()` 一律返回 `MINE_THRESHOLDS_UNFROZEN`，一项都不跑；写了 `FROZEN` 却缺冻结页 path + sha256 或数不是有限数，返回 `MINE_THRESHOLDS_INVALID`。冻结由协调会话在第一轮之前做，届时以冻结页 sha256 绑定，换掉这个块。（RF1116 P1 起出处是 `config/mining_gate_thresholds.v1.json`；★e 冻结 PR 把它转 `FROZEN`，`frozen_ref` 指向仓库里的冻结页副本 `docs/freeze/`，门核这一页的 sha、FROZEN 与六个数，不对 → `MINE_THRESHOLDS_FREEZE_REF_INVALID`，见 MINING_ROUNDS_V1。）

## 6. P0 不做的（草稿 §7.1）

DSL 解析与求值、白名单算子的 G-CAUSAL 证明、`MINING_SPACE_V1` / `MINING_ROUND_V1`、试验台账角色 `MINED_CANDIDATE` 与累计 N、留出段保管服务、`ai_inputs` 新类别、生成方（遗传规划、大模型）：都在 Owner 签字之后的 P1、P2。

### 第 8 项的市值暴露检查（RF1116 修订「评分的市值中性化 V2」，FREEZE_1 1aaf43e0，★S2 (a) 0.10）

- 留出段结果带 `size_exposure { statistic: MEAN_DAILY_SPEARMAN_VS_LOG_TOTAL_MV, value, days, neutralization_version }`，取自与 IC 同一份中性化后的值。
- 版本取留出段戳里的 `neutralization.version`：
  - `RANK_GAUSS_V2`：|value| > `size_exposure_abs_max`（0.10）→ `MINE_SIZE_EXPOSURE_ABOVE_MAX`；值缺失、非有限、`days` < `MIN_IC_DAYS`、统计量或版本对不上、门槛块里没有这个数 → `MINE_SIZE_EXPOSURE_UNKNOWN`（失败即关）。
  - `LINEAR_RAW_V1`（第 1、2 轮，规则冻结）：不判；值照实带着，`detail.size_exposure_check = NOT_APPLICABLE_ROUND_FROZEN_V1`。
  - 版本缺失或不认识 → `MINE_SIZE_EXPOSURE_UNKNOWN`。
- **这一项拦不住纯市值替身。** 它只拦 V1 那种大泄漏（0.48–0.82）；V2 下纯市值替身的暴露是 0.067–0.074，低于 0.10，靠第 3 项（IC ≥ 0.02）拦（它们的 IC 约 −0.006 / −0.009）。两道门叠着防（FREEZE_1 §1 ★S2；门槛冻结页 FREEZE_2 写明）。
- 门槛：V2 的轮读 `config/mining_gate_thresholds.v2.json`（`MINING_GATE_THRESHOLDS_V2`：v1 的六个数加 `size_exposure_abs_max`），第 1、2 轮读 v1（字节不变）。v2 在 FREEZE_2 冻结之前是 `PENDING_FREEZE`，门失败即关（`MINE_THRESHOLDS_UNFROZEN`）。

## 附：FACTOR_LIBRARY_ROLES_REGIME_V1 P0（Owner 2026-11-30 签字，签字文本 `FACTOR_LIBRARY_ROLES_REGIME_V1.signed.1896eb5a.md`，A1、A2、A3、A5、§5 P0）

只改 schema 和校验器，不改任何已有条目的含义，也不改 RF1116 的挖掘范围、去重、DSR 和赛马门槛。★R（按状态切换选股因子）不在其中。

- `layer` 增开 `RISK_LAYER_STATE`；`class` 增加 MAINLINE、GROWTH、EARNINGS_REVISION、SIZE、TREND、REVERSAL、FLOW、CROWDING、EVENT、MACRO、INDUSTRY_CYCLE、DERIVATIVES_STRUCTURE；`market` 增加 `CRYPTO`（id 前缀 `CRYPTO.`）；`origin` 增加 `LEGACY_DATA`（只补登记、不重新判定：dedupe `LEGACY_BASELINE`、evidence `NOT_REJUDGED`，源文件绑定可选）。
- 新字段：`use`（RANK、GATE_EXCLUDE_ONLY、K_SCALE、CAP）、`input_scope`（SECURITY、INDUSTRY、MARKET）、`conformance`（`CONFORMING` 或 `NONCONFORMING_D<数字>`）、`pit_status`（HISTORICAL、FORWARD_ONLY、UNKNOWN）、`direction`（只有 `TIGHTEN_ONLY`）、`capFloor`（> 0）。
- 允许清单（`ALLOW_LIST`，A2）：
  - `SELECTION_CROSS_SECTION` × `RANK`：MAINLINE、MOMENTUM、TREND、REVERSAL、VOLUME_PRICE、LOW_VOL、LIQUIDITY；，`input_scope` 只能是 SECURITY、INDUSTRY；
  - `SELECTION_CROSS_SECTION` × `GATE_EXCLUDE_ONLY`：VALUE、QUALITY、GROWTH、EARNINGS_REVISION，`market = CRYPTO` 拒绝；，`input_scope` 只能是 SECURITY、INDUSTRY；
  - `RISK_LAYER_STATE` × `K_SCALE` / `CAP`：MACRO、SENTIMENT、FLOW、CROWDING、INDUSTRY_CYCLE、DERIVATIVES_STRUCTURE、TREND、LOW_VOL、LIQUIDITY，`input_scope` 只能是 MARKET、INDUSTRY；
  - 其他任何组合拒绝。选股层两行不收 MARKET 范围（三层合同 §1，plan-coord 审阅 FIX 1）；`class = OTHER` 的新条目没有落格，拒绝（落格由 plan-coord 裁定）。
  - `K_SCALE` 必须 `direction = TIGHTEN_ONLY`；`CAP` 必须 `capFloor > 0`；`FLOW` / `CROWDING` 在 `input_scope = SECURITY` 时拒绝（按 `VOLUME_PRICE` 登记）。
- 只拒新条目：带 `conformance = NONCONFORMING_<D#>` 的已有条目（来源只能是 `LEGACY_RULE` 或 `LEGACY_DATA`）不按清单拒；新来源的条目带这个标签也拒（`FACTOR_LIBRARY_NONCONFORMING_NEW`）。
- 未迁移：主库上的旧规则条目在 P1 迁移之前没有上面四个字段，P0 接受它们；`unmigrated(doc)` 列出尚待 P1 迁移的 factor_id。非旧规则来源的条目必须带 `use`、`input_scope`、`conformance`、`pit_status`。
- 挖掘沙箱不开加密（A3、RF1116 §7）：`parseSpace` 拒绝 `market = CRYPTO` 的空间（`MINE_SPACE_MARKET_CRYPTO_NOT_OPEN`）。
- FL-2、FL-3：`MINING_SPACE_V1` 的读数可写 `factor_id` 引用因子库；`market = CRYPTO` 的条目（`MINE_SPACE_READING_CRYPTO_NOT_MINABLE`）和 `RISK_LAYER_STATE` 的条目（`MINE_SPACE_READING_RISK_LAYER_STATE`）不能进任何挖掘空间。`miningEligible(entry)` 是同一条规则的纯函数。
- 测试：`tests/factor_library_roles_regime.test.js`。

## 附：THREE_LAYER 修订 5（EXPECTATION_RANKING_V1，Owner 2026-11-30 签字，签字文本 `THREE_LAYER_AMENDMENT_5_EXPECTATION_RANKING_V1.signed.0540d346.md`）

只改校验器，不改任何已有条目，也不改生产。A2 允许清单（`ALLOW_LIST`）不变，另加一个由代码强制的格子 `EXPECTATION_CELL`：

- `class` 增加 `INDUSTRY_CYCLE_CHANGE`（行业景气的变化量）；`INDUSTRY_CYCLE`（水平值）原有格子不变，不进选股排序。
- 新格子：`SELECTION_CROSS_SECTION` × `RANK` × `EARNINGS_REVISION` / `INDUSTRY_CYCLE_CHANGE`，`input_scope` 只能是 SECURITY、INDUSTRY；
  - 只限 `market = CN_A`（美股、加密拒绝，`FACTOR_LIBRARY_MATRIX`）；
  - `status` 只能是 CANDIDATE、RESEARCH、RETIRED（升格过的条目要能退役）、带签字记录的 LIVE_IN_RULE；
  - `status = LIVE_IN_RULE` 必须带 `signature_record = { path, sha256 }`（`.signed` 记录；path 形如 `*.signed[.<8 位>].md`，sha256 为 64 位小写十六进制），没有则拒绝（`FACTOR_LIBRARY_SIGNATURE_RECORD_REQUIRED`），格式不对拒绝（`FACTOR_LIBRARY_SIGNATURE_RECORD_INVALID`）。校验器只核对格式，不读签字文件。
- 带 `signature_record` 的 LIVE_IN_RULE 在这一格里任何来源（HUMAN、AI、LEGACY）都接受（plan-coord 裁定，修订 5 SG-1）；其他格子里新来源的条目仍不能是 LIVE_IN_RULE（`FACTOR_LIBRARY_STATUS`，#218 不变）。校验器只核对格式：读文件、核 sha、确认是 .signed 记录是升格步骤（因子库生命周期 P1、循环的升格程序）的要求。
- 其他规则不变：VALUE、QUALITY、GROWTH 不进 RANK；`EARNINGS_REVISION` × `GATE_EXCLUDE_ONLY` 照旧。
- 测试：`tests/factor_library_a5_expectation_ranking.test.js`；`tests/factor_library_roles_regime.test.js` 的整个矩阵 oracle 同步为 21 类 × 504 格。
