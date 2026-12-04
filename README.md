# M-quant

量化因子策略研究与本地原型备份仓库。

2026-12-03：补采[另外50只报价股票的历史日线与今日分钟](docs/paper-quote-completion-20261203.md)。本机新浪综合报价/分钟/日线缓存均可读取100只，独立历史日线100/100只；自动分钟池仍为50只，金融街有3个内部分钟标签待补。

2026-12-03：模拟盘新增[完整悬浮信息、指针位置缩放与独立今日分时](docs/paper-chart-details-20261203.md)。日线成交额/换手率已贯通，盘后量额按来源实际支持显示；今日分时可选择来源并在窗口打开时每60秒刷新，不改变历史账户。

## 最新模拟盘：2026-12-04

已支持无需通达信的新浪独立不复权日线、单股/2—10股组合历史模拟、委托管理、日期推进撮合、账本核对与导出，以及明确的退出账户、取消新建、清空选择和股票搜索入口。通达信接口与原数据独立保留。另随仓库提供[50只新浪独立日线包和5,582只全A 2026日线/月K包](data-bundles/README.md)。完整拉取后启动后端，会校验并把缺失的全A观察数据初始化到本机运行目录；无需另行下载行情包或联网补这批历史数据。包的覆盖范围、恢复步骤与7只较早日期的情况见[数据包说明](data-bundles/README.md)。

**其他人首次使用请先阅读[模拟盘首次使用与服务器部署说明](docs/paper-source-isolation-20261202.md)。**

1. 完整拉取最新`main`，会同时获得`data-bundles/`中的约362 KiB历史ZIP及校验描述，无需另外下载、Git LFS或手动解压。
2. 使用Node启动或重启后端，服务自动校验并补齐缺失的新浪独立历史缓存；新安装默认选择该来源。初始化本身无需Python、通达信或联网。用同一个访问地址重新登录；已打开的旧页面需要刷新。
3. 核对“新浪独立历史日线”的覆盖与日期，从可用股票中开户。该包是历史初始数据；更新日期时再点击“获取最新数据”，这时后端需能访问新浪，并在实际Python环境中安装`requirements-market-data.txt`中的依赖；多环境可通过`PYTHON`指定解释器。
4. 远程/HTTPS服务器的模拟账户写入还需配置`MQUANT_PAPER_REMOTE=1`与`MQUANT_PUBLIC_ORIGIN=实际访问地址`，并在反代中保留Host；具体格式见上述部署说明。仅本机使用不需要开放此开关。

Git拉取本身不会运行程序，**首次启动/重启后端才自动同步历史包**。只补缺失文件，已有缓存、通达信数据、账户与账本均保留；股票池配置变化或包校验失败会提示原因，不强行导入。历史撮合使用固定来源和固定快照，不提供真实交易或订阅秒级行情。同一服务器目前是共享模拟工作区，尚未按登录用户隔离账本。未登录、远程写入未配置和数据源不可达应按页面提示分别处理。

## 数据采集中心基础版：v0.2.0（2026-11-27）

2026-11-27：新增独立数据采集中心、50股报价/分钟分流、股票管理库、日线历史准备与补采诊断、后台守护、日内K线与精简周月图、缩放平移及质量记录。完整功能、验证和秒级行情剩余工作见[本版发布说明](docs/releases/v0.2.0-data-collection.md)。

当前报价目标15秒、分钟目标60秒，实际频率及数据时效须看运行记录；分钟闭合规则仍未确认，正式分钟策略输入继续阻断。尚未接入订阅秒级行情。运行缓存、运行库、日志和本机凭据保留在本地；仅`data-bundles/`中的明确历史初始化包随版本上传，不含账户或凭据。

本次同步内容来自 Codex 工作区：

- `platform/quant-factor-platform/`：本地量化因子策略平台原型，默认服务端口 `5555`。
- `tools/build_yiwan_research_factors.py`：真实数据因子流水线，支持 CSV、完整 research pack、分批 batch JSON。
- `tools/yiwan-safe-batch-collector-console.txt`：低频防断分批采集脚本，每批落盘，避免中途 502 后白跑。
- `tools/yiwan-research-collector-console.txt`：早期完整采集脚本。
- `outputs/research-factor-pipeline/`：当前真实数据跑出的因子结果与摘要。
- `outputs/real-factors/`：早期单日 CSV 真实截面因子结果。
- `logs/`：工作日志和数据口径说明。
- `UPGRADE_LOG.md`：按 git commit 汇总的升级总账，优先看这个文件了解每次改了什么。

