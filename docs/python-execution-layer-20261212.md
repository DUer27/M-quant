# Python 日线执行层交付说明

2026-12-14 更新

量化工程师页面及分析 API 默认输出 `python_strategy` 成品。外层保留 `quant-engineer.blueprint.v3` 的研究证据、因子与策略骨架，`strategy_products` 中每项使用 `mquant.python-strategy.v1`。只生成因子时不创建策略。已有组合成品继续沿用原路径，API 还可显式指定 `options.productKind="assembled_strategy"`。

生成时先核对包结构、能力声明、Python 语法和回调签名，不执行生成源码。格式错误时至多再请求一次修复。通过检查的成品会保留，仍不合规的条目留在校验说明中。确认入池后才发布。语法检查依赖服务器的 Python 解释器，实际运行仍需完成 Docker、依赖、数据和账户验证。

## 2026-12-12 执行层交付记录

后端已实现真实 Python 源码执行，接入现有项目回测任务与实时对比接口。本次不改平台页面、生产生成提示词或生产服务器。正式 Docker 路径已实现，但开发机没有 Docker，容器实跑和服务器部署仍待在具备该环境的机器上验收。

## 运行链路

1. 工程师保存完整的 `python_strategy` 成品包；格式见相邻协议和 Schema。源码必须提供 `handle_data(context, data)`，可选 `initialize(context)`。
2. 已有成品确认接口 `POST /quant-engineer-api/strategy-products/{productId}/publish`，提交 `{"confirmed":true}`，冻结服务端源码、版本和定义哈希。
3. 向 `POST /strategy-backtest-api/runs` 提交已有运行配置，其中 `strategy.id` 使用发布后返回的池内 ID。请求不能携带源码、文件路径或非隔离运行开关。
4. 引擎按日期加载冻结行情；Node Worker 掌控模拟时钟和账本，主服务持有 Python 进程/容器。Python 通过 SDK 请求当时可见的数据并提交委托。
5. 日线回调按收盘后时点顺序执行，委托进入后续交易日开盘代理撮合。T+1、交易单位、流动性、费用、现金和公司行动继续由共用账户核验。
6. 任务成功后沿用项目回测的摘要、完整报告、导出与归档接口。失败返回本次实际异常，不发布部分收益。

新增策略不需要向 ID 白名单、固定因子字典或专用选股适配器注册。因子、权重、仓位和买卖逻辑写在源码中。已有 `assembled_strategy` 保持原执行路线，没有自动转写其源码。

生成提示词尚未改成输出新类型，因此本次完成的是后端接入。不能仅更新本轮代码就宣称工程师页面已新增完整的“一键生成、导入、运行”交互；若生成结果仍是研究函数或优化骨架，也不会自动变成完整交易策略。

## 当前可用 SDK

导入名为 `mquant_api`；实际代码位于 `platform/quant-factor-platform/backtest/python-runtime`。

| 接口 | 当前能力 |
| --- | --- |
| initialize / handle_data | 初始化一次、收盘后日线回调；初始化和模块加载不能下单 |
| get_history | 原价 1d；按证券、时间返回记录，带来源及可见时间；缺字段或预热不足报错 |
| get_current_data | 当前决策时点行情；空合格股票池返回空视图 |
| get_universe | 数据集实际具备的逐日历史成员，不使用最新成分回填 |
| order / order_target | 增量股数 / 目标股数；相同有效目标去重 |
| order_value / order_target_value | 增量金额 / 目标市值，单位人民币元；按决策价换股后交原账户撮合 |
| cancel_order / get_orders / get_trades | 本次运行的独立撤单、委托及实际成交 |
| log / print | 结构化策略日志；print 不污染 JSONL 通信 |

财务数据、分钟线、复权历史、run_daily 和其他生命周期回调未接入时，返回 `CAPABILITY_UNAVAILABLE`；没有 jqdata 兼容层。声明必需能力时，使用上述实际 API 名称，例如 `get_history`、`order_target_value`；不支持的声明在本次运行报错。

当前支持已有 2023—2025 年度数据与已验收短期日线区间的费用规则，实际日期仍须有完整快照。请求区间不截短。年度 SQLite 按日和窗口读取，不把约 5GB 数据复制到 Python 内存。数据供应商历史日线重建不等于逐字段原始发布档案，报告保留该限制。

