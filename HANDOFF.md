# M-quant 开发交接记录

## 最新开发：重启核验状态恢复与自动日K增量包（2026-12-07）

实现`9f8dd37b`和显示修正`2a34439b`已合入主分支；正式平台已于2026-12-07约21:47健康重载。重启后399只、随后1127只都是新复核轮次中断时的进度，原数据未丢。上一完整轮次`122e2426f56541b8823ae65fb54045d7`处理5582只，通过5568只，14只待核实；5571只已发布历史可读，其中920023、920171、920726保留12月4日。首页与扩量卡统一显示已保存核验，当前复核进度另列，不把已处理数或包内股票数当作全部通过。

每个完成或部分完成轮次自动后台生成`data-bundles/paper-unified-history/daily/`增量包，原17个ZIP不改写；启动时自动核验并导入。跨机器数据以已推送的包为准，拉取后重启/启动平台即可导入，不需要再从供应商拉取已核验数据。包不含账户、委托、凭据、进程锁或原始HTTP响应。采集每100只或10秒保存断点，未切索引但已核验的不可变覆盖层可按回执校验恢复。

首个快照`83a25502710ed7ed67ccb241ec5bdbfb35b034f82da2620bd7500b00fc87ccac`，2个gzip分包3351261字节，另有SHA清单。从Git提交导出后在空目录离线恢复5571只、6250652条已发布日K通过，重复启动与隔离账户保护通过；73项Node回归、21项Python检查通过。正式浏览器1440/390宽度、14项异常显示及自动包状态均通过；21只在线日/月K抽查一致，首屏100只，原机20份账户相关文件在部署前后哈希均未变。详情：[自动日K数据包](docs/daily-data-bundle.md)。

## 最新开发：回测联动日K模拟（2026-12-07）

实现`6ffaec6d`及日K兼容修复`e3a0c68e`已合入主分支，本地平台已于约20:41健康重载；正式在线21只日/月K抽查一致，20份旧账户相关文件哈希不变，部署后23项定向测试通过。

已实现独立历史策略回放，入口 `/paper/backtest/`；模拟盘导航和核心回测成功报告均有链接。创建时从成功回测归档导入配置，固定数据、策略、规则和代码身份，独立worker重算；逐日推进，只展示并导出游标当日以前的账户、信号、委托、成交与对照。新账户保存在 `outputs/live-market-data/paper-backtest/`，不改旧账户或来源绑定，不启用分时自动采集。

首版支持核心量价、K线辅助确认两条日线策略，已验证实际300只/20交易日快照。年度SQLite仍缺失；组合及其他策略暂不接入。旧K线辅助归档的公式SHA与当前执行器不同，已明确要求重跑，禁止放松版本检查。测试账户全部位于隔离QA目录，正式模块不预建用户账户。

上线复核发现旧发布回执与新候选增量索引不一致，会阻断此前合格历史。已修复为按发布SHA读取不可变版本，全部哈希/日期/OHLCV门槛保留。5571只已发布股票本地逐股读取通过，含5568只12月7日通过名单及920023、920171、920726三只保留12月4日版本；37项相关读取回归通过。没有改写账户或原始数据。

详见 [功能、存储、接口与验收](docs/paper-backtest-bridge.md)。新模块10项测试与最终定向16项通过。扩展回归中的48项组合策略失败已在未修改主分支复现；记录在QA `baseline-assembled.log`，未宣称全部回归通过。

此前旧日K轮次的一次性完成保护器已于20:22:11返回published，回执stocks=5568、total_stocks=5571、目标2026-12-07、account_writes=0，随后正常退出。后面的waiting描述属于历史状态，不能据此重复启动保护器，也不能把该回执当作5582全部通过。

更新时间：2026-12-07（Asia/Shanghai）。本节优先于后续历史记录。

## 当前阶段：日K优先，分时自动采集封存

