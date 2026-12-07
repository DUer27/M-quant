# 普通投资者策略研究工作台

## 目标与授权

用户明确选择普通投资者优先，认可“策略想法→数据资格→数学检验→成本风险→淘汰／补证据／模拟观察”，认可系统推荐方法和参数，首版聚焦有基本A股经验但不会编程统计的人、日线数天到数周研究。用户已要求停止盘问，直接完成并展示可操作结果，并要求交互美观、高效，适当隐藏无关细节。

实施选择：先实现有限、可解释的量价规则识别和四个可修改范例；不能识别或需要额外数据的想法明确说明，不能把任意文本伪装成已经实现的策略。独立研究任务复用本地真实日线快照，保留现有专业模型工具，不把原FMB或优化组合成绩嫁接到新规则。

## 用户流程

在复测中心的数学建模板块呈现“数学建模”工作台，提供输入想法→核对规则→检查数据→查看结论。数学板块原有收益映射、收益分解、公式与统计参数保存在默认收起的“专业建模工具”中；保留原元素ID和功能。用户最终明确只改数学建模：全局顶部、侧栏与其他页面不改；因子复测、聚宽导出、指标表不折叠。

首屏一段简短说明、四个明确量价示例、自然语言输入和一个主操作。规则卡展示实际信号、股票范围、持有期、成本、比较基准，必要假设必须显式显示。用户可修改持有期和核心阈值；专业说明按需展开。数据预检列出真实截止日、来源、纳入/排除股票和理由。排除不是静默操作：存在排除时须明确接受该样本范围后运行。

结论优先显示本轮建议、理由和下一步，再显示净收益、同口径基准、差额、回撤与不重叠验证批次数。证据不足和数据过旧不能呈现通过。费用、数据日期和关键限制始终可见。曲线明确是分段研究组合，不代表真实账户成交。完整规则、交易样本和统计计算可展开，报告可导出，可恢复最近研究记录。

## 视觉

沿用现有蓝色品牌和中文系统字体：背景#F4F7FB、文字#162033、强调#146EB4、次要#607086、边界#D7E0EA、正向#0F8B6F。新工作台使用有层次的留白和细边界；输入面板、规则预览、结果区域的层级不同，避免等权卡片堆叠。主要标题28px、正文14–15px、辅助12px。桌面输入与说明为不等宽双栏，移动端单列。交互状态明确，保留键盘焦点、减少动态效果，重要数据限制不折叠。

## 服务与规则合同（各任务共同遵守）

新API前缀 /investor-research-api。既有服务登录保护继续生效；不开放其他来源、不改变自动采集、账户或订单。

Plan对象：schema='investor-plan.v1'；templateId为volume_breakout/pullback_breakout/reversal/low_volatility；idea、title为字符串；holdDays默认10（2–20）；lookback默认20（5–60）；volumeRatio默认1.5（1–5）；moveThreshold默认0.03（0.005–0.3）；feeRate默认0.0003（0–0.02）；slippage默认0.0002（0–0.02）；maxPositions默认10（2–20）；rules为{label,value}[]；assumptions为字符串数组。规则文字必须与真实计算一致。所有数值服务端和Python均校验，不接收代码、表达式或任意文件路径。

1. GET /schema → {templates:[{id,title,description,example}],defaults:{...},capabilities:{...}}。
2. POST /plan，body {idea,templateId?,options?} → {status:'ready'|'needs_clarification',plan|null,questions:[],unsupported:[],message}。非支持内容（财报/新闻/内幕/实盘等）不能被量价关键词覆盖。
3. POST /preflight，body {plan} → {status:'ready'|'blocked',data:{startDate,endDate,expectedDate,ageTradingDays,sourceLabel,adjustment,poolName,requestedAssets,eligibleAssets,excluded:[{code,name,reason}],dataHash},checks:[{id,label,state:'pass'|'warn'|'fail',detail}],limitations:[],repairActions:[]}。
4. POST /runs，body {plan,dataHash,confirmed:true,acceptExclusions:boolean} → {jobId,state,stage,createdAt}，202；同一服务只运行一个任务，重复请求409，过期数据指纹409。同一项目根用进程租约防止跨服务重复执行；持久任务保留所有者，活着的其他所有者任务不能被误判中断。预检也限制并发或合并相同在途请求，不无限启动Python。
5. GET /runs/:id → {jobId,state:'running'|'completed'|'failed',stage,createdAt,error?,report?}。
6. GET /history → {runs:[{jobId,title,createdAt,state,verdict,dataEnd}]}，最多20项；GET /runs/:id/download导出该不可变JSON任务。

同一服务进程一次只做一项计算，相同计划的并发预检共享结果，其他请求在忙时返回409。同一项目数据根下，不同服务进程通过持久的任务占用记录协调；活动研究可从任一服务查看。只有服务拥有者和已启动的计算进程均退出，且无已保存结果时，才将任务视为中断。

