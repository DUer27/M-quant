# M-quant Upgrade Log

> This file is the human-readable upgrade ledger. Every meaningful platform, data, factor, or strategy change should be recorded here with the matching local git commit.

## 2026-12-15 · 日K按需读取与中证500动态池核验

- **数据仓库**　沿用仓库总览和共享接口。模拟盘行情、策略筛选、回测输入审核和历史缺口检查共用已发布日K，按证券和日期读取。后台建好新索引并校验后再切换。索引缺失、损坏或版本不匹配时，重新核验对应的基包和增量文件。
- **中证500本地量价模拟**　v2.1 按选股日的 Baostock 成分核验最近 21 个交易日，排除停牌、当日 ST 和数据不完整的股票。至少 250 只合格才生成次日信号，最多 10 只，单只权重上限 10%。当日成分缺失时等待同步。旧版账户不自动换池，原研究策略的准入条件不变。
- **本机验证**　12 月 14 日发布的 5,575 只股票、6,280,924 根日K与原始文件逐股核对一致。中证500近 60 个交易日的读取测试各跑 3 轮，启用索引后，耗时中位数从 6.18 秒降至 1.27 秒，峰值内存中位数从 322 MiB 降至 251 MiB。该测量仅覆盖数据读取和核验。
- **回放结果**　12 月 14 日截面中，v2.1 有 422 只股票合格，生成 10 只目标股。v0、v1 和 v2 的选股及排序与优化前一致。321 项 Node 专项测试和 30 项 Python 采集测试通过，另有 50 项测试在原版本和本次版本均失败。详见[数据仓库与模拟策略说明](docs/collection-workspace-20261215.md)。

## 2026-12-15 · 模拟盘权益明细与更新日志

- `54e38b3c`　模拟盘权益曲线支持逐点查看权益变动、累计盈亏、区间成交和费用。
- `d70da1a4`　更新日志改由左下角按钮打开，保留搜索、月份筛选和原有书签。
- `e5388a1a`　补齐主分支历史记录，增加本机 Git 读取与离线快照。随后将平台版本号与提交日期分开显示。

### 平台版本划分

- 截至 `4e91bf2b`，主分支的 290 次提交（含 38 次合并）按功能和修复整理成 67 个平台版本。首版为 `v0.0.1`。2026 年 12 月 1 日，`98bba493` 在已有数据回测和模拟盘入口的基础上加入量化工程开发师，三个板块首次齐备，从这次更新起使用 `v0.1.0`。
- 版本按提交编号归组。同一天可以有多个版本，一个版本也可以跨天。日期按北京时间展示。平台日志独立编号，原有 Git 标签、模块版本和发布记录均保留。搜索 `v0.1` 可查看整个系列，搜索 `0.1.0` 可定位单一版本。
- 首次打开日志时，服务读取本机 `origin/main`。GitHub Desktop 获取主分支后，刷新页面即可看到新记录。新提交依次递增末位，以原始提交标题作临时说明。合并提交以及带有 `docs:`、`test:` 等前缀的配套记录归入前一版。已整理的分组和中文说明保留。读取过程不联网、不写入仓库。
- 未安装 Git、历史不完整或服务尚未升级时，页面使用离线快照。维护时在仓库根目录运行 `node tools/update_changelog.mjs`，在 `platform/quant-factor-platform/assets/changelog-versions.json` 中核对新提交分组、标题和摘要。如需合并同一功能的多个新提交，将它们移到同一条记录，再运行生成命令并以 `node tools/update_changelog.mjs --check` 校验。

## 2026-12-14 · 模拟盘独立账户、行情巡检与日K同步

- `deb7afed`　新增策略和 AI 独立模拟账户、自动模拟流程、全市场巡检与报价校验。改进分钟图、账户配置和内嵌导航。详见[自动模拟交易](docs/paper-automation.md)。
- `28558568`　补充 12 月 14 日三轮日K快照与九个增量分包。最新快照 `6536456f` 提供 5,575 只股票的历史，目标日 5,568 只通过核验。全市场核查范围 5,582 只，另有 14 只仍待核实。
- `9649ca00`　合并远端主分支，保留导入策略、可搜索更新日志、行情单股加载与压缩。已通过 652 项 Node 和 112 项 Python 定向测试。
- `181feff4`　沪深 300 K 线辅助确认与 MACD 动量策略新增本地模拟版本，支持复权日线研究、独立观察与准入复核。原策略的准入状态保持不变。

## 2026-12-14 · 模拟盘全A行情按需加载

- `f74b51a3`　行情观察首屏、切换和刷新均按单股加载。股票库独立分页，页面区分加载中、旧行情、读取失败和登录过期。行情响应根据客户端支持自动压缩。
- `f9b11c99`　数据采集中心的全A预览保留原有表格覆盖，使用轻量摘要。原有完整行情接口保持兼容。
- `263878ec`　两个进程同时初始化时，内容相同的不可变日K文件可安全复用。文件内容冲突仍会阻止导入。
- [部署和验收说明](docs/paper-market-loading.md)包含生效步骤、页面计数和本地限速测试范围。

## 2026-12-14 · 平台更新日志

- 点击左下角的「更新日志」小按钮，或访问 `/#changelog`，在屏幕中央打开日志弹窗。按版本、月份、关键词或提交编号查找更新，展开提交列表可查看提交时间、原始标题和 GitHub 链接。
- 首批记录来自 GitHub Desktop 仓库的 `origin/main`，截至 `c61249ed` 共 43 天、275 次提交，其中 37 次合并单独标记。按北京时间的 Git 提交日期归档，实际推送和部署时间可能不同。

## 2026-12-12 · 回测图表逐日生成与只读进度条

- 原项目回测及三银行示例在每个交易日完成撮合、估值和账本核对后追加当天曲线与账户摘要，明确标记为运行中阶段状态，完成后切换到正式结果。
- 生成期间进度条只读，鼠标拖动和输入事件均不能改变图表日期；播放、暂停、重播及速度锁定。历史回放只绘制所选日期及以前的曲线和坐标，不提前画出未来交易日。
- 失败、取消和替换任务后清除阶段曲线，迟到事件不影响新任务；预览只保留在活动任务内存中，不额外写入任务文件、报告或结果库。选股、费用、撮合和账户公式保持不变。
- 79项Node定向回归和9组浏览器检查通过，包含真实鼠标拖动不生效、完成切换、取消失败清理和390px手机布局。年度界面样例为明确合成数据，未推送或部署服务器。详情见`docs/backtest-daily-state-20261212.md`。

## 2026-12-07 · 三年回测复用成功的数据核验结果