用户要求暂时封装分时自动采集，优先发展日K，并在不增加接口错误风险的前提下尝试扩展配置。已部署实现 `04b61173` 和 `223a5f08`，基于远程 `3eeb3ba6`，保留年度回测缓存和投资大师研究台更新。

日K优先自选设为100只（使用priority=0），通过平台预览/保存接口把股票库版本6升级到7；原有优先股票保留。旧观察日线50只、报价100只、分钟50只、核查3只的勾选完全不变，折叠保留。全市场日K范围仍为5582只，自选扩展只影响后续核验顺序，不会重复扩大全市场名单。

分时自动采集及自动补采已在配置、控制器和Python入口封存，共享报价自动启动也受保护；误触分时自动开关正常返回accepted:false，不启动供应商请求。当前界面主视图突出日K，分时卡片默认折叠，缓存及手动读取保留。

日K新策略为：2并发起步，至少20只实际请求通过且无来源错误后可升到3；任一来源请求错误回退到2，同轮不重新升档；403/429立即熔断。日K任务共享请求间隔仍不低于0.6秒。还减少了基包重复读取，并改为有界任务队列。没有宣称已实测提高在线吞吐。

当前旧轮次 `122e2426f56541b8823ae65fb54045d7`、PID 15964保持运行，未中断或重复启动。该进程载入的是旧配置，新自选与并发策略在后续轮次生效。平台托管服务已重载并健康；此前关于“服务未重启”的段落仅属于历史记录。旧轮次的一次性发布完成保护器继续等待锁释放，不能把waiting状态当作已发布。

验证：Node199项、Python103项通过；浏览器18个子页及三档屏宽通过；正式接口确认封存保护与100只优先配置。18只代表性股票读取一致，20份账户及相关文件哈希不变。证据：`outputs/live-market-data/qa/daily-focus-20261207T111350Z/`。

详细说明：[日K优先与分时封存](docs/daily-focus-20261207.md)。本轮只同步代码与配置，没有打包上传尚未完成的最新日K数据包。

## 此前界面重构与发布衔接记录（保留历史）


部署结果：兼容恢复 `9a2a715f`、界面主体 `447d883f` 已合入主分支并上传，已核对GitHub的main与本地提交一致。5555正式页面18个子页验证通过，18只代表性股票再次读取一致，23份保护文件哈希仍未变化。后续小幅文案与表头修正随本次交接提交。

## 当前界面改造

用户确认代码上传已结束，允许检查、合并并上传本轮改造。数据采集中心重构为数据总览、采集配置、采集任务、数据目录、质量检查、行情查看六模块，18个子页。股票表拆为独立小卡片，正文13px、行高41px、名称输入28px、局部滚动最高360px；保留原生配置、采集与读取功能。

详见 [模块、操作边界与验证说明](docs/collection-workspace.md)。改造基于上传后的 `6287156c`，保留严格策略生成和策略比较修复。后台刷新覆盖股票草稿的问题已修复，迟到的预览和保存响应也受编辑版本保护。

## 日K与模拟盘兼容

外部Git重置曾清除29个已跟踪未提交改动及3个未跟踪文件。恢复提交 `9a2a715f` 补回日K发布器、已发布股票读取、发布指纹检查、来源刷新和扩量门槛。没有整体回滚上传后的server或app文件。

这是选择性恢复，不代表此前29项本地修改全部恢复。共享报价休市快照标识对应的旧`market-center.mjs`本地改动未完整恢复到磁盘；当前未重启的正式服务仍保留该模块。后续重启前应另行核查这项展示差异，不能把本轮模拟盘日K读取验收当作所有历史功能的重启验收。

2026-12-07 18:30日更已使用旧Python进程启动，轮次 `122e2426f56541b8823ae65fb54045d7`。为这个轮次启动了等待文件锁释放的一次性完成保护器，验证指定轮次的实际回执与指纹后衔接发布；后续轮次直接使用恢复后的代码。不得将该任务的运行状态或保护器的waiting状态描述为已发布。

