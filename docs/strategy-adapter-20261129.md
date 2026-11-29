# 现有策略池的首版适配与财报扩展接口

日期：2026-11-29，北京时间。

## 范围

策略池中已有 `jq_quality_profit_liquidity_v1`，使用利润增长、质量成长和流动性因子。因此不能将整个策略池视为纯量价。按当前建设范围，先接入日线量价策略，财报型策略保留定义、延后实现；历史资金流、分钟和情绪路线也不套用量价策略。

本次交付是**首个策略的信号适配层和后续财报数据接口**，不是13条路线全部适配，也不是策略池正式交易回测完成。

## 已实现的首个适配器

- 注册入口：`backtest/adapters/index.mjs` 的 `createProjectStrategyAdapter(strategyId, options)`。
- 首个实现：`core_volume_price_trend_v1`，固定 `historical_ohlcv_rank_v1` 口径。
- 生命周期：`describe()` → `initialize({dataSnapshotId})` → `onBar(context)`。
- 直接引用 `backtest/spec.mjs` 的 `FIRST_STRATEGY_SPEC` 及既有配置校验，不另改权重、门槛和排序规则。
- 在候选池内使用平均秩，风险因子反向计分，同分按证券代码排序；依据真实交易日序号判断调仓。
- 输入必须是同一不可切换快照、当日历史成分和收盘后可见的完整因子记录；缺字段、过期、未来或不同口径显式失败，不补零或中性值。
- 输出候选排序、入选与退出意图、配置哈希和数据来源版本。权重分配、订单、成交和净值交给后续账户撮合，当前相应字段为 `null`。
- 时序保持收盘后信号、下一交易日开盘；账户层仍须执行T+1、停牌、涨跌停、数量单位、资金、流动性和费用校验。

尚未连接本机CSV的历史因子重建提供者，没有把不复权档案直接代替原策略的前复权因子输入，也没有调用旧报告或固定验证篮子冒充核心策略回测结果。

## 财报接口

`backtest/adapters/data-access.mjs` 分离两个依赖：

| 能力 | 方法 | 首版状态 |
| --- | --- | --- |
| 历史量价因子 | `getFactorsAsOf({codes, asOf, sessionDate, universeId, dataSnapshotId, variant, strategyId})` | 可注入提供者，核心信号适配器使用；真实档案提供者待连接 |
| 财报数据 | `getFinancialsAsOf({codes, fields, asOf})` | 预留独立提供者，首版不抓取财报、不实现财报策略 |

财报提供者返回 `sourceVersion` 和 `rows`。每行必须含 `code`、`reportPeriod`、`publishedAt`、`availableAt`、`values`，并满足 `publishedAt <= availableAt <= asOf`。未来公告或未来修订不暴露给该决策时点；返回的是可见版本集合，未来财报策略须显式决定报告期和版本选择规则。缺字段不补零，未注入提供者抛出 `CAPABILITY_UNAVAILABLE`。

纯量价流程不调用财报提供者，财报接口未连接不阻塞它。分红送转等公司行动仍属于交易和账户数据，不随财报分析暂缓而取消。

## 页面和接口

- “数据回测 → 项目已有策略”显示各路线数据类型及实际适配进度；财报型标为“后续接入”。
- GET `/strategy-backtest-api/strategies` 为每条原策略增加 `adaptation`，保留原ID与定义。
- GET `/strategy-backtest-api/adapter-contract` 提供生命周期、量价/财报接口和策略池执行集成状态。
- 未实现适配器抛出 `ADAPTER_NOT_IMPLEMENTED`，不会静默套用核心规则。
- 策略池正式运行仍为 `canRunBacktest:false`。项目另行建设的短区间固定篮子执行验证不能视为这些策略已接通。

## 验证

新增合成单元输入仅用于检验门槛边界、排序权重、调仓、输入时点与快照校验、财报公告及修订过滤、未接通能力和缺字段失败行为，不作为真实行情或回测结果。

浏览器验收检查策略数量、核心信号状态、财报暂缓说明、资金/分钟数据缺口、原策略池跳转和桌面/手机布局。后续真正交易回测仍需接通历史因子与数据快照，以及该策略的账户撮合路径。

本轮实际验证通过：250项平台测试、26项回测规范/指标/接口测试、4项导航测试；其中适配器与策略池相关18项。浏览器7组检查通过，13条路线均按实际进度展示，无页面脚本错误。运行中的5555服务已返回本版契约与分类，健康检查正常。