- 原项目年度回测缓存数据库完整性与区间核验结果；同快照、日期和策略下调整资金、持仓、调仓和费用不重复全量扫描。数据身份、核验规则或区间变化时自动重验，失败或损坏缓存不放行。
- 配套保留年度K线策略独立因子计算入口，策略、历史股票池和因子读取模式隔离；实时对比入口明确禁用持久核验缓存，保留原本不写入运行文件的约定。
- 本地真实727日、约5.16GB数据库的数据打开与核验准备由247.091秒降至0.796秒，股票池与核验摘要一致、源库未变；不包含策略计算耗时，也不是服务器测速。
- 年度、核验缓存、项目路由、真实worker HTTP入口与报告加载40项定向测试通过。详情与测速证据见`docs/annual-validation-cache-20261207.md`。

## 2026-12-05 · 回测对比取消逐策略预验收禁选

- 按用户要求，池内17条策略全部可选并可共同提交，不再因旧可运行标记、参数未预加载或已准备区间而置灰；日期变化保留选择。
- 规则解析、真实输入加载和账户计算放到独立工作进程，缺数据/规则不支持/计算错误逐条报告，其他成功结果继续对比。普通参数错误和未知ID仍拒绝，不静默截短区间或换策略。
- 复用核心量价既有年度SQLite执行路径；对比仍不写历史结果库。浏览器实测17条同批运行：11月窗口8成功9报错，隔离Q4输入4成功13报错，无页面脚本错误。
- 详情与验证边界见`docs/comparison-runtime-errors-20261205.md`。

## 2026-12-05 · 策略池移出三个研究模块

- 按用户要求，将严格因子复测、市场资金状态仓位模块、华福局部情绪加权K线移出活动策略池和回测对比目录。
- 统一过滤主平台定义/信号、回测目录、实时对比及归档合并后的选择池，防止旧来源重新加入；研究代码和历史报告保留，完整K线辅助确认策略继续可用。
- 42项相关Node测试通过；隔离浏览器目录为17条，原8条短期及4条低拥挤路线重新运行均成功，无页面脚本错误和新增对比归档。详见 `docs/strategy-pool-removal-20261205.md`。

## 2026-12-05 · 历史字段补齐、盘后状态与五年全A数据分发

- 保存本地历史补齐为`5083816e`，以`e7fed0a1`合并远端`7546b918`等4个提交，保留最新工程师成品功能，未发生冲突。
- 五年全A合并历史共5,582只、6,258,863根日K、316,187根月K；新增成交额、日换手率各2,770,856条，独立盘后量额另补761天。2024年适用盘后数据齐全，2023年9月13日仍有1,857条真实缺口。
- 新增17个普通Git ZIP和逐文件校验索引，完整拉取后启动即自动恢复规范化五年日K和盘后补充。旧包未修改文件可升级，本机修改和账户保留；无需LFS或外部链接。
- 数据范围、剩余缺口、恢复步骤和最终同步验证见[本次工作备注](docs/本次工作备注-历史K线与GitHub同步-20261205.md)。

## 2026-12-04

### 六个日线组合接入短期回测

- 接入量价趋势质量、防守质量确认、均值回归质量、反拥挤回归、收缩突破、趋势回踩反转六路线，默认Top10、每5日调仓，复用现有账户、费用、任务和结果归档。
- 与原核心量价、K线策略统一使用2026-11-02—2026-11-27沪深300历史截面；独立补采并核对300只证券换手率，保留原核心快照及年度任务。
- 保留原组合公式与正负权重；新六组合得分以12位小数稳定处理数学同分。不使用未来收益筛选样本，不启用全样本市场分层，明确BaoStock重建与原AkShare样本的差异。
- 12策略真实HTTP/浏览器批量执行与自动归档通过；新增六路线支持窗口内子区间及不同资金、费用、持仓数和调仓参数。原Python独立核对及完整证据见 `docs/ohlcv-pool-backtests-20261204.md`。
- 全平台763项Node测试762通过，1项既有报价UI用例未通过；新增4项Python因果性/缺失输入测试通过。本轮验收运行隔离于正式结果库，未推送或部署域名。

### 已有策略池接入实际回测并完成本地验收

- 在原核心量价、K线确认之外，接入中证500低拥挤v0、v1、v2、v2.1，复用账户、费用、任务与结果库；正式池与草案池一并纳入回测目录。
- v0/v1使用真实JoinQuant历史因子切片，v2/v2.1使用原OHLCV代理与动态持仓规则。固定最新名单的事后选样及切片间成分完整性限制明确展示，不冒充无偏全历史策略结果。
- 修正动态持仓天数、旧仓卖出受阻时的最大持仓约束和689交易单位；切换/批量运行按各自股票池、基准及可用区间处理，保留共同资金和费用。
- 六策略真实worker与浏览器验收通过，产生实际成交、净值并自动归档到隔离结果库；原Python独立对照7511个得分、1551次动态持仓判断通过。新增8项策略池单测通过。
- 全平台756项Node回归755通过，仍有1项未修改的既有模拟盘报价UI用例失败，未标记为全部通过。资金流/财报按要求暂跳过，三个不完整研究/仓位模块按用户确认保留。
- 本地5555后端已重载并健康，独立年度计算进程保留；未推送GitHub或部署域名服务器。完整范围、区间和证据见 `docs/strategy-pool-backtests-20261204.md`。

## 2026-12-04 · 随仓库分发全A模拟盘历史包

- 将5,582只沪深北股票截至12月3日的1,222,406根不复权日线、66,270根月K及逐股清单打包为约38.2 MB普通Git ZIP；不使用LFS，不包含账号或凭据。
- 后端启动时校验整包摘要、索引、逐文件SHA、股票库与条数，只将缺失缓存同步到被忽略的本机运行目录；保留已有行情。`tools/bootstrap_paper_history.mjs`同时支持检查/初始化两套随仓库历史包。
- 4项新初始化测试通过，42项模拟盘行情、历史回放和全A图表测试通过；另通过两进程并发初始化回归、随仓库全包`--check`及JavaScript语法检查。首次初始化需有约166 MB运行空间，完整Git拉取包后首次启动才解包。
- 分发与恢复步骤、截止日期及7只较旧覆盖记录见[说明](docs/paper-a-share-bundle-distribution-20261204.md)。

## 2026-12-03

### 工程师真实生成状态与代码成品复查

- 移除未配置或模型失败时的固定演示兜底；模式标题按当前服务 API 状态更新，缺少正文、缺少配置及调用失败均显示实际原因，历史结果不再使本次失败误报完成。
- 只返回因子/骨架时提示“代码成品未完成”；完整成品新增代码预览及原样下载，继续由用户确认后送入既有回测策略池。
- 修正一般模型故障误标重复分析的问题；明确区分 409 重复、502 生成错误、503 未配置。
- 验证：34 项相关 Node 测试、11 组临时数据库浏览器验收通过，包括模拟模型响应经实际生成/规范化函数后的代码保存、下载、成品发布及各策略池同步。未在正式池写入测试记录。
- 用户确认 API 仅配置在域名服务器，本机未做真实模型调用；生成代码尚需执行适配及历史数据核验，未产生本轮真实回测。修改保存在本地，未部署域名服务器。详见 `docs/quant-engineer-strategy-pool-20261203.md`。