保护器报告：`outputs/live-market-data/qa/collection-ui-20261207T093430Z/legacy-publication-guard.json`。它不请求行情、不写账户，最多等待3小时，异常会记录失败；详情和脚本见模块说明。正式Node服务未因界面改造重启。

当前最近完整发布仍为5569只、目标2026-12-04；12月7日结果以实际任务回执为准。本轮已验证18只代表性股票本地reader与在线日/月K一致，包含13只未通过目标日核验但历史可读的股票；首屏100只，23份保护文件哈希未变。没有重新进行全部5582只的逐股验收。

## 验证与证据

20个相关Node测试文件192项（191通过、1项因Windows符号链接权限跳过），Python9项通过。Edge浏览器验证18个子页、8个旧入口、5种内嵌分区及1100/768/390三档屏宽，零页面异常；配置保存使用浏览器拦截，不写正式数据。一次性完成保护器3项隔离检查通过。

本轮证据：`outputs/live-market-data/qa/collection-ui-20261207T093430Z/`。包含browser-validation.json、paper-readback-validation.json、final-node-tests.log、截图及protected-before.json。代码提交不包含运行数据或账户。

部署目录为 `E:\M-quant`，实际仓库为 `C:\Users\34877\Documents\GitHub\M-quant`。系统Git直连GitHub暂不可达；本轮通过当前系统已启用的本地HTTP代理 `127.0.0.1:7897` 做单次Git同步，不改全局Git代理配置。合并后须核对origin/main与HEAD，不能仅凭本地commit宣称上传成功。

禁止在Windows使用Python `os.kill(pid, 0)` 检测存活，使用锁文件、状态文件或只读Windows查询。

## 2026-12-06及更早历史记录


更新时间：2026-12-06（Asia/Shanghai）。本文件记录日 K 扩量、采集中心整合和模拟盘同步的最新开发状态。数字为本次交接时的快照，继续开发前应重新读取运行状态。

## 最新状态：全量获取池 5582 只，实际发布 5569 只

本轮已通过现有入口将日 K 获取池从 1000 只扩到完整名单 5582 只（新增纳入 4582 只；相对初始 50 只累计扩展 +5532）。采集已处理全部名单，实际通过和发布 5569 只，另有 13 只未通过目标日核验。当前 state 为 `partial`、scope_complete 为 `false`，不得表述为全量全部通过。

| 项目 | 本轮已验收值 |
| --- | --- |
| 最近目标交易日 | 2026-12-04 |
| 获取池 / 已处理 | 5582 / 5582 |
| fresh / stale / failed | 5569 / 13 / 0 |
| 模拟盘实际发布 | 5569 只；较上轮新增 4569 只 |
| 首屏载入 / 其余已发布可搜索 | 100 / 5469 只 |
| 已发布股票本地 reader / 在线 API 逐股读取 | 5569 / 5569 只，错误 0 |
| 已发布历史日线 / 月线 | 6,243,830 / 315,429 条 |
| 仅历史可读、未纳入本轮发布 | 13 只；不补造目标日 K 线 |
| 完整名单可读取合计 | 5582 只，须保留逐股实际末日差异 |
| 不可变基包 / 仅覆盖层记录核验 | 5581 / 1 只；manifest 未变 |
| 账户相关保护文件 | 20 份，哈希未变，无新增账户文件 |
| 最后采集完成时间 | 2026-12-06T22:32:47.697988+08:00 |
| 全量逐股读取验收时间 | 2026-12-06T14:40:59.631Z（UTC） |
| 当前发布 run ID | `162a526e84e543e496ddc01adef2bde8` |
| 阶段 / 本阶段通过天数 | 4（配置 0 表示全量） / 0 |

目标日未通过名单：

