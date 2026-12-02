# 通达信官方客户端接入第一批

2026-12-01，用户安装并打开量化模拟客户端后，实际发现`E:\tongdaxin\TdxW.exe`在`127.0.0.1:17709`监听官方HTTP接口。已将网页通达信入口从公共服务器试验切换为官方客户端只读接口。

## 已实现的链路

```text
支持TQ的客户端（保持运行和登录）
 → 固定127.0.0.1:17709官方JSON-RPC
 → 独立Python只读采集进程
 → outputs/live-market-data/tdx-local
 → 本地网页的数据来源页
```

沿用000001平安银行、600519贵州茅台、600036招商银行三只名单。新增`tools/tq_local_probe.py`、`config/tdx-local.json`；控制器复用原版本/重复任务/60秒冷却/45秒截止保护。默认使用官方本地接口，原公共直连配置和`tdx-trial`失败记录独立保留，不自动回退到旧公共服务器。

只读请求名单固定为`get_stock_info_batch`、`get_more_info_batch`、`get_market_snapshot_batch`和`get_market_data`；不接收网页传入的任意RPC方法或远程URL，不读取交易账户、不调用委托方法。不会修改客户端设置或开通付费权限。已安装客户端内`tqcenter.py`显示版本1.3.2；没有修改其代码。

## 本机实测结果

网页实际发起的2026-12-01 18:21轮次耗时0.266秒；这只是盘后本地数据请求耗时，不是行情端到端延迟。

| 数据 | 结果 | 实际边界 |
| --- | --- | --- |
| 报价 | 3/3 | 平安银行12.16、贵州茅台1481.06、招商银行42.34；来自客户端当日快照 |
| 盘口 | 三股均有数组返回 | 每股仅买一/卖一有非零价格；其他零价不当成完整五档 |
| 日线 | 3/3 | 请求每股5条，实际各1条，均为2026-12-01；客户端KlineTotal=5不能代替真实数组长度 |
| 一分钟K线 | 0/3 | ErrorId=5，客户端明确提示没有L2权限，无法获取小于日线的数据 |
| 来源时钟 | 行情日期可用 | get_more_info_batch给出HqDate；快照未返回RefreshTime，source_time保持null，不伪造来源刷新时刻 |

因此整体状态为partial，能力分别为quote=available、daily=available、minute=permission_denied。网页显示报价、日线及权限不足，不把分钟权限问题包装为全部连接失败。尚未取得可用于正式分钟策略的输入，也未验证盘中订阅和延迟。

### 单位与数据质量

- 官方快照Volume为手；返回Unit=100。快照显示原手数，不把手数乘100后的近似值冒充逐股精确累计股数。
- 日线Volume按官方说明为股，Amount按万元转元。三股快照和日线成交额一致；日线股数与快照手数×100分别相差68、33、12股，均小于一手，保留来源精度差异。
- 盘口量保持原值并明确单位待核实，非零有效档位单独计数。
- 日线字段按真实数组长度解析，要求数组对齐、数值有限、OHLC有效、无冲突标签；不补行，不把单日缓存当完整回测历史。
- K线请求显式`fill_data=false`，不接受未处理的后续分页为完整结果。分钟即使日后权限可用也保留closure_verified=false、strategy_eligible=false，待独立验证。

## 自检

- 全量Node229项、Python采集层181项及收益映射12项全部通过。新增本地RPC错误/权限/数组/时间/单位/缺客户端/缓存保留/禁止任意RPC与URL等检查。
- 真实网页启动返回202，重复任务409；过期名单400、跨站请求403；source-catalog和status读取到同一官方本地轮次。
- 原342份配置、报价/分钟缓存和旧公共直连结果hash一致，原采集开关false保持，原验收ID和两路运行ID不变。未启动新的统一验收窗口。
- 实际HTML及模块资源读取通过；本会话浏览器控制不可用，未进行整页视觉验收。

证据保存到本机忽略目录`outputs/live-market-data/tdx-local/`，包含preflight、runs、latest.json、before-integration.json、selfcheck-20261201.json；不上传运行行情和本机环境配置。

## 后续方向

先保持客户端运行，在盘中验证快照是否推进及本机刷新时间字段情况，再决定只读报价常驻更新。回测前需在客户端准备足够历史日线并重新核对实际条数；分钟来源若继续选择官方本地接口，需要先核实L2授权与下载范围，不自动购买。原网络分钟来源继续独立存在，不能改标签后当作官方通达信分钟。

资料：[官方HTTP调用](https://help.tdx.com.cn/quant/docs/markdown/mindoc-1hdhbmi50d038.html)、[K线与本地L2条件/单位](https://help.tdx.com.cn/quant/docs/markdown/mindoc-1ctuhthaq5qmg/mindoc-1h10g60jt68sc.html)、[批量快照字段](https://help.tdx.com.cn/quant/docs/markdown/mindoc-1hjbidnohpjn4/mindoc-1hlir5r0t9hgc.html)。