### 工程师生成策略直接加入回测策略池

- 工程师先将不同因子组合装入策略骨架，只有组合完成的新策略成品才可在独立成品区确认入池；骨架卡片与单独因子不提供入池接口。
- 新增组合成品协议、结构核对、独立保存和服务端发布接口，保留完整策略实现、因子权重及骨架版本快照；重复提交幂等，刷新后保留。
- 研究策略池、回测下拉框和结果对比池读取同一份记录，当前页面及同源其他标签页自动同步，保留原日期与资金设置。
- 尚未适配执行规则的生成策略如实显示待回测适配；不自动运行、不生成绩效，不改写原静态策略定义。接口与验证说明见 `docs/quant-engineer-strategy-pool-20261203.md`。
- 验证：30项相关回归及7组隔离浏览器验收通过，覆盖骨架隔离、成品确认、因子权重和骨架版本、刷新恢复、幂等、失败重试、跨标签页与手机操作；未写入生产测试策略。
## 2026-12-03 · 补采另外50只并展示100股行情

- 对100只报价股票中原来缺少日线/分钟的另外50只定向取数：新增12,500根新浪不复权日线（截至12月2日）、11,897个12月3日分钟点。49只返回238点，金融街235点；三个内部标签复查后仍未返回，保留缺口。
- 新浪独立历史入口按已选日线及报价名单读取100只；综合入口保留原前复权序列，缺失时读取明确标注的不复权历史，并可读取校验通过的同源今日观察缓存。实际报价/分钟/日线覆盖均为100只。
- 自动分钟池和基础日线池仍各50只，通达信及账户不变；未扩大后台自动频率。743项Node、273项Python及实际HTTP/50股多周期图表自检通过。说明与边界见[本批补采记录](docs/paper-quote-completion-20261203.md)。

## 2026-12-03 · 模拟盘悬浮信息、指针缩放与今日分时

- 悬浮框增加完整日期/星期、成交额、换手率和盘后量额；补全日线、分钟线及周月聚合的字段传递。缺失与真实0分开，区间换手率明确为逐日累计，新账户固定附加字段，旧快照保留。
- K线滚轮围绕指针时间缩放，柱中心间距限制24像素；稀疏长周期靠右紧凑显示，修正命中位置。单日分时弹窗也支持指针缩放、恢复全天，新增样本成交额。
- 独立“今日分时”支持新浪/东方财富选源、手动获取和窗口内60秒刷新；按所选一只股票请求，复用缓存、合并并发、限制两任务及18秒超时，失败冷却并保留同日成功数据。今日观察不改写历史回放或账本。
- 740项Node、272项Python回归与空目录HTTP联调通过；页面实测新浪238个今日分钟点，东方财富失败明确提示。新浪日线50/50只重新获取，12,500根都有金额及换手率，截至12月2日；未获盘后量额，不声称秒级或盘中持续稳定验收。详见[本批说明](docs/paper-chart-details-20261203.md)。

## 2026-12-02 · 随Git下载的50股历史包与自动初始化

- 功能提交`063745ff`；同步合入远端`960bbaf7`，保留量化工程师蓝图及原始资料预览/下载更新。
- 将50只新浪独立不复权日线存入`data-bundles/`，每股250根、共12,500根，截至12月1日。约362 KiB的ZIP使用普通Git追踪，不依赖LFS或外部下载；不包含账户、委托和凭据。
- Node后端启动时校验ZIP及成员SHA、来源、股票池、日期和OHLC，只补缺失缓存；保留已有行情、控制记录、通达信与账本。新安装默认选择新浪独立历史来源，明确标注随包历史而非实时采集；提供独立初始化及检查命令。
- Git拉取后须启动/重启后端才自动同步，历史初始化无需联网、Python或通达信；获取新日期仍需实际采集环境。股票池改变、采集中或包损坏时保守提示，不重写原配置。
- 725项Node回归全部通过，其中11项覆盖离线导入、重复启动、旧文件保护、损坏/超限包、股票池变化、日期限制和并发初始化。空目录完整HTTP联调通过50股历史读取、默认来源、开户、委托、推进、账本及HTTPS Origin校验。
- 合并远端后再次通过725项回归；从全新Git检出验证ZIP完整、首次启动自动同步及无Python/通达信的历史回放。重启本机5555服务，141个原行情及账户文件SHA校验不变；既有50股新浪、50股通达信和当前账户正常读取，未创建生产测试委托。

## 2026-12-02 · 账户退出、取消选股与新浪50只日线

- 修复原退出按钮一直隐藏的问题，将“退出当前账户”移到模拟盘工作台右上方；仅关闭回放界面，保留账户、持仓与挂单，并可继续原账户。
- 新建准备阶段增加“取消新建账户”“清空已选股票”和名称/代码搜索；显示当前来源已读、可开户和配置数量，明确单个组合为2—10只，常见股票按钮只是快捷选择。取消准备不会中断已经开始的后台取数，也不会创建、删除或撤销已有账户及挂单。
- 本机新浪独立日线从3只试采补齐为50/50只，每股250根，共12,500根，截至12月1日。退出原固定股票池后可从完整来源选股；既有两股账户仍保持8月31日的固定回放快照。
- 714项平台Node回归通过，浏览器实测退出、50项选择、搜索、清空、取消；87个通达信数据及账本文件校验不变。其他部署的数据缓存不随Git同步，应自行点击所选来源的“获取最新数据”补齐。

## 2026-12-02 · 模拟盘来源隔离与首次安装可用性

- 通达信接口和原数据保留；新增独立新浪不复权历史日线入口，采集、缓存、状态和失败记录与通达信及原前复权观察数据分开。两页来源选择分为公网和通达信两组，不再默认强制回到通达信。
- 历史单股/组合账户按所选来源开户并固定快照，校验来源、复权和单位；禁止同一组合混用来源。保留旧通达信账本和快照哈希兼容，来源切换或再次取数不改写原账户。
- 首次空缓存显示取数引导；401明确提示重新登录、保留返回来源并暂停账户操作；修正“未读取成功却提示保留上次结果”的状态。远程/HTTPS模拟写入按显式服务端开关与实际Origin配置开放，默认仍为本机。
- 无通达信数据环境和损坏通达信缓存环境均通过新浪开户、委托、推进及账本核对；已实采平安银行、招商银行、贵州茅台各250根截至12月1日的日线，并在本地独立入口展示。其余股票和其他部署网络需各自取数验收。
- 711项平台Node、269项Python回归通过；真实HTTP取数/开户和浏览器操作验证通过，原通达信数据及账本86个文件校验不变。详见[来源隔离与部署说明](docs/paper-source-isolation-20261202.md)。
- 同步保留远端`b39dee4f`的“不限在线会话”登录修复，联调脚本按最新登录规则核对。