| 股票 | 采集状态 | 实际最后日线 |
| --- | --- | --- |
| 002717 *ST岭南 | stale | 2026-10-12 |
| 603213 镇洋发展 | stale | 2026-12-03 |
| 688059 华锐精密 | stale | 2026-11-30 |
| 688496 *ST清越 | stale | 2026-09-10 |
| 920201 百瑞吉 | stale | 2026-12-04 |
| 920261 一诺威 | stale | 2026-12-04 |
| 920266 生物谷 | stale | 2026-12-04 |
| 920475 三友科技 | stale | 2026-12-04 |
| 920523 德瑞锂电 | stale | 2026-12-04 |
| 920553 凯腾精工 | stale | 2026-12-04 |
| 920640 富士达 | stale | 2026-12-04 |
| 920819 颖泰生物 | stale | 2026-12-04 |
| 920885 星辰科技 | stale | 2026-12-04 |

13 只未通过记录分为 4 只缺少目标日记录及 9 只北交所来源差异；后者在目标日已有历史，但近期重叠日存在 OHLCV 差异，未覆盖原基包。其中 002717、603213、688059、688496 的停牌或终止上市公告依据保存在本轮 `official-gap-review.json`，仅用于说明其历史缺口。不得将全部未通过记录一律解释为停牌。公告未导入为采集回执，fresh、完整名单、指纹和发布门槛均未放宽。历史可读取并不等于目标日已通过核验或可成交。新股 920319 原无基包，本轮以校验后的不可变覆盖层读取；是否完整五年历史仍按实际区间说明。

本轮证据目录：`outputs/live-market-data/qa/daily-full-2026-12-06T12-58-52-110Z/`。主要文件：

- [逐股读取验收结果](C:/Users/34877/Documents/GitHub/M-quant/outputs/live-market-data/qa/daily-full-2026-12-06T12-58-52-110Z/acceptance.json)：已发布名单全部通过本地 reader 与在线 API 对比、日期去重、量额及基包/覆盖层校验；另检查未发布股票的实际历史读取。
- `before.json`：本轮开始时新建的账户、发布名单、完整名单和 manifest 基线；扩量前索引另存副本。
- `during-acceptance.json`、`midrun-readback.json`：原有 1000 只在扩量期间完整可读，另有中途服务、账户和窗口外读取复核。
- `verification-status.json`、`verification-results.json`、`verification.log`：开始最终验收时的采集快照及逐股检查日志。
- `source-conflicts-final.json`：9 只来源差异股票逐日对照的腾讯原始值、新浪原始值与原基包，保留冲突及来源拒收原因。
- `monitor.jsonl`、`qa-guard-interruption.json`、`recovery.json`：进度和中断恢复证据。

本轮首次 run `d6e4bea328a34818a11fb3db8d8d8b41` 在已处理 2305 只（2304 fresh、1 stale）后，被新增 QA 等待脚本错误使用 Windows 下 `os.kill(pid, 0)` 中断，退出码 0。该错误已向用户说明并修正，等待脚本改为被动读取状态与锁文件，所有进程信号探测已移除。既有自动调度接续运行并复用完成回执，没有重复推进阶段或改写账户。禁止在 Windows 监控中再次使用此类 Python 信号探测。按回执证据理解各轮请求数，不得把最后自动重试的 requests 当成本轮累计请求。

采集参数保持启用、北京时间 18:30、2 worker、全局 0.6 秒请求间隔。业务代码及原有未提交改动均保留；未提交、未推送。当前已在最后一个全量阶段，后续继续日更及名单刷新，不再手动 expand；未通过股票继续保留缺口，不能为完成率填造 K 线。运行数据仍被 Git 忽略，跨机器迁移须另行分发运行索引、覆盖层和回执。

以下保留上轮 1000 只的阶段记录，作为历史参考；本节优先于其中的数量和后续扩量建议。

## 1. 上轮 1000 只阶段记录