## 当前原则

所有因子研究必须依靠真实采集数据。没有未来收益标签时，不输出 IC、胜率、年化收益、Top 组合表现等验证结论。

当前可以真实计算：

- 专业版技术综合强度因子
- 专业版趋势排列因子
- 专业版量价确认因子
- 专业版 KDJ 动能因子
- 专业版 MACD 动能因子
- 专业版筹码健康因子
- 专业版日内强度因子
- 专业版拥挤风险因子
- 解释性子因子：收盘位置、K线实体质量、上影压力、爆量风险、筹码拥挤风险
- 华福证券 PDF 单根 K 线子集评分

当前暂不能完整验证：

- 价量共振情绪因子：需要每只股票至少 240 个交易日成交量。
- 低情绪反向因子：依赖价量共振有效值。
- 情绪系数加权 K 线因子：依赖价量共振和 K 线评分。
- IC、分组收益、胜率、年化收益：需要未来收益标签或多期价格序列。


服务器部署后的数据位置、共享范围、代码更新保护范围和当前备份风险见[服务器数据持久化与运行风险](docs/server-data-persistence-and-risks.md)。当前服务器本地持久化正常，但尚未配置异地自动备份。

## 运行平台

2026-12-01：新增[策略回测结果数据库](docs/backtest-results-database-20261201.md)。数据回测顶部可查询成功回测的21项指标，按自然年、年代和自定义区间对比并导出；后续成功任务自动存入本机 SQLite，保留参数、每日净值和数据版本。

2026-11-29：已接通[首条项目核心量价策略短区间回测](docs/core-strategy-backtest-20261129.md)。数据回测页面可在已验收历史沪深300窗口内重新执行原策略，查看账户、成交、21项指标和日志，并导出结果。

2026-11-29：数据回测已增加[短区间完整回测](docs/short-backtest-20261129.md)。独立验证策略支持真实日线驱动的成交、费用、现金持仓、21项指标、曲线、日志及文件导出；原策略仍保留各自数据准入。

每日行情更新已开启[沪深北全部A股日线自动更新](docs/all-market-daily-updates.md)，自动刷新上市名单、晚间更新历史档案并记录逐股覆盖与失败重试；原有核心50股票池继续生成仅记录的观察信号。配置、数据边界、Windows定时运行和后续分钟/秒级路线见 [日线自动更新说明](docs/market-data-updates.md)。

```bash
cd platform/quant-factor-platform
PORT=5555 node server.mjs
```

打开：

```text
http://127.0.0.1:5555
```

## 跑因子

单个 CSV、完整 pack、或 batch JSON 都可以：

```bash
python3 tools/build_yiwan_research_factors.py --input /path/to/yiwan-batch-or-pack.json
```

默认输出到：

```text
outputs/research-factor-pipeline/
```

## 分批采集

在 Safari 登录网站后，把 `tools/yiwan-safe-batch-collector-console.txt` 全文粘贴进 Console。

初始化：

```js
YiwanSafeBatchCollector.init({ maxDates: 20 })
```

每次跑一小步：

```js
YiwanSafeBatchCollector.collectTinyStep({
  delayMs: 2500,
  pagesPerRun: 2,
  maxIndicatorPages: 20,
  datesPerRun: 1,
  maxPages: 10
})
```

每跑完一步都会下载一个 `yiwan-batch-*.json`，中途失败不影响已经下载的数据。


## 全A年度回测引擎（2023—2025）

三年冻结数据库通过GitHub Release独立分发。服务器更新代码后可执行`python3 tools/install_annual_backtest_data.py --project-root /opt/m-quant`完成下载、断点续传、校验和安装，详见[数据包安装说明](docs/annual-data-release-install.md)。数据安装不等同于所有策略均可三年回测。

“数据回测”顶部提供全A连续年度入口，支持SQLite按日加载、跨年账户连续、逐年收益及公司行动账本。安装冻结数据后仍按所选参数检查历史成员、状态、公司行动和因子；未通过检查前不显示收益。实现、接口和验收边界见[年度引擎说明](docs/annual-backtest-engine-20261130.md)。