## 2026-12-02 · 模拟盘与行情中心阶段保存

- 本地阶段提交`31e77bb0`后合入主线`da0dcac7`；保留量化工程师/因子/回测/历史管理/登录新功能和本地原生模拟盘，整合来源/历史页签，兼容本机后台健康检测。合并后701项平台Node、26项回测、266项Python测试通过。
- 保存模拟盘独立账本、历史与组合回放、委托管理、策略指令回执、连续模拟盘及来源统一入口。
- 新增单日分时弹窗、统一行情中心与可回退证券名录导入；报价扩至100只，分钟/日线各保留50只，管理库120条。
- 本机盘后双源各返回100/100报价，worker约2.09秒、启动至轮询确认约3.36秒；不等于盘中稳定实时验收。494项Node和89项相关Python测试通过，未新增模拟委托或成交。
- 阶段说明与未完成边界：[2026-12-02阶段版](docs/releases/20261202-paper-market-data.md)。本地行情与账本按原忽略规则保留，不上传为示例。
## 2026-12-01

### 回测对比增加逐柱展开的指标图表

- 同区间、年度、年代和完整回测对比接入通用柱状图；默认收益、回撤、胜率、盈亏比、夏普与索提诺，可分类查看20项数值指标。
- 柱子逐个展开，支持暂停、继续及重播，滚动可见后播放；负数向下、缺失值标注原因，手机多策略在图内查看。
- 直接绑定对比接口，新策略有真实回测结果后自动套用，不逐个定制图表；保留原保存、同区间校验、不可用提示和CSV导出。
- 7项模型、12组图表浏览器与原结果库验收通过；当前网页3条真实运行的图表数值与接口一致。详见 `docs/backtest-comparison-charts-20261201.md`。

### 项目与年度回测统一使用日期回放

- 将三银行曲线回放提取为通用组件，接入项目策略区间回测和全A年度回测，后续相同入口的策略沿用统一展示。
- 收益与回撤都按日期展开，支持暂停、重播、日期拖动及最高64倍速；切换图表保留回放位置，参数变化停止旧动画。
- 手机标题显示实际策略名称，所有结果保留完整静态导出；年度数据准入及实际验收状态不受展示更新影响。见 `docs/backtest-chart-playback.md`。
- 验证：10组通用及11组三银行浏览器检查、平台测试和26项回测测试通过；当前网页回放正常。年度图表使用内存合成样例验收，不作为真实年度收益发布。

### 三银行短期回测曲线增加日期回放

- 三银行验证示例的收益及回撤曲线按交易日期逐步展开，增加游标、当前日期和收益/回撤读数。
- 默认每0.5秒推进一个交易日；支持暂停、重播、0.5—4倍速和日期拖动，切换图表保留位置，手机图表单独适配。
- 折叠、离开可视区域或切到后台时暂停计时；减少动态效果模式默认展示完整曲线。
- 这是已完成结果的历史回放，不修改策略、成交、数据或整段指标；静态SVG导出保留完整曲线。
- 验证：11组只读浏览器检查通过，覆盖回放、暂停、调速、日期拖动、历史恢复、完整导出和桌面/手机布局，无脚本错误。

## 2026-11-29

### 首个量价策略信号适配与财报接口预留

- 核实策略池已有JQ质量利润流动性财报型策略，保留定义并暂缓；首版优先现有日线量价，其他资金、分钟和情绪路线分别标注待适配。
- 为核心量价趋势策略实现 `describe / initialize / onBar`，复用已有门槛、权重与平均秩规则，输出候选和调仓意图；拒绝未来、过期、异快照和缺失因子，不自动填补。
- 分离量价与 `getFinancialsAsOf` 预留接口，按公告和版本可见时间过滤财报；纯量价流程不读取财报，缺少财报提供者不阻塞量价。
- 页面展示每条路线的适配状态，新增只读契约接口；当前仅核心信号适配完成，历史因子提供者与策略池账户撮合尚未接通，未产生本次收益或成交。详见 `docs/strategy-adapter-20261129.md`。
- 验证：250项平台、26项回测及4项导航通过；适配器/策略池相关18项，浏览器7组检查通过，现有服务健康且已返回本版契约。

### 接入真实项目策略池与历史档案准入检查

- 定位“研究与策略 → 策略池”，合并9条现有信号路线和4条补充定义，在“数据回测”中直接选择、查看代码来源并跳转原策略池。
- 对13条路线实际执行2009-01-01至2026-11-27的历史档案准入检查，按策略列出复权、历史状态、资金/财务/分钟字段和执行器缺口；保留原始数据门禁，不生成收益或成交。
- 原策略定义、旧报告、压测口径与新回测入口分开；真实交易执行仍未接通，不将检查记录称为成功回测。
- 验证：223项平台、26项回测、4项导航通过；桌面/手机浏览器验证实际列表、数据缺口、禁用运行及原策略池跳转。详见`docs/strategy-history-preflight-20261129.md`。

### 简化历史数据栏目标题

- 将数据采集中心的历史栏目标签和页面主标题统一为“历史数据”，移除标题中的年份；保留管理年份、筛选和原始数据。

### 配置本机登录自启与桌面一键打开

- 为当前电脑注册普通用户登录触发的`M-quant Platform Supervisor`系统任务，复用既有守护、有界恢复与去重逻辑；本机配置保存在已忽略的`tools/windows/deployment.json`。
- 添加桌面`M-quant`快捷方式，先启动/确认服务并等待健康检查通过，再打开网页。
- 修复安装器在部署目录与脚本目录相同时尝试自我复制导致中止的问题。
- 已验证系统任务启动、后台健康、重复启动保持同一实例，以及原采集配置和股票池哈希不变；未重启或注销电脑。详见`docs/windows-autostart-20261129.md`。

## 2026-11-28

### 接入2009年以来真实原价日线补采

- 独立任务合并沪深北证券主表与沪深退市名单，按真实上市区间下载2009年至已结束交易日的日线；新浪原始解码优先、腾讯分窗回退，来源和成交量单位分开保存，不填补或伪造缺失交易日。
- 页面增加真实下载进度、失败列表、暂停/继续和更新库存；后台进程独立于网页及平台服务，文件哈希支持断点复用，完成后自动更新库存版本。
- 新档案接入历史目录和2009年度筛选，保持原采集器与原价/复权口径隔离；实际下载未结束或仍有缺失时不宣称全量完成，不自动放行正式回测。
- 隔离源站零价异常行，保留其余真实记录；补采结束后逐文件核对SHA-256及年度计数，平台可查看来源失败与边界待核验清单。
- 本轮实际取得5864个历史股票代码、14936294条原价日线，2009年375066条；另2个代码仅保存完整区间停牌状态，3只已确认可转债排除出股票范围。351个起止边界仍待历史状态核验，不宣称逐日全市场完整。
- 验证：207项平台、26项回测、4项导航及25项Python补采/核验测试通过，共262项；5864个行情文件哈希全部通过，10条异常来源记录隔离。

