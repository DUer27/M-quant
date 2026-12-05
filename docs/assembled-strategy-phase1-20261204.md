# 因子组合＋策略骨架：第1—3步交付

日期：2026-12-04，北京时间。

## 交付范围

已接通的链路：登记因子和骨架 → 带结构化执行配置的组合成品 → 保存 → 用户确认入池 → 策略目录 → 信号适配器 → 候选排名、选股及退出意图。

这次完成第1—3步。第4—6步的历史数据联合准入、账户撮合、实际成交、费用、绩效归档和真实模型端到端验收仍待完成。`canRunBacktest`保持`false`，不把信号演算表示为交易回测。

## 1. 首版支持范围

- 执行契约：`assembled-daily-rank.v1`。
- 骨架：`daily_cross_section_rank`，版本`1.0.0`。
- 可绑定因子：`trend_alignment`、`volume_price_confirmation`、`crowding_risk`，每个组合绑定其中2—3个不同因子。
- 因子口径：`historical_ohlcv_rank_v1`，固定原公式SHA-256；不能仅凭同名把其他研究公式映射为这些因子。
- 股票池：沪深300逐日历史成分，排除ST，上市满60交易日。其他研究材料和成品继续保留，未支持的规则给出阻断原因。
- 组合：先按原始因子值过滤，再计算候选池内平均百分位秩。高值优先取`rank`，低值优先取`1-rank`，与原始有符号权重相乘求和；权重不自动归一化。
- 排序：分数降序，同分按证券代码升序。空候选产生空入选及全部旧持仓退出意图。
- 调仓：按明确的交易日周期生成TopN信号，调仓时退出未入选股票；等权、仓位上限与剩余现金配置传递给后续账户引擎。
- 时序：15:00收盘后产生信号，之后交易日开盘执行，T+1；交易日历和真实交易状态仍由后续数据/账户层检查。

## 2. 结构化配置

已有`assembly.factor_bindings`继续保存因子ID和权重。新增`execution`对象，明确：

- `contractVersion`、`frequency`、`factorVariant`、`factorFormulaSha256`；
- `universe`：历史成分和过滤口径；
- `factorInputs`：生成因子ID到已登记因子的显式映射和方向；冻结因子的公式必须与登记原公式一致；
- `normalization`、`filters`、`missingDataPolicy`、`tieBreak`；
- `portfolio`：入选数、最大持仓数、总仓位、单股上限、调仓周期和分配方式；
- `entry`、`exit`、`timing`。

不支持的字段、错版本、未登记或重复映射因子、缺失规则、缺值补零、同日成交等均阻断执行配置。旧成品不自动补默认参数，仍可查看原有定义及具体待补项。

`configHash`基于有效配置、组合权重、因子公式和来源骨架生成；对象键顺序不改变哈希，权重或规则变化会改变哈希。成品发布沿用原有冻结快照、用户确认和幂等机制。

## 3. 执行适配和界面

注册入口仍为`createProjectStrategyAdapter`。组合策略显式传入冻结成品及请求区间：

```javascript
const adapter = createProjectStrategyAdapter(publishedStrategy.id, {
  strategyDefinition: publishedStrategy,
  period: { start: '2026-11-02', end: '2026-11-27' },
  dataAccess, // getFactorsAsOf：按决策时点读取不可变因子快照
});
adapter.initialize({ dataSnapshotId });
const signals = await adapter.onBar(context);
```

信号结果包含：策略和成品版本、配置哈希、数据快照、公式来源版本、决策及最早执行时间、每只股票的原始因子值/秩/方向/权重/得分贡献、候选排名、入选代码、退出意图和仓位配置。订单、成交、净值为`null`。

策略目录能区分“执行配置已通过”和“配置待补齐”，后续历史快照与账户接入仍有明确阻断项。

本地后端重载后，进入“量化工程开发师 → 完整策略 → 检查执行配置”，查看实际生效的结构化规则、因子映射、配置SHA-256或具体缺项。新增接口：

- `GET /quant-engineer-api/execution-contract`：首版支持范围及原公式。
- `GET /quant-engineer-api/strategy-products/{productId}/execution`：只读检查已保存成品，不生成订单、不修改记录。

生成服务的提示词已带入该契约。原始材料不匹配时继续保留研究结果，不强行替换成首版登记公式。测试仅模拟模型网络响应，未调用真实生成模型。

## 验收和复跑

```powershell
node --test platform/quant-factor-platform/tests/assembled-strategy.test.mjs platform/quant-factor-platform/tests/quant-engineer*.test.mjs platform/quant-factor-platform/tests/strategy-adapters.test.mjs platform/quant-factor-platform/tests/strategy-catalog.test.mjs platform/quant-factor-platform/tests/core-backtest.test.mjs platform/quant-factor-platform/tests/pool-backtest.test.mjs
node tools/check_assembled_strategy.mjs --real-snapshot --ui
```

本轮实际验收：上述99项相关Node测试全部通过；原有成品交接13组隔离浏览器回归通过；新增配置检查在桌面1440×1000和手机390×844通过，无浏览器脚本错误。真实冻结因子的2026-11-02、11-09、11-16、11-23四个截面各300只股票，与独立逐值秩计算的全部得分及排名一致。

第二条命令需要本机已有核心策略冻结快照和Playwright/Edge。全部样例及发布动作使用临时数据库，不在用户策略池加入测试成品。报告位于`outputs/audits/assembled-strategy-20261204/`：

- `REPORT.md`、`validation.json`：交付边界与检查结果；
- `EXAMPLE.json`：完整装配样例，明确不是模型生成；
- `synthetic-signals.json`：权重变更导致选股变化的可复核证据；
- `real-factor-signals.json`：真实冻结因子4个截面的逐股信号及独立排名对照；
- `desktop-execution.png`、`mobile-execution.png`、`blocked-execution.png`：真实前端模块的隔离页面验收截图。
- `targeted-tests.log`、`existing-pool-ui/ui-checks.json`：99项定向测试和13组原有页面回归的记录。

验收不改变真实账户或已有回测结果。本轮未部署域名服务器，未主动重启本机后台；生产服务需重载代码后才能使用新增接口。
