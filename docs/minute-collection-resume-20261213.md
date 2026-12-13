# 原分钟采集恢复与状态写入优化

2026-12-13，北京时间。用户暂停2026年历史秒K，改为启用原分钟采集并优化。

## 当前配置

`config/intraday-trial.json`已解除`automation_sealed`并开启`automatic_enabled`。沿用既有股票管理库：100只报价、50只分钟、3只分钟核查，报价目标15秒、分钟目标60秒。日历核对下一交易时段为2026-12-14 09:30；非交易日和午休不循环向来源请求。行情中心及策略账户的交易联动没有启用，纸面执行控制仍暂停。

秒K下载及处理进程已经停止。秒K界面、读取器与补采脚本草案已按SHA备份到本机`outputs/live-market-data/qa/seconds-source-20261213/parked-source/`，补丁为同目录`seconds-only-draft.patch`，业务代码恢复原入口。已下载原文件、已生成秒K和来源索引保留，秒K补采状态为`paused`，不继续此任务。

## 优化与验证

分钟逐股缓存、数据库核对仍即时保存；整池`status.json`及`status-light.json`进度改为最多每秒合并发布一次。首个报价、报价批次和最终完成/失败状态强制立即发布。来源请求间隔、次数、备用源、退避、未来标签隔离及分钟闭合标志沿用原规则。

同一份真实50股响应离线回放，优化前后请求都是50次，50份来源/代码/复权/分钟行内容哈希逐项相同。状态发布从54次降为27次，对应两个状态JSON文件合计121,317,732字节降为63,902,280字节，减少47.33%。这是汇总状态写入量，不是所有落盘文件或网络流量。

同日真实联网对照：原流程30.079秒，优化后29.922秒，两次均50/50。正式运行目录再经原分钟控制器采样，30.422秒取得50/50，新浪分钟来源日期为2026-12-11；SQLite逐股核对50/50，shadow状态ready、错误0、正式闭合分钟0。本次是周日休市取回最近交易日记录，fresh为0，不是连续盘中性能或闭合验收。

84项Python采集、缓存、边界、回补及进度回归通过；58项Node调度、独立通道、封存开关、股票库及页面状态回归通过。Python/Node语法和Git空白检查通过。

配置及代码备份、相同响应回放、实测、服务与保护核验保存在本机`outputs/live-market-data/qa/minute-resume-20261213/`，主要为`replay-write-comparison.json`、`verification.json`、`production-minute-status.json`、`production-minute-console.json`及`health-final.json`。正式账户和账本文件校验不变；`paper-intraday/controller.json`因受控服务重启按原规则重写为暂停。本批纳入2026-12-13版本发布，上传结果以`HANDOFF.md`顶部记录和远端main为准；当前策略跟随状态另见[策略股票池联动](strategy-collection-link.md)。