### 增加2009—2026历史数据管理

- 在数据采集中心增加历史数据管理分页，提供18年库存卡、管理年份设置、股票/年份/频率/复权筛选、分页预览和覆盖清单导出。
- 独立工作线程只读检查现有日线CSV和分钟候选缓存，保存文件指纹与版本，支持进度、停止和中断识别；不自动联网、不修改行情。
- 区分管理目标、实际库存、格式问题与正式回测准入。未来日期不计入检查，历史成分/状态/公司行动及分钟闭合未完成前不放行回测。
- 验证：新增17项，平台193项、回测26项、导航4项共223项程序测试通过；具体能力和边界见 `docs/history-data-management-20261128.md`。

### 合并远端更新与本地回测修改

- 合并 `package.json` 中的测试入口，保留新版 `test` 和本地 `test:backtest`，沿用新版 `0.2.0` 版本与启动命令。
- 保留11月27日数据采集中心/分支整合记录和11月26日回测框架记录，按日期整理并移除冲突标记。
- 验证：176项平台测试、26项回测测试和4项导航测试通过，共206项；`package.json` 解析及主服务脚本语法检查通过。
- 本次只处理上述两份文件的合并冲突，保留原有暂存改动和stash；不提交或推送GitHub。

## 2026-11-27 · CC'text-version 分支整合

- 将`v0.2.0`数据采集中心合入新分支，保留收益映射、模型解释、研究智能体默认首页和主线策略控制台。
- 合并后157项采集层Python、12项收益映射Python和203项Node测试通过；重启后两组服务及行情缓存读取正常。
- 详细整合范围与边界：[分支整合记录](docs/releases/20261127-branch-integration.md)。原版本标签保持不变。

## 2026-11-27 · v0.2.0 数据采集中心

- 保存11月23日至27日数据层建设：日线自动更新、报价15秒/分钟60秒独立调度、来源诊断与有限恢复、独立补采、分钟证据与策略准入保护、股票库及历史准备。
- 新增独立采集中心和图表：涨跌/成交额概览、五档盘口、日内真实分钟OHLC、精简周/月聚合、量额切换、缩放和平移、历史视窗保留及周末排程说明。
- 增加普通权限Windows登录启动与独立后台守护，区分服务中断、来源问题和手动暂停，有界重试并保存事件。
- 合入主线`97823834`的内部策略控制台/搜索和统一Paper入口；独立模拟执行项目尚未安装，本仓库不宣称其已就绪。合并后157项Python及176项Node测试通过，守护重启及只读接口复检通过。
- 本版功能标注、实测范围、运行方式及距真实秒级行情的剩余工作：[发布说明](docs/releases/v0.2.0-data-collection.md)。
- 版本以Git标签`v0.2.0`定位最终同步提交；所有行情均为来源数据，模拟测试不发布为真实行情。正式闭合分钟K线及策略准入仍为0，不声明秒级行情或自动交易。

## 2026-11-26

### 整理日线与分钟回测后续建设方案

- 新增 `docs/backtest-framework-roadmap.md`，基于现有代码梳理数据、时钟、策略、撮合账户、后台任务、指标、图表和结果的关系。
- 明确先完成日线小区间完整流程，再验证分钟执行、自定义图表及一年性能；保留长历史、生产数据库和每日更新暂缓安排。
- 区分数据/信号/执行/展示频率，补充防未来数据、账户对账、任务取消和图像自动登记的验收要求。
- 本次为设计文档更新，没有开放分钟配置、实现交易引擎或生成回测绩效；不改变既有 JoinQuant 实测和策略晋级规则，暂不提交或推送GitHub。

### 移除旧结果复算，回归本次策略执行

- 按用户要求移除数据回测中的本地历史结果、旧净值导入及复算入口，同时删除对应列表/计算接口和压测适配器。
- 策略选择、区间设置与运行将和回测程序一体接通；引擎未接入前保持待运行、空指标和禁用的结果导出。
- 保留内部指标公式和图表导出组件，用于后续本次执行生成的结果；不读取旧报告替代本次回测。
- 增加独立交易日志弹窗，未来关联本次任务的信号、订单、成交、费用和未成交原因；当前无日志。
- 当前规范见 `docs/backtest-framework.md`，下面的旧净值工作台记录仅保留为变更历史。
- 验证：29项计算/接口/导航测试、10项浏览器检查通过；旧接口404，全部绩效保持为空，日志窗口可正常关闭。

### 数据回测改为UI与框架优先

- 恢复先前已完成但当前分支未包含的第1阶段契约和数据回测UI，保留现有模型解释与页面修改。
- 按用户要求暂不提交/推送GitHub，暂停历史补齐、每日更新和数据库优先排期。
- 增加独立21项指标运算、本地压测只读适配、JSON/CSV净值输入、年度/月度与持仓周期统计。
- 接入真实净值收益/回撤图，支持SVG、PNG、指标CSV和分析JSON导出。
- 数据缺失时保留不可用原因，不补造基准、已平仓记录或业绩；费用不在指标层重复扣除。
- 详细说明：`docs/backtest-framework.md`。此前数据源探测小样本保留作后续参考。
- 验证结果：31项计算/接口/导航检查与12项浏览器检查通过，四种导出生成有效文件，无页面脚本错误。

## 2026-07-10

### Import real JoinQuant latest-signal reviews and reach 2/2
- 在 JoinQuant 研究环境实跑并导入两份真实复核 JSON：
  - `核心量价趋势策略 v1 / 中波动小市值` 最新信号复核。
  - `AkShare高波动均值回归-中流动性观察策略` 最新信号交易可行性复核。
- 核心量价复核真实结论：
  - 2026-07-10 的 JoinQuant `valuation` 暂不可用，脚本回退到最近可用日 2026-07-09，并在 JSON 中记录回退原因。
  - 2026-07-09 市场状态为 `high_volatility`，小市值入选 7 只。
  - 结论：`promotion_signal_not_ready`，不晋级，不计入 2/2。
- AkShare 最新信号交易复核真实结论：
  - 信号日：2026-07-09。
  - 候选 15 只，JoinQuant 复核可交易 15 只。
  - 结论：`tradeability_review_passed`。