- 本轮继续扩量需求已完成：日 K 获取池由 500 只扩至 1000 只，模拟盘已发布 1000 只；相对初始 50 只累计扩展 +950 只，采集中心沿用已有数量面板。当前没有尚待执行的用户需求。
- 实际代码仓库是 `C:\Users\34877\Documents\GitHub\M-quant`；聊天工作目录 `E:\M-quant` 是部署与启动目录。不要在部署备份、`latest` 或 `checks` 副本里修改业务代码。
- 当前分支 `main`，HEAD 为 `a0ca4a1d`（`docs: record daily rollout deployment and GitHub sync`），本地显示落后 `origin/main` 6 个提交。本轮接手时已有 29 个已跟踪文件修改和 3 个未跟踪文件，均保留；本轮只更新交接文件并新增被 Git 忽略的运行验收证据，没有改写业务代码、提交或推送。
- 下一阶段为全量，规模以实时完整名单为准（本轮 5582 只）。本轮仅通过已有手动入口推进到 1000 只，没有启动全量扩张。已有自动调度配置仍保留，满足 3 个不同目标交易日的成功门槛后可自动推进。
- 以下“当前状态”优先于旧日期的进度说明。`docs/intraday-handoff.md` 是较早的分钟与报价开发记录，其中股票数、入口和开关不能当作当前状态。

## 2. 目录、启动和服务

| 用途 | 位置 |
| --- | --- |
| 代码仓库 | `C:\Users\34877\Documents\GitHub\M-quant` |
| 平台代码 | 仓库下 `platform/quant-factor-platform/` |
| 部署配置 | `E:\M-quant\deployment.json`，其中 `repository` 指向上述仓库 |
| 启动 / 停止 | `E:\M-quant\Start-MQuant.ps1` / `E:\M-quant\Stop-MQuant.ps1` |
| 桌面入口 | `C:\Users\34877\Desktop\M-quant.lnk` 调用启动脚本 |
| Node | `E:\M-quant\runtime\node\node.exe` |
| Python | `E:\M-quant\.venv\Scripts\python.exe` |
| 本地服务 | `http://127.0.0.1:5555` |
| 运行数据 | 仓库下 `outputs/live-market-data/` |

本轮通过现有服务的已登录 API 执行扩量、状态检查及逐股只读验收，健康接口返回 `ok: true`；未重启服务，服务 PID 11928、实例 ID 保持一致。启动脚本通过 supervisor 托管服务，不要另起一个 `server.mjs` 与现有端口争用。API 通常需要本地登录，登录入口为 `POST /auth/login`；重启会使已有会话失效，交接文件不保存访问口令或会话。

## 3. 上轮 1000 只阶段验收快照

| 项目 | 已核对值 |
| --- | --- |
| 日 K 获取池 | 1000 只 |
| 初始日 K 池 | 50 只 |
| 较初始累计扩展 | +950 只 |
| 本轮新纳入扩量核验 | 500 只，原有 500 只保留；新增股票的 500 份证据及 1000 份来源响应记录均已核对 |
| 当前阶段核验 | 1000 / 1000；stale 0、failed 0 |
| 模拟盘发布索引股票数 | 1000 只 |
| 模拟盘初次载入窗口 | 最多 100 只，其余已同步股票可搜索并逐只读取 |
| 本轮目标交易日 | 2026-12-04，星期五 |
| 完成时间 | 2026-12-06 20:50:23，UTC+08:00；逐股验收完成于 20:51:28 |
| 日更完成轮 run ID | `402752eb4dec4c3799d9932968c0d300` |
| 完成轮外部 HTTP 请求 | 780 次；仅为自动续跑完成轮的计数，不代表含中断轮的累计请求数 |
| 本轮新增 K 线 / 补字段 | 0 / 0；基础历史原本已覆盖目标日期 |
| 模拟盘逐股读取验收 | 本地 reader 和在线 API 均通过 1000 只；日线 1,165,337 条、月线 58,804 条，无读取错误或重复日线日期 |
| 本轮验收账户保护 | 扩量前新建基线的 20 份账户文件哈希均未变，无新增账户文件 |

