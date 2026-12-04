# 六个日线组合接入短期回测 · 2026-12-04

## 范围与使用

用户授权接入此前找到的六个日线候选。现已加入“数据回测 → 回测配置 → 项目已有策略”及结果数据库策略目录，复用原任务、账户、撮合、费用、净值、图表和归档链路。点击运行创建新任务，不读取旧研究收益曲线作为本次结果。

| 新策略 | 策略ID | 真实验收成交笔数 |
|---|---|---:|
| 量价趋势质量策略 v0 | ak_volume_trend_quality_combo | 62 |
| 防守质量确认策略 v0 | ak_defensive_quality_combo | 56 |
| 均值回归质量策略 v0 | ak_mean_reversion_quality_combo | 65 |
| 反拥挤回归策略 v0 | ak_anti_crowding_reversal_combo | 63 |
| 收缩突破策略 v0 | ak_contraction_breakout_combo | 57 |
| 趋势回踩反转策略 v0 | ak_trend_pullback_reversal_combo | 65 |

本轮使用与原核心量价、K线策略相同的 **2026-11-02—2026-11-27**，共20个交易日，股票池与价格指数基准均为沪深300。默认每5个交易日调仓，等权Top10。可在该窗口内选择交易日起止日期并调整资金、费用、选股数、持仓数和调仓间隔；尚未开放任意年份。

原四条中证500低拥挤路线仍使用各自2025Q4输入；合计12条策略可运行不代表12条均已统一日期或股票池。资金流、财报、分钟及三个研究模块仍按之前确认保留缺口，不冒充可运行。

## 数据与执行口径

- 六组原公式、正负权重及反向项常数来自 `outputs/sources/akshare/scripts/build_ohlcv_factor_backtest.py`，统一登记在 `backtest/ohlcv-strategies.json`。新实现以原公式在沪深300上的独立回测变体标记，不等同于原AkShare样本业绩。
- 只读复用原BaoStock短期冻结快照的300只证券、逐日历史成分、原价、历史ST/停牌状态、公司行动、日历、基准及2025-09-01起预热。原核心快照未覆盖或重建，年度数据与代码未被本轮写入。
- 独立补采300只证券在20个交易日的BaoStock `turn`，逐条核对证券身份、日期、收盘价、交易状态及ST状态。缓存放在 `outputs/pool-backtest/source-cache/ohlcv-turnover/`，不补0替代换手率。
- 特征价格使用截至该日已生效的后复权因子，成交及估值使用原价。截面按当日非ST、上市满60交易日、可交易且所需特征完整的成员排名；原300只成分与排除原因一并保存。本次20个截面均无缺失排除。
- 删除旧研究执行中的未来5日收益依赖，不以未来收益是否存在筛选交易样本；不启用原脚本全样本分位数产生的市场分层。
- 运行时重新合成得分、排序、选股、产生目标持仓。新六组合得分保留12位小数，数学同分按代码排序，消除Python/JavaScript浮点加法产生的伪次序差异；原低拥挤路线排序不变。
- 收盘后生成信号、之后交易日开盘模拟成交，使用原已核验短期费用与交易规则，遵守T+1、数量单位、停牌、价格限制、流动性、资金和最大持仓约束。期末按市值保留持仓，不强制平仓。
- 18:30是历史重建的可见时点，不代表每条原始数据的发布时间存档；日线开盘成交不能复现真实排队。

## 代码位置

- `backtest/ohlcv-strategies.json`、`ohlcv-strategies.mjs`：六个组合的固定公式权重、执行身份和边界。
- `backtest/pool-strategies.mjs`、`pool-adapter.mjs`、`pool-data.mjs`、`pool-engine.mjs`：复用已有策略池执行链路，支持对应股票池、基准、公式版本和短期费用。
- `backtest/strategy-catalog.mjs`：新六路线进入回测与结果库策略目录；没有输入时保持不可运行。
- `backtest/core-service.mjs`：任务代码指纹包含新登记文件；结果继续自动归档。
- `tools/prepare_ohlcv_pool_backtests.py`、`ohlcv_strategy_factors.py`：独立补采、因果特征与冻结输入准备。

输入保存在 `outputs/pool-backtest/inputs/<strategyId>/`，带SHA-256清单。该目录属于本地大数据，受Git忽略；仅拉取源码不会自动带上这些数据。

## 验收证据

目录：`outputs/audits/ohlcv-pool-backtests-20261204/`。

- 真实HTTP与浏览器完成新增策略逐项切换、单独运行、12条批量运行及13条任务自动归档，桌面/手机页面无脚本错误。实际运行和结果库均位于临时目录，未向用户正式数据库注入验收结果。
- 六个新策略均有真实历史输入驱动的模拟成交、费用、每日净值及账户核验；表内成交笔数来自234567元验收资金。原六策略回归运行的成交笔数和收益与此前记录一致。
- 原Python独立对照：54000个原始特征值、36000个组合得分、120个选股截面；并核对真实worker报告中的24次调仓信号。具体结果见 `native-rule-parity.json`。
- 改用2026-11-09—2026-11-20、345678元、Top20、每3日调仓及不同佣金，六条均再次执行成功，见 `parameter-validation.json`。
- 新增6项Node测试及4项Python测试，覆盖原权重/反向项、浮点同分、未来数据拒绝、数据身份、实际账户执行、参数生效、因果性与缺失换手率处理。
- 全平台Node回归：763项，762通过，1项失败。剩余 `tests/paper-live-feed.test.mjs:16` 的报价UI用例仍为 `undefined !== 12.1`；相关产品和测试文件未改，未标记为全部通过。

```powershell
$env:PYTHONIOENCODING='utf-8'
python tools/prepare_ohlcv_pool_backtests.py
python tools/test_ohlcv_strategy_factors.py
node --test platform/quant-factor-platform/tests/ohlcv-pool-backtest.test.mjs
$env:MQUANT_UI_OUTPUT='outputs/audits/ohlcv-pool-backtests-20261204'
node tools/test_pool_backtests.cjs
python tools/check_ohlcv_pool_rule_parity.py
```

## 部署状态

2026-12-04 15:47（Asia/Shanghai）已在确认没有活动回测任务后重载本地5555网页服务，监督状态 healthy、项目身份核对通过，运行输入和新模块已就位。回执见同目录 `runtime-reload.json`。

本轮为本地接入，未推送GitHub或部署域名服务器。正式数据库不会出现本轮临时验收任务，用户点击运行后生成自己的记录。