- 模拟观察运行包刷新后：
  - `jq_controller / 市场状态切换策略 v1` 可观察。
  - `akshare_local_switch / AkShare本地高低波动切换策略 v1` 可观察。
  - `jq_medium_vol_small_cap_core` 保持阻塞。
- 成熟策略矩阵刷新为 `target_met`，`ready_strategy_count=2 / 2`。
- Data honesty note: 本次所有结论来自 JoinQuant 研究环境真实输出和平台严格导入校验；没有生成收益、净值、成交、持仓或虚构晋级结论。
- Detail log: `logs/2026-07-10-real-latest-signal-reviews-2of2.md`

### Add conditional operations-pack promotion gate
- 模拟观察运行包接入 `核心量价趋势策略 v1 / 中波动/小市值` 条件晋级逻辑。
- 只有导入真实 JoinQuant 最新信号复核，且满足以下门槛时，才会写入 `jq_medium_vol_small_cap_core` 资金袖并计入 `2/2`：
  - `decision=promotion_signal_ready`
  - `market_regime=medium_volatility`
  - `target_market_regime=medium_volatility`
  - `target_market_cap_bucket=small_cap`
  - `selected_count>=10`
- 独立资金袖审计和成熟策略矩阵已识别核心信号复核导入数量，避免把候选路线提前包装成成熟策略。
- 当前真实状态仍为 `1 / 2`：尚未导入核心量价中波动/小市值最新信号复核 JSON。
- Data honesty note: 本次只增加晋级门禁和派生包联动；没有导入假数据，没有生成收益、净值、成交、持仓或晋级结论。
- Detail log: `logs/2026-07-10-conditional-operations-promotion-gate.md`

### Add core medium-small signal review import gate
- 新增核心量价中波动/小市值最新信号复核导入库：
  - `platform/quant-factor-platform/data/imported-core-medium-small-signal-reviews.json`
- 新增校验接口：
  - `/backtest-api/validate-core-medium-small-signal-review`
- 新增查询接口：
  - `/strategy-api/core-medium-small-signal-reviews`
- `/backtest-api/import-results` 已支持导入 `source=joinquant_core_medium_small_latest_signal_review` 的真实 JoinQuant 输出。
- 严格校验：
  - `strategy_id=core_volume_price_trend_v1`
  - `sleeve_id=jq_medium_vol_small_cap_core`
  - `selected_count` 必须等于 records 数量
  - ready 结论必须满足 `market_regime=medium_volatility`
  - ready 结论必须满足 `selected_count>=10`
  - records 中候选必须全部为 `market_cap_bucket=small_cap`
- 导入后只更新任务包状态，不自动写入运行包，不自动计入 `2/2`。
- Data honesty note: validate 测试只校验不写入；没有导入任何假复核记录，没有生成收益、净值、成交、持仓或晋级结论。
- Detail log: `logs/2026-07-10-core-medium-small-signal-import-gate.md`

### Add core medium-small latest signal task pack
- 新增核心量价中波动/小市值最新信号复核脚本：
  - `outputs/sources/joinquant/scripts/m_quant_core_medium_small_latest_signal_review_20260710.py`
  - 下载端点：`/strategy-api/joinquant-core-medium-small-latest-signal-review.py`
- 新增晋级任务包：
  - `outputs/paper-watch/results/core_medium_small_promotion_task_pack_20260710.json`
  - `outputs/_docs/core-medium-small-promotion-task-pack-20260710.md`
- 模拟观察清单新增“核心量价中波动小市值晋级复核”卡片，展示历史证据、通过门槛和下载入口。
- 通过门槛要求：`source=joinquant_core_medium_small_latest_signal_review`、`decision=promotion_signal_ready`、市场状态为 `medium_volatility`、小市值入选不少于 10 只。
- 成熟策略目标仍保持 `1 / 2`，该任务包只用于补最新真实信号，不生成回测或模拟盘结果。
- Data honesty note: 本次只生成 JoinQuant 真实数据复核脚本和任务包；没有生成收益、净值、成交、持仓、交易可行性或成熟策略晋级结论。
- Detail log: `logs/2026-07-10-core-medium-small-latest-signal-task.md`

### Identify mutually exclusive second-sleeve candidate
- 在独立资金袖候选审计中细分 `核心量价趋势策略 v1 / 中波动/小市值`：
  - 真实 JoinQuant 分层交易回测：样本 45、收益 43.30%、最大回撤 -9.34%、Sharpe 1.39、胜率 55.56%。
  - 与主控制器具备互斥基础：`市场状态切换策略 v1` 在中波动环境为 `cash_watch`，该候选只允许 `medium_volatility/small_cap`。
  - 当前结论为 `互斥候选，待晋级确认`，不计入两条成熟策略目标。
- 成熟策略推进矩阵的第一优先级调整为：确认是否将该路线晋级为第二模拟观察资金袖，并补最新信号和执行配置。
- Data honesty note: 本次只改变候选分类和下一步优先级；没有把该路线写入运行包，没有生成收益、净值、成交、持仓或交易可行性结论。
- Detail log: `logs/2026-07-10-mutually-exclusive-sleeve-candidate.md`

### Add independent sleeve candidate audit
- 新增 `独立资金袖候选审计`，专门判断哪些策略/路线能计入“两条成熟可模拟策略”目标。
- 当前真实结论保持严格：
  - 准入独立资金袖：1 个，`市场状态切换策略 v1`。
  - 阻塞候选：13 个。
  - `JQ质量利润流动性策略 v1` 与切换控制器共享高波动组件，只做组件监控，不计入第二资金袖。
  - `AkShare本地高低波动切换策略 v1` 需要导入 JoinQuant 最新信号交易可行性复核 JSON 后，才可能升级为第二资金袖。
- 成熟策略推进矩阵接入候选审计，页面新增折叠明细。
- `刷新派生包` 会同步重建运行包、独立候选审计、成熟矩阵和交易复核任务包。
- Data honesty note: 本次只汇总已审计 JoinQuant/AkShare/导入复核证据，不生成收益、净值、成交、持仓或交易可行性结论。
- Detail log: `logs/2026-07-10-independent-sleeve-candidate-audit.md`

## 2026-07-08

### Add real JoinQuant volatility x market-cap strategy results
- 新增策略交叉分层脚本导出：
  - `/strategy-api/joinquant-volatility-size-script.py?strategy=core_volume_price_trend_v1`
- 交叉口径：
  - 市场波动率：沪深300 20日滚动年化波动率。
  - 高波动：滚动约1年 70% 分位以上。
  - 低波动：滚动约1年 30% 分位以下。
  - 中波动：两者之间。
  - 市值层：JoinQuant `valuation.market_cap` 当日沪深300截面分位。
  - 大市值：市值分位 >= 0.67。
  - 小市值：市值分位 <= 0.33。
  - 中市值：两者之间。