2026-12-06 是星期日，因此本轮核对截至 2026-12-04 属于预期。不要把 1,165,337 条已有历史日线说成本轮新增下载，也不要把完整证券名录数量、日 K 获取池、共享报价目标和首屏载入数量混为一谈。当前阶段完成不代表全部 A 股都已纳入持续日更。

本轮首次手动扩量 run `c3e7a6628df04f1db65f05f02d6ded12` 在已处理约 610 只后中断；具体退出原因未保存在已捕获的日志中。现有自动调度于 20:42:21 接续，复用 610 只回执（原有 500 只及本轮先前核验的 110 只），再核验其余 390 只并完成发布。未重复推进阶段，也未手动绕过门槛。`recovery.json` 和 `monitor.jsonl` 保留了恢复证据。

扩量期间额外逐股验证了原 500 只的本地 reader 和在线 API，确认旧发布仍可读；扩量完成后重新验证全部 1000 只。新增且位于首屏外的 `001285`、`002201`、`002480` 已通过真实在线搜索、单股读取和 DOM/Canvas 桩下的日/周/月/季/年及 7 种指标计算，无账户写入；这不代表浏览器截图目视验收。原 500 只验收报告保持未覆盖。

## 4. 已实现功能与代码位置

本节路径相对代码仓库；前端与 Node 文件除特别注明外均位于 `platform/quant-factor-platform/`。

| 功能 | 主要文件与行为 |
| --- | --- |
| 日 K 分阶段扩量 | `all-market-data.mjs`、`tools/unified_daily_update.py`、`config/all-market-data.json`；阶段为 50 → 100 → 500 → 1000 → 全量，配置中 0 表示全量 |
| 模拟盘发布 | `tools/unified_daily_update.py` 的 `DailyUpdate.publish_paper()`；仅发布通过校验且指纹匹配的记录 |
| 模拟盘读取 | `paper-unified-history.mjs`、`paper-daily-update.mjs`、`paper-market.mjs`；校验基包与覆盖层后在内存按日期合并 |
| 采集后刷新模拟盘 | `source-refresh.mjs`、`assets/source-refresh.js`；统一历史源 `a-share-unified` 获取完成后等待发布并刷新数据 |
| 模拟盘界面 | `paper-terminal/assets/js/boot.js`；识别新的发布轮次，区分已同步数与已载入数，支持窗口外股票搜索读取 |
| 统一行情中心归入采集中心 | `assets/data-collection.js`、`assets/view-route.js`、`assets/app.js`、`index.html`、`server.mjs` |
| 休市报价识别 | `market-center.mjs`；有效收盘或午休快照与过期盘中报价分开，休市观察快照不作为可撮合报价；盘中 15 秒新鲜度门槛保留 |
| 新增扩展数量面板 | `assets/collection-expansion.js`、`index.html`、`assets/styles.css`、`assets/data-collection.js`、`all-market-data.mjs` |

统一行情中心正式入口为 `/#data-collection/market-center`。旧 `/market-center/` 自动跳转；`/market-center/?embedded=1` 用于内嵌原有界面。

“日 K 股票池扩展”面板常驻数据采集中心各子页顶部，显示当前获取池、相对初始扩展数、实际模拟盘发布数、本轮核验进度及数据日期。模块可见时每 5 秒读取状态，不主动请求行情供应商；读取失败保留上次数字并标示未更新；“查看日线更新”只切换子页。静态资源版本已更新为 `20261206-expansion-count`，旧页面可用 Ctrl+F5 刷新。

状态接口字段示例（下列数字为 1000 只阶段快照，当前值见文首）：

```json
{
  "expansion": {
    "initial_size": 50,
    "pool_size": 1000,
    "added_size": 950,
    "published_size": 1000,
    "published_target": "2026-12-04",
    "published_at": "2026-12-06T20:50:23.036022+08:00"
  }
}
```

`published_size` 来自持久化的模拟盘发布索引，不能由目标池数量代填。后续扩量运行中可以合法出现“获取池 1000、已同步 500”；应结合本轮 coverage、逐股回执及日期判断完成情况。

