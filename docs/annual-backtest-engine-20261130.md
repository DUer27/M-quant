# 全A年度回测引擎（2023—2025）

目标是沪深北历史全A候选池连续运行2023年1月1日至2025年12月31日。逐年输出统计，但跨年不重置账户、持仓、调仓计数或应收红利。候选池规模与最多持仓30只是不同参数。

## 当前交付与实际状态

- 新增年度入口、后台任务、取消、历史任务、完整JSON报告及年度/日线/成交流水CSV。
- 使用SQLite按交易日读取行情和因子，最多缓存3日，避免全A多年行情一次性装入JSON内存。
- 复用核心量价原策略适配器；年度版明确要求上市满126交易日以上，保证原公式预热。与此前固定沪深300、上市60日的快照分别记录，不能混用因子分数。
- 登记日收盘冻结红利资格，除权日确认应收红利，派息日转为可用现金；送转股份分配原持仓成本并锁定至来源上市日。
- 同一证券同一除权日的相同经济事件去重；金额、日期或送转比例冲突时停止。非整数零碎股、未知公司行动、缺少上市日和没有明确退出处理的退市持仓继续阻断。
- 固定模拟红利税率为显式配置，默认0%表示税前红利；尚未实现按持有期计算自然人差别化红利税及补税。
- 印花税按成交日期处理：2023-08-28以前卖出0.1%，此日起0.05%；过户费双向0.001%。佣金和滑点仍是用户假设。交易费用与红利税分开记录，`totalCashCharges`表示两者之和。
- 年度成交要求逐日价格限制或特殊交易阶段证据，包含北交所和ST；不能单凭普通板块涨跌幅覆盖所有新股、重新上市或退市整理阶段。

真实全A三年回测尚未完成。2026-11-30读取既有库存时，目标主表有5600只证券，5596只存在所选区间数据，共3866038行；864只存在未解释日期空缺，6只上市日期缺失。库存证据、历史ST/停牌、公司行动和完整因子尚未联合核验。`outputs/long-backtest/readiness.json`列出全部阻断类别；没有借此产生净值或收益。

## 使用入口

平台“数据回测”页面顶部“全A年度回测 · 2023—2025”。

1. 点击“检查年度全A数据”，只检查本地真实库存，不联网、不修改原始行情，不产生收益。
2. 下方查看股票数、数据行数和缺口。没有可审计快照时，“运行年度回测”保持禁用。
3. 完整历史数据经来源适配写成下述bundle后构建SQLite快照；提交年度任务会重新核对SHA-256、证据、交易日历、逐日成员、状态、因子及交易规则，通过后才运行策略。
4. 完成后查看连续净值及逐年收益；运行目录为`outputs/long-backtest/runs/<runId>/`。

## 准备接口

```powershell
python tools/prepare_long_backtest.py --start-year 2023 --end-year 2025
python tools/prepare_long_backtest.py --bundle outputs/long-backtest/bundle
```

第一条只生成库存与缺口报告。第二条导入完整来源数据，不能自动把缺失字段补零或把整个股票池缩小。

bundle目录包含`meta.json`及以下逐行JSON文件。它是数据适配接口，不是要求用户手工编造字段；当前未实现自动补齐所有来源证据的采集器。

| 文件 | 每行字段 |
| --- | --- |
| `calendar.jsonl` | `date`，包含足够预热与完整年度交易日 |
| `securities.jsonl` | `code,name,exchange,ipo_date,out_date,source` |
| `bars.jsonl` | `date,code,payload` |
| `memberships.jsonl` | `date,code,available_at,source`，逐日原始候选池，含当时ST和新股成员 |
| `factors.jsonl` | `date,code,payload,available_at`，与当日按规则筛选后的整个截面严格一致 |
| `actions.jsonl` | `code,payload`；payload为`{kind:'dividend'或'adjustment',row:来源记录}` |
| `benchmark.jsonl` | `date,close`，沪深300价格指数，含区间前一交易日 |

行情payload需要数值型`open,high,low,close,preclose,volume,amount,listedSessions`，以及`date,code,adjustflag:'3',tradestatus,isST`。交易限制使用`limitUp,limitDown,ruleEvidence,ruleAvailableAt`；无价格限制阶段使用`limitStatus:'unlimited'`及相应来源证据。成交量必须先统一为股，不能把“手”直接写成股。

因子payload为七个原始因子键对应的有限数值；按全新候选池重算完整截面，禁止复制沪深300分数。`available_at`须不晚于当日18:30决策时点。原始历史版本的可见时间模型仍须在来源证据中明确。

`meta.json`使用`schema:'mquant-long-snapshot.v1'`，包含策略ID、variant、`universe:{id:'all_a',membership:'point_in_time'}`、`minListedTradingDays:126`、`formula.formulaSha256`及原权重。`calendarYears`逐年记录来源验证与交易日数。`evidence`必须包含下列键，每项都提供`verified:true`和来源定位：`historicalMembership,delistedCoverage,symbolHistory,corporateActions,tradingStatus,dailyPriceLimits,factorWarmup,benchmark`。这些声明不替代引擎逐日数据检查；缺记录、未来记录和篡改仍阻断。

构建器流式导入并检查SQLite结构，发布状态为`awaiting_engine_audit`。只有后台任务审计并执行成功后才保存业绩。

## API

- `GET /strategy-backtest-api/annual/spec`
- `POST /strategy-backtest-api/annual/prepare`：`{startYear:2023,endYear:2025}`，检查本地库存。
- `POST /strategy-backtest-api/annual/runs`：标准配置的部分覆盖，默认全A三年。
- `GET /strategy-backtest-api/annual/runs`和`/runs/<id>`、`/runs/<id>/result`
- `POST /strategy-backtest-api/annual/runs/<id>/cancel`

没有快照、失败、取消、重启中断时不返回部分收益作为成功结果；跨域写入被拒绝。进程运行时记录数据SHA-256、代码哈希与配置哈希。

## 验证边界

5001只证券连续三年的测试使用明确合成的行情与交易日历，仅证明规模、时间推进和账本行为；不是三年真实全A收益。另用临时SQLite快照验证真实工作进程、年度CSV、报告与任务归档；合成样例不发布到平台真实行情或业绩目录。

真实库存检查和浏览器截图见`outputs/audits/annual-engine-20261130/`。分红、送转、重复事件、冲突、登记资格、到账前应收、上市日前锁定、固定税率、未知事件和零碎股另有专项测试。