- 在 JoinQuant 研究环境实跑并导入真实结果：
  - `result_type`: `strategy_regime_size_backtest`
  - `source`: `joinquant_volatility_market_cap_cross_rebuild`
  - 9 个组合：高/中/低波动 × 大/中/小市值。
  - 27 条周期结果：每个组合覆盖 5日、10日、20日。
  - 样本：35400 因子行、3237 条策略候选、118 个测试日。
- `策略实测` 页面已支持同时按市场波动率和市值层筛选。
- 策略池新增 `交叉脚本` 按钮，方便后续重新导出 JoinQuant 脚本。
- 已验证页面筛选：`高波动 + 大市值` 可显示 5/10/20 日三条真实结果。
- Data honesty note: these strategy results came from JoinQuant real OHLCV, CSI300 index data, and `valuation.market_cap`; no estimated or fabricated performance result was written.
- Detail log: `logs/2026-07-08-strategy-volatility-size-cross.md`

## 2026-07-07

### Add Yiwan capital-flow factor pack
- 使用用户提供的 `2026-07-01`、`2026-07-02`、`2026-07-03` 日期包构建真实资金流因子。
- 新增资金因子：
  - `capital_follow_signal`
  - `active_ap_accumulation`
  - `main_force_alignment`
  - `institutional_contra_divergence`
  - `capital_overheat_risk`
  - `capital_persistence_2d`
  - `market_capital_regime`
- 生成 1239 行个股资金因子，覆盖 1040 只股票。
- 个股资金因子覆盖 `2026-07-01`、`2026-07-02`；`2026-07-03` 仅用于市场资金状态。
- 接入因子库、研究流水线和回测中心单因子导出。
- Data honesty note: these are real factor values from user-provided Yiwan date batches, not validated performance metrics; no IC, RankIC, win rate, annual return, or future return was created.
- Detail log: `logs/2026-07-07-capital-flow-factor-pack.md`

### Add research pipeline and refine validated-result navigation
- 新增独立 `研究流水线` 大板块，用于管理因子假设、真实状态、实测证据、数据缺口和下一步动作。
- 新增本地约束研究助手：
  - `/research-api/pipeline`
  - `/research-api/assistant`
- 助手当前不调用外部 LLM，不上传数据，只基于项目内真实数据和真实回填结果做解释。
- `实测结果` 增加因子目录筛选，并改为向下展开式，方便按真实测试结果中的因子快速查看。
- `回测中心` 的 `结果回填` JSON 输入框继续保留，用于粘贴 JoinQuant 实跑结果。
- Data honesty note: no IC, RankIC, RankIC t, win rate, annual return, or backtest result was created or altered.
- Detail log: `logs/2026-07-07-research-pipeline-and-results-ux.md`

### Collapse backtest result import panel
- 将 `回测中心` 的 `结果回填` 改为默认折叠，避免 JSON 输入框和结果列表把页面撑得过长。
- 默认显示 `点击展开`，展开后切换为 `收起`。
- 结果 JSON 输入框从 10 行压缩为 8 行。
- 已导入结果列表改为独立滚动区域，长列表不会继续拉长页面。
- Data honesty note: only layout and interaction were changed; no factor value, IC, RankIC, win rate, annual return, or backtest result was created or modified.
- Detail log: `logs/2026-07-07-backtest-import-disclosure.md`

### `5cc5d01` Add single-factor JoinQuant exports
- Refined the JoinQuant export workflow from bulk-only export to one-factor-at-a-time export.
- Kept the full export as a backup option, but made single-factor export the primary workflow.
- Added per-factor CSV endpoints:
  - `/backtest-api/joinquant-factor-export.csv?factor=volume_price_confirmation`
  - `/backtest-api/joinquant-factor-export.csv?factor=trend_alignment`
  - `/backtest-api/joinquant-factor-export.csv?factor=crowding_risk`
- The backtest center factor table now includes `下载该因子` for each exportable factor.
- Verified `volume_price_confirmation` returns one header row plus 600 real rows, with no mixed factor rows.
- Data honesty note: exports still contain factor values only; no IC, RankIC, win rate, annual return, or future-return result was created.
- Detail log: `logs/2026-07-07-single-factor-export.md`

### `1fe9825` Activate backtest center for JoinQuant validation
- Activated `回测中心` as an independent factor validation workstation.
- Added real validation status instead of placeholder performance output.
- Added JoinQuant export endpoints:
  - `/backtest-api/research-status`
  - `/backtest-api/joinquant-factor-export`
  - `/backtest-api/joinquant-factor-export.csv`
  - `/backtest-api/import-results`
- Current data basis: 600 Yiwan indicator factor rows from one trading date.
- Current local validation status: blocked because future returns and multi-day history are not available locally.
- Exportable factors include:
  - `technical_composite`
  - `trend_alignment`
  - `volume_price_confirmation`
  - `crowding_risk`
  - `volume_price_divergence_risk`
  - `trend_extension_risk`
  - `kline_event_score`
  - `chip_health`
  - `macd_acceleration`
  - `kdj_momentum`
- Added JoinQuant workflow document: `docs/joinquant-factor-backtest-plan.md`.
- Data honesty note: no IC, RankIC, win rate, annual return, or future-return backtest result was created.
- Detail log: `logs/2026-07-07-backtest-center-activation.md`

### `2af21b2` Activate strategy board with live signals
- Activated the strategy board as a real strategy workstation instead of a static placeholder.
- Added `/strategy-api/live-signals`, built only from current real factor outputs.
- Real data basis: 600 Yiwan indicator rows from `2026-07-06 15:00:00`.
- Current strategy board shows:
  - 1 executable strategy: `核心决策因子策略`
  - 1 partially available strategy: `K线辅助确认策略`
  - 2 waiting-for-data strategies: `资金跟随策略`, `市场情绪仓位策略`
  - 2 `入池候选`
  - 9 `低仓观察`
  - 66 risk rows
- Candidate actions now include:
  - `入池候选`
  - `低仓观察`
  - `暂不入场`
  - `中性跟踪`
  - `过滤`
- Data honesty note: no IC, RankIC, win rate, annual return, or future-return backtest result was created.
- Detail log: `logs/2026-07-07-strategy-board-activation.md`

### `0a30b57` Refine core decision factors
- Refined the three highest-impact currently computable factors into stricter core decision factors:
  - `trend_alignment`
  - `volume_price_confirmation`
  - `crowding_risk`
- Real data basis: 600 Yiwan indicator rows from `2026-07-06 15:00:00`.
- Trend quality now evaluates:
  - moving-average direction
  - price standing above key moving averages
  - moving-average stack structure
  - trend maturity
  - trend extension risk
- Volume-price confirmation now evaluates:
  - volume support
  - price-action quality
  - volume-price sync
  - trend background
  - amount and candle-body quality
  - volume-price divergence penalty
  - blowoff-volume penalty