## 5. 数据流与运行文件

```text
腾讯 / 新浪等已有日线接口
  → tools/unified_daily_update.py 校验、合并及逐股回执
  → daily-updates/index.json + 不可变 overlays/
  → publish_paper() 发布 paper-market/daily-records.json
  → paper-unified-history / paper-daily-update / paper-market
  → 模拟盘 a-share-unified 数据源和股票搜索
```

以下均相对 `outputs/live-market-data/`：

- `all-market-daily/status.json`：本轮状态、覆盖数、目标日期、发布结果。
- `all-market-daily/rollout.json`：当前 stage_index 4、successful_days 0 及手动扩量历史。
- `all-market-daily/results.json`、`receipts/`：逐股来源核验与复用依据。
- `paper-market/daily-records.json`：schema 为 `mquant.paper-daily-records.v1`；含 `codes`、`last_codes`、`last_run`、`target`、`updated_at`，逐股保存指纹及回执信息。
- `unified-history/<code>.json`：历史基包，保持不变。
- `daily-updates/index.json`、`daily-updates/overlays/`：按哈希寻址的增量覆盖层，读取时验证哈希、基包指纹、日期和单位；同一股票同一天只保留一根日 K。
- `service/supervisor-status.json`：本地服务托管状态。

运行数据目录被 Git 忽略。仅提交代码不会迁移这些发布索引、增量、回执、验收证据或账户；跨机器交接需另行安排运行数据和增量分发。已有历史基包不能冒充包含新覆盖层的数据包。

## 6. 接口与扩量门槛

- `GET /market-data-api/all-market`：状态、`expansion`、`can_expand`、`expansion_size`。
- `POST /market-data-api/all-market`，JSON `{"action":"refresh"}`：更新当前阶段。
- 同接口 JSON `{"action":"expand"}`：门槛满足时仅扩到下一阶段，同时执行核验。
- `GET /paper/api/market?source=a-share-unified`：默认有界载入。
- `GET /paper/api/market?source=a-share-unified&code=000036`：窗口外股票逐股读取示例。
- `GET /paper/api/daily-universe?q=000036`：股票搜索示例。
- `GET /market-data-api/source-options`：数据源选项。
- `GET /market-data-api/source-refresh?source=a-share-unified`：统一历史源更新状态。

自动推进要求 3 个不同目标交易日通过，同日重复运行不累加。手动扩量须当前阶段已完成最近交易日核验、完整上市名单核验通过且无并行任务；按 `can_expand` / `expansion_size` 判断，不能仅改配置或数字宣称扩量成功。原始 `next_stage_size` 可能仍是当前自动阶段值，不应用它替代手动下一档字段。

配置保持 `enabled: true`、北京时间 18:30 调度、16:30 完整日线门槛、最多 2 worker、全局请求间隔 0.6 秒。分路分钟与报价采集、共享行情中心各有独立状态，不能由日更的 enabled 推断其他任务已开启。本次服务健康信息中的旧分路采集 `automatic_enabled` 为 false，日更配置仍为 true。

## 7. 验证结果、证据和复核命令

上轮 1000 只阶段重新运行以下 9 个 Node 测试文件（本轮未修改业务代码，主要新增真实数据全量验收）：**88 项通过，0 失败**；Python 日更测试 **9 项通过，0 失败**。

```powershell
Set-Location 'C:\Users\34877\Documents\GitHub\M-quant\platform\quant-factor-platform'
& 'E:\M-quant\runtime\node\node.exe' --test tests/all-market-data.test.mjs tests/collection-expansion.test.mjs tests/paper-daily-update.test.mjs tests/paper-market.test.mjs tests/paper-unified-history.test.mjs tests/source-refresh.test.mjs tests/source-refresh-ui.test.mjs tests/data-collection-sources.test.mjs tests/view-route.test.mjs
```

