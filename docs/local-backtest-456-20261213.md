# 第4、5、6项本机验收

2026-12-13，Asia/Shanghai。第4、5、6项的本机功能验收通过。所有新账户测试使用临时目录内的合成行情与合成财务/资金/分钟因子，不读取真实三年底库、不发布为真实策略收益；本机已有服务及财报下载进程保持运行。

## 验收结果

| 项目 | 本机实际验证 |
| --- | --- |
| 4：页面批量全部策略 | 原页面一次提交17条，17个独立真实Worker同时运行；刷新后仍显示17条运行；4日合成区间全部成功归档。另行移走一条合成输入后，该项明确失败，其余16项继续成功 |
| 5：成功结果入库及分类 | 两轮17条逐一读回策略、runId、类别、股票池、请求日期、快照指纹和交易日数；结果库与队列库`integrity_check`均为`ok`；同步识别51条成功和17条中断，误收/拒收/错误均为0。已有本机44条历史成功任务另行核对，44条全部匹配、拒绝0 |
| 6：重启及大小区间 | 实际终止隔离Node服务进程并启动新进程；17个旧runId保留并标记中断，队列暂停；通过页面继续后保留`previousAttempts`，按原参数恢复，6日合成区间全部成功；重启后K线默认5日调仓完成14日合成扩大区间，图表及保存可用 |

浏览器脚本错误0；服务标准错误0。相关单元及真实HTTP定向测试49项通过。第2、3项的96项回归和三年只读核验另见`three-year-executors-20261213.md`。

合入远端最新代码后已再次执行：77项批量/归档/模拟盘来源兼容回归、96项执行器回归、41项实时对比/工程师发布/Python回归全部通过（各组有重叠，不相加宣称独立测试总数）；12项Python准备与因果性测试通过。17条实际Worker的浏览器并行、入库与服务进程重启恢复也再次通过。兼容远端模拟盘冻结输入来源：批次保存数据版本、恢复时重新核验，不切回其他来源；拒绝客户端伪造内部输入来源。保留远端逐日模拟回放和输入档案功能。修复Windows中文Python代码语法检查的UTF-8解码及解释器默认值。

## 复现

```powershell
node tools/test_local_backtest_456.cjs
node --test platform/quant-factor-platform/tests/batch-service.test.mjs platform/quant-factor-platform/tests/batch-api.test.mjs platform/quant-factor-platform/tests/results-database.test.mjs platform/quant-factor-platform/tests/run-coordinator.test.mjs platform/quant-factor-platform/tests/replace-backtest-api.test.mjs platform/quant-factor-platform/tests/validation-coordinator.test.mjs
node tools/audit_backtest_archives.mjs
```

UI入口只在系统临时目录创建501只合成证券和各自策略池输入，通过实际本机HTTP服务、原页面和账户Worker执行；测试服务只监听`127.0.0.1`随机端口，并使用独立数据根。测试结束关闭浏览器、终止测试服务并清理临时目录，Git仅保存小型核验记录和截图。

证据：`outputs/audits/local-backtest-456-20261213/validation.json`、`archive-sync.json`及该目录截图；已有真实成功任务证据为`outputs/audits/three-year-integration-20261212/database-audit.json`。

## GitHub与服务器数据

提交内容为执行器、页面、准备/检查脚本、测试及小型证据。服务器已有约5GB历史日K库，后续核对其快照SHA256即可，无需重复打包。新增历史成分与专属因子输入独立迁移；`outputs/strategy-pool-data/`、`outputs/pool-backtest/`、运行数据库及财报PDF不进入普通Git提交。

本机功能验收通过不表示17条真实策略三年已经全部成功。第1项仍有4条真实输入未补齐；服务器加载新版代码、导入新增数据后，还须进行生产环境最终验收。
