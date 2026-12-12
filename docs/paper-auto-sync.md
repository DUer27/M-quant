# 成功回测自动同步与两侧数据隔离

## 入口与默认行为

数据回测页和回测联动日K模拟页均提供“回测 → 模拟盘自动同步”状态区。默认开启，支持暂停、恢复和失败重试。模拟页新增“自动同步回放 · 独立数据副本”，默认显示该方式；原手动历史回放、逐日执行与恢复分别保留。

专门查看接收副本请进入模拟盘导航的“回测同步数据”，地址 /paper/backtest-data/；功能说明见 paper-received-data.md。该入口只读模拟侧副本，不依赖发送队列。

从首次启用时间起，新完成的成功回测自动进入发送队列。不会批量导入启用前的旧回测。完成回调与定期补偿扫描共同覆盖结果已保存但回调尚未入队的中断窗口。

当前已接通的核心量价、K线辅助确认策略会复制报告、配置和其绑定的完整冻结输入，在模拟盘后台独立重算、逐日对账，整个区间通过后才发布独立回放账户。账户初始停在首个交易日，后续由用户推进，不自动执行未来交易日。

其他成功策略先隔离接收完整报告及配置，标记“已同步报告 · 执行未适配”，不伪造模拟账户或成交，也不宣称其完整执行输入已经迁移。失败或未完成回测不进入同步。

## 两侧的数据边界

回测侧仍拥有原结果、冻结输入和结果库。仅新增发送元数据目录：

    outputs/backtest-paper-sync/config.json
    outputs/backtest-paper-sync/jobs/<engine>-<runId>.json
    outputs/backtest-paper-sync/transfer.lock

模拟侧独立拥有接收包和账户：

    outputs/live-market-data/backtest-auto-sync/staging/<attempt>/
    outputs/live-market-data/backtest-auto-sync/packages/<engine>-<runId>/receipt.json
    outputs/live-market-data/backtest-auto-sync/packages/<engine>-<runId>/project/outputs/...
    outputs/live-market-data/backtest-auto-sync/packages/<engine>-<runId>/accounts/<accountId>/...

包内的project目录是模拟盘私有、完整且可独立读取的数据布局；其同名子目录不指向主仓库的回测目录。输入按字节复制，不使用符号链接、硬链接或共享可写文件。每个回测版本独立成包，模拟读取、行情图和推进均只使用自己的包。

复制后验证各文件SHA和大小。接收包完成、独立重算及完整区间对账通过后才原子发布。源报告在发送过程中变化、复制失败或对账不符均保留原回测并阻断该次接收；暂存文件不会混入正式账户列表。副本损坏后不得回退到回测源或latest数据。

模拟账户的现金、持仓、成交、费用、游标及导出归模拟盘所有，不回写原回测报告。回测任务只保存首次入队引用，实时同步状态以独立发送记录为准。

模拟账户列表和ID索引只读取模拟侧接收回执，不依赖回测侧发送队列。即使原回测报告、输入或发送记录被移走，已成功接收的模拟账户仍可独立读取和推进。

## 防重和恢复

相同engine与runId仅有一份发送记录；相同任务的报告SHA变化会阻断覆盖。进程间排他锁串行化接收与独立重算。已经完成的包重复接收直接复用；发布完成但发送状态尚未更新时，可从接收回执恢复。中断暂存包不会发布，重试重新准备独立副本。

自动复制和重算在后台工作线程中完成。暂停停止新任务启动，已开始的任务允许安全完成；恢复继续队列。单个同步失败不改变成功回测的状态和收益。

## 接口

- GET /strategy-backtest-api/paper-sync：设置、队列和最近100条发送记录。
- POST /strategy-backtest-api/paper-sync/settings：仅接收enabled布尔值。
- POST /strategy-backtest-api/paper-sync/retry：仅接收已有记录的key。
- GET /paper/api/backtest-auto/readiness、accounts、state、chart、export。
- POST /paper/api/backtest-auto/advance：沿用账户ID及expectedRevision。

沿用原登录及同源写入保护。不开放客户端路径、任意数据导入或自动账户begin接口。模拟state、chart、export仅返回当前游标以前的信息，完整参考回测和未来轨迹留在服务端私有文件。

## 保持的限制

这次实现的是成功回测结果的自动隔离同步和固定区间历史回放，不是实时交易或新日更数据接续。原两条策略、历史股票池、公式和交易规则准入保持不变；缺口审计扩大到全部已发布股票不等于扩大可执行股票池。

## 本地验收

证据目录：outputs/live-market-data/qa/paper-auto-sync-20261211-175504/。

两条真实五日回测分别使用原审计输入和模拟盘冻结输入，验证完成回调自动同步、独立重算、逐日对账、模拟推进不改源报告、源归档临时移走后副本可用、重启恢复、旧命名空间拒绝自动账户ID及未来数据过滤。模拟页三种方式切换后，各自账户和游标保持独立。

自动同步、缺口审计、档案、冻结输入、历史回放和逐日执行共55项定向检查通过。真实页面1440/768/390三档宽度无页面横向溢出。本机只读复核未创建正式测试账户或回测，134份原文件哈希保持不变；不宣称全仓库测试全绿。