正常交易约束导致的拒单返回回执并记事件；不能把“委托已接收”当作成交。当前账户不预冻结所有待买委托的估算现金，可用现金会在开盘实际撮合时再次核验，资金不足可部分成交或延期。账户和 data 是只读视图，策略状态放在 context.state。

## 中断、重复请求和结果

- 新回测仍使用统一替换调度：先进入 cancelling，停止 Python 容器/进程树并确认退出，再结束 Node Worker，之后才启动新任务。停止失败保留活动句柄，不能绕过继续叠加。
- Python 对比任务一次只运行一个隔离进程；对应 Node Worker 的 V8 老生代堆上限为 512MiB（不等同于总进程内存）。单次 Python 回调默认 30 秒，整项项目 Python 回测默认最多 1 小时；Python 输出总量默认 8MiB，单条宿主发送消息最多 32MiB。历史查询单次最多 200000 行，每只证券窗口最多 10000 条。
- 项目运行请求可带 `X-Backtest-Request-Id`。同一键和参数的重试查询同一任务，不重新计算；同一键参数冲突返回 `REQUEST_ID_CONFLICT`。这是服务进程内、最多一小时的幂等登记，服务重启后不保留。
- 普通项目运行沿用 `outputs/core-backtest/runs/{runId}`，运行记录以 `runtime=mquant.python-strategy.v1` 区分，保存冻结策略、源码/实现哈希、依赖版本、数据身份和完整结果。
- 实时对比调用同一源码执行层，每次重新计算，不调用项目报告归档器，不写对比报告或永久保存失败原因。取消对比也先停止 Python。
- 源码语法、缺依赖、运行错误和 API 异常保留文件名、实际行号与 Traceback。不能把历史失败当作下一次运行的禁用标记。

## 正式运行环境

默认只能用 Docker 隔离执行：无网络、只读根目录、非 root、cap-drop、no-new-privileges、64 个 PID 限制，默认内存 512MiB、CPU 1 核。只挂载 SDK 运行目录，不把行情数据库、服务器工作区或密钥挂进策略容器。

默认镜像为 `python:3.12-slim`；运行时 `--pull=never`，不自动下载镜像或安装依赖。策略需要 NumPy、SciPy 等包时，由运维提前构建包含已锁定依赖的镜像，再通过服务环境变量 `MQUANT_PYTHON_IMAGE` 指定镜像。建议使用不可变镜像摘要，运行报告记录实际声明依赖的安装版本。依赖不满足时直接报错。

在部署机器的项目根目录执行：

```sh
node tools/check_python_execution.mjs
```

该检查使用正式隔离入口加载 SDK、编译一条无交易的健康检查源码并顺序回调，不生成回测收益。只有输出 `status: ready` 且退出码为 0 才表示 Python 运行环境就绪；行情与策略依赖仍在实际任务核验。未找到 Docker、守护进程不可用或本地缺镜像时明确失败，不自动降级。

`trusted-process` 仅为开发测试构造参数，必须由服务器代码显式允许；它没有文件、网络或内存安全隔离，不能用于不可信策略。网页请求无权开启该模式。

## 验证与范围

最终联合回归共 129 项测试全部通过，日志为 outputs/audits/python-execution-20261212/tests.log。自动测试文件：`platform/quant-factor-platform/tests/python-execution.test.mjs`。覆盖全新 ID 的不同源码、不等权真实委托、增量/目标/撤单、T+1、数据可见性、原始异常、死循环、入池后真实 Worker、HTTP、幂等请求、年度窗口、实时对比、取消和终止失败。

另在现有已验 SHA 的 2026-11-02 至 2026-11-27 行情快照上，执行了已知健康验证策略：20 次日线回调，产生 1 笔模拟成交，账户核验通过。证据为 `outputs/audits/python-execution-20261212/real-snapshot-smoke.json`。此项只证明执行连通性，不是用户策略的收益验证；开发机使用明确的受信任测试模式。

原结构化组合、核心日线、年度账户及任务替换回归单独验证。旧组合测试样例补齐了原有必填 signal_contract；正式成品校验没有放宽。Docker 容器实跑、生产依赖镜像、服务器部署及工程师页面的一键交互不在本次已验收范围。