Python 日更测试从仓库根目录运行 `& 'E:\M-quant\.venv\Scripts\python.exe' -B tools/test_unified_daily_update.py`。本轮测试输出保存在下述独立验收目录中的 `node-tests.log`、`python-tests.log`。

扩量验收证据：

- 本轮目录：`outputs/live-market-data/qa/daily1000-2026-12-06T12-39-14-850Z/`。
- [1000 只完整验收结果](C:/Users/34877/Documents/GitHub/M-quant/outputs/live-market-data/qa/daily1000-2026-12-06T12-39-14-850Z/acceptance.json)：逐股本地/在线读取、500 只新增证据、账户保护、搜索及图表计算检查。
- [本轮账户及状态基线](C:/Users/34877/Documents/GitHub/M-quant/outputs/live-market-data/qa/daily1000-2026-12-06T12-39-14-850Z/before.json)：20 份账户文件哈希、原始 500 只发布名单、基包 manifest 哈希；同目录另存扩量前索引副本。
- [扩量期间原 500 只验收](C:/Users/34877/Documents/GitHub/M-quant/outputs/live-market-data/qa/daily1000-2026-12-06T12-39-14-850Z/during-acceptance.json)。
- 本轮 `verify.mjs` 为本次 1000 只及本轮基线编写，使用排他创建写入报告，重复运行会拒绝覆盖；后续应建立新的基线和证据目录。
- [500 只扩量验收结果](C:/Users/34877/Documents/GitHub/M-quant/outputs/live-market-data/qa/daily500-acceptance.json)：真实逐股读取、请求与复用数、账户保护、在线 API 验证。
- [逐股验收脚本](C:/Users/34877/Documents/GitHub/M-quant/outputs/live-market-data/qa/verify-daily500.mjs)：会写回上述验收 JSON；后续复跑应先保留原报告，并注意脚本当前固定 500 只及原账户基线。
- [扩量前账户哈希基线](C:/Users/34877/Documents/GitHub/M-quant/outputs/live-market-data/qa/daily500-accounts-before.json)。

扩展面板前轮已通过真实登录 API 与 DOM 桩联调；本次重新通过其自动化测试，真实登录状态接口已返回获取池 1000、扩展 +950、发布 1000。尚无该面板的浏览器截图目视验收，不要声称已完成截图或完整页面视觉验收。

`git diff --check` 在写入本文件前通过。Git 当前提示的 LF/CRLF 转换警告不等于空白错误，不要因此全局改写换行。

## 8. 后续工作边界与建议

1. 继续开发前先读此文件、最新 `git status` 和待改代码，保留本地未提交改动；本次未提交或推送。
2. 当前已进入全量阶段，继续使用最近完整交易日 refresh 和名单刷新，不再重复 expand；新证券随完整名单核验纳入。未通过的目标日记录必须单列，不填造停牌日 K，不把旧历史当成目标日已通过。
3. 新扩量开始前建立当时的账户保护基线；本轮 20 份及旧轮 19 份哈希分别只证明各自扩量期间未变，不能将用户之后的合法交易或设置改动当成损坏。
4. 不填造停牌日 K，不放宽未知停复牌、数据冲突或完整名单门槛；不把日线展示资格等同于策略准入或真实可成交资格。
5. 需要视觉确认时检查真实页面布局和刷新行为。获取池、已发布数量与首屏数量始终分别呈现。
6. 需要发布代码或迁移数据时单独处理 Git 提交和运行数据分发；不能将本地日更成功描述为已同步 GitHub。

可给下一位开发者的接续指令：

> 先阅读完整交接记录并核对实时状态，保留未提交修改。当前日 K 全量获取池 5582 只、模拟盘实际发布 5569 只，目标日 2026-12-04，另有 13 只未通过目标日核验但历史可读。已逐股验收已发布名单，20 份账户相关文件哈希未变。当前处于全量阶段，不重复 expand，不覆盖既有验收报告。