- Crowding risk now evaluates:
  - transaction crowding
  - price heat
  - candle distribution risk
  - volume-price divergence
  - profit-chip overheat
  - limit-style heat
- Added explanation fields:
  - `trend_structure_score`
  - `trend_extension_risk`
  - `volume_price_quality`
  - `volume_price_divergence_risk`
  - `transaction_crowding_risk`
  - `price_heat_risk`
  - `crowding_alert_count`
  - `factor_reason`
- Added stricter labels:
  - `强势候选`
  - `观察候选`
  - `风险观察`
  - `中性`
  - `弱势过滤`
- Data honesty note: this is still a real-data cross-sectional decision score, not a verified alpha or backtest result.
- Detail log: `logs/2026-07-07-core-decision-factor-upgrade.md`

### `1b763c3` Upgrade computed Yiwan factors to professional scores
- Upgraded the currently computable Yiwan factors into professional cross-sectional scores.
- Real data basis: 600 Yiwan indicator rows from `2026-07-06 15:00:00`.
- Upgraded factors:
  - `trend_alignment`
  - `volume_price_confirmation`
  - `kdj_momentum`
  - `macd_acceleration`
  - `chip_health`
  - `intraday_strength`
  - `crowding_risk`
  - `technical_composite`
- Added explanation sub-factors:
  - `close_position_strength`
  - `candle_body_quality`
  - `upper_shadow_pressure`
  - `volume_blowoff_risk`
  - `chip_concentration_risk`
- Platform display now shows more ranking explanation columns: intraday, close position, upper-shadow pressure, and blowoff risk.
- Data honesty note: no IC, RankIC, win rate, annual return, or future-return result was created.
- Detail log: `logs/2026-07-07-professional-factor-upgrade.md`

### `0d7fa79` Activate full factor library display
- Activated the factor library as a real feature rather than a placeholder.
- The frontend now merges:
  - real computed factor availability
  - registered research factor definitions
  - unavailable/history-insufficient factor states
- Factor library verified with:
  - 18 factor rows
  - 9 currently computed factors
  - 9 unavailable or waiting-for-data factors
  - 13 K-line rule rows
- Added visible entries for capital-follow, panic-reversal, sentiment-overheat, sector-resonance, and event-confirmation logic, while marking them as waiting for source data.
- Detail log: `logs/2026-07-07-factor-library-activation.md`

### `b68c03f` Activate real factor library view
- Connected the platform factor library view to real local factor summary data.
- Added real factor summary endpoint usage in the frontend.
- Displayed computed factor counts, unavailable factor counts, source file, and K-line rule status.

### `44bdc51` Complete scored single-candle K-line factors
- Completed the single-candle K-line scoring model based on the Huafu PDF rules with explicit Kelly scores.
- Scored rules included:
  - bullish marubozu
  - bearish marubozu
  - big bullish candle
  - big bearish candle
  - hammer
  - high-volume spinning top
  - hanging man
  - shooting star
  - doji
  - dragonfly doji
  - gravestone doji
- Recognized but did not score rules without explicit PDF page-17 Kelly scores:
  - inverted hammer
  - low-volume spinning top
- Detail log: `logs/2026-07-07-single-kline-completion.md`

### `c615adf` Ingest real Yiwan batches and register Huafu strategy
- Ingested user-provided Yiwan batch files covering indicator pages 1-20.
- Validated:
  - 10 batch files
  - 600 real rows
  - 0 duplicate rows
  - source date `2026-07-06 15:00:00`
- Registered the Huafu emotion-weighted K-line strategy as partially available.
- Marked 240-day volume/price resonance factors as unavailable until enough history exists.
- Detail log: `logs/2026-07-07-ingest-p001-p020.md`

### `67c5463` Backup quant factor platform and collection workflow
- Backed up the initial quant factor platform scaffold.
- Added safe Yiwan collection workflow files.
- Added initial data-honesty documentation.

### `ba298d2` Initial commit
- Created the initial M-quant repository baseline.

## Standing Rules

- Do not invent performance metrics.
- Do not write IC, RankIC, win rate, annual return, or backtest results without future-return data.
- Summary JSON files can describe structure, but factor computation must use real detailed rows.
- Any unavailable factor should stay visible but marked as unavailable, insufficient history, or waiting for source fields.
- Strategy backtests must include unlayered results, large/mid/small market-cap layers, high/mid/low volatility layers, and volatility x market-cap cross layers before they are treated as complete.

# 2026-07-08 等待数据策略实测补齐

- 补齐并导入 `资金跟随策略 v0` JoinQuant 真实整体事件回测。
- 补齐并导入 `K线辅助确认策略` JoinQuant 真实整体事件回测。
- 补齐并导入 `市场资金状态仓位模块` 沪深300指数仓位开关回测。
- 按新默认规则补跑资金跟随、K线辅助的高/中/低波动 × 大/中/小市值交叉分层。
- 平台策略集读取真实导入结果，不再把已实测策略显示为“等待数据/尚未实测”。
- 记录边界：资金跟随未复刻 Yiwan 暗盘字段；K线辅助未复制研报收益；市场仓位模块不是个股选股 alpha。
- Detail log: `logs/2026-07-08-waiting-strategy-real-backtests.md`
# 2026-07-07 JoinQuant 因子实测

- 在 JoinQuant 研究环境实跑 M-quant 因子测试。
- 导入 29 条真实测试摘要到平台 `imported-backtest-results.json`。
- 历史重建覆盖 7 个因子：量价确认、趋势质量、拥挤风险、量价背离风险、趋势过伸风险、单根K线评分、技术综合强度。
- 单日 Yiwan CSV 覆盖 `volume_price_confirmation`，仅验证 2026-07-06 到 2026-07-07 的 1 日收益。
- 记录边界：历史重建版基于 JoinQuant OHLCV，并非 Yiwan 全字段复刻；未取得的 `ic_mean` 保持 `null`，不补假数据。

# 2026-07-07 复测结果呈现升级

- 在回测中心新增 `JoinQuant 实测结果` 独立板块。
- 展示结果数量、历史样本结果数量、最佳 RankIC、最佳多空收益。
- 新增明细表展示周期、方向、样本、RankIC、RankIC t、多空收益、正向占比和来源。
- 单日截面自动标记为跟踪中，避免误判为正式长期结论。

# 2026-07-07 实测结果独立板块

- 左侧导航新增 `实测结果`。
- 将 `JoinQuant 实测结果` 从 `回测中心` 中拆出，形成独立页面。
- `回测中心` 聚焦导出、导入和复测流程，避免页面过长。
- `实测结果` 页面展示结果记录数、覆盖因子数、历史样本结果数、最佳周期和明细表。
- 明细表加入固定高度滚动容器，避免 29 条结果撑长页面。