Python工具tools/investor_research.py从stdin读取 {action:'preflight'|'run',projectRoot,plan,dataHash?}，stdout只返回JSON。供测试导出 preflight(project_root,plan)、run_research(project_root,plan,expected_hash=None)。数据优先取 outputs/live-market-data/status.json 的 last_success.snapshot（日线CSV），限制在项目outputs内，拒绝符号链接越界、LFS指针、错误复权/代码/单位、重复或非法价格。没有合格发布快照时清楚阻塞，不偷偷换成别的来源。当前实际本机路径为 /Users/chensong/Documents/GitHub/M-quant/outputs/live-market-data/snapshots/20261204T183053-fd656136/daily-qfq.csv。

preflight可排除无足够历史的股票，保留精确清单/原因；研究运行前以dataHash锁定输入。源文件变化拒绝执行。发布的pool_hash必须与CSV唯一代码的排序换行SHA256一致，不能因正在更新而省略核对。日期用真实交易日历和上海时区，报告日期取数据日期，不以运行日期替代。需要至少5只有效股票和252个市场日；达不到返回可执行修复建议。

四类固定规则：放量突破（收盘超过前lookback日最高价且量≥前lookback日均量×volumeRatio）；缩量回踩再放量上涨（前5日均量低于更早lookback日均量×0.8，上一日收盘较前lookback日最高收盘回撤≥moveThreshold，当前收盘>开盘且量达到volumeRatio）；超跌回升（前lookback日累计收益≤−moveThreshold，当前收盘>开盘）；低波动顺势（前lookback日年化波动≤0.25，当前收盘>前lookback日均价）。所有历史指标shift(1)，同日收盘信号最早下一市场日开盘进入。反转默认moveThreshold建议0.08，其他默认0.03，规则卡清楚显示。

## 数学与证据

规则固定，不按测试表现选参。时间顺序前70%作开发诊断，留出30%，分界至少隔离holdDays个市场日。留出按holdDays不重叠批次：t收盘信号，t+1开盘入、t+holdDays收盘出；等权持有最多maxPositions只，超额候选按代码固定排序并披露，不用未来收益排名。基准为同一时点同一可用股票池等权持有，持有期与双边成本一致。无信号时策略保持现金；没有下一日开盘、末日收盘或市场日完整序列时该批次不能用零或前值伪造，报告缺口。报告组合为归一化研究资金，不代表整手或可成交验收；绝不创建订单。

收益与基准、回撤来自同一分段组合序列；费用按双边feeRate+slippage扣除。区间估计基于不重叠时间批次差额，以固定种子的循环移动块自助法保留相邻批次依赖；块长ceil(n^(1/3))且至少2，4,000次重复。不能把同日多只股票或非重叠批次直接称为统计独立试验。显示不重叠验证批次数、发生信号的批次数、现金批次数/比例、信号笔数、开发/验证日期、隔离长度。至少12个验证批次且至少12个实际发生信号的批次才可作淘汰判断；至少30个批次且至少12个实际信号批次、差额区间下界>0、净收益>0、回撤≤10%、数据未过时，才给“进入模拟观察”候选建议，明确静态池、回溯复权和未验证真实成交限制。样本不足、来源过旧、全现金、无信号、区间跨零均需补证据。不得承诺收益、因果、成功概率或回撤保证。

Report对象：schema='investor-report.v1'、status='completed'|'blocked'、plan、data；verdict:{code:'reject'|'more_evidence'|'paper_observation',title,summary,reasons:[],nextSteps:[]}；metrics:{totalReturn,benchmarkReturn,excessReturn,maxDrawdown,winRate,independentPeriods,signalTrades,fees,excessMean,excessCI:[lo,hi]}；validation:{trainStart,trainEnd,testStart,testEnd,holdDays,embargoDays,independentPeriods,baseline,method}；series:[{date,strategy,benchmark,drawdown}]（累计净值从1开始）；trades:[{code,name,signalDate,entryDate,exitDate,entryPrice,exitPrice,weight,grossReturn,netReturn}]；periods:[]；qualityChecks:[]；limitations:[]。缺少可计算结果时数值为null并解释，不填零冒充。

## 非目标

不把任意自然语言称为通用AI策略编译；不新增付费/外部模型依赖；不写入模拟账户、不实盘交易、不改变原专业模型的公式和风控规则。没有统计证据证明体验提升100倍，交付可操作改进并让用户验收。

## 验收

有实际测试证明无前视、隔离有效、双边成本正确、缺失不补造、源变更拒绝、未知想法不被误识别。完整跑通至少一个真实本地数据研究并能从界面查看/导出，确认桌面和移动布局、折叠、失败恢复与历史记录。整体基线有一项已知旧K线公式源脚本指纹不一致，单独记录，不借本任务修改该策略。
