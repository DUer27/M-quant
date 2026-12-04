# 全A 2026 月K与历史模拟数据

“模拟盘 → 行情来源 → 全A股票库 · 2026月K与模拟观察”按本地股票库搜索沪深北股票。列表与行情缓存分开：即使某只股票没有行情文件，仍可以按代码或名称索引；选择后读取单只股票数据，不把全市场OHLCV一次发给浏览器。

每只股票的2026日线和月K保存在被Git忽略的运行目录：

- 日线：outputs/live-market-data/paper-universe/2026-daily-raw/<代码>.csv
- 月K：outputs/live-market-data/paper-universe/2026-daily-raw/monthly/<代码>.json
- 覆盖索引：outputs/live-market-data/paper-universe/2026-daily-raw/manifest.json

采集只保存来源实际返回的2026日线，并为每只股票固定一种来源。主要使用腾讯日线；失败时尝试东方财富完整年度数据，避免在同一价格序列中途拼接不同来源。成交量统一标记来源单位；页面传入量价图表前转换为手数，成交额保留元。没有记录的交易日或上市前月份不补造。最新月K可能未收盘，页面会标为部分月线。

日线采用不复权价格，月K从同一只股票的真实日线聚合，供观察和单股历史模拟使用。历史模拟仍使用项目既有的限价、T+1、费用和次日开盘规则；它不代表真实撮合或实时行情。现有执行规则面向沪深普通股；ST/退市证券、科创板和北交所仍只提供行情图表，未进入该历史模拟撮合模型。

断点续采命令：

```powershell
E:\M-quant\.venv\Scripts\python.exe tools\prepare_paper_2026_universe.py --end 20261203 --workers 12 --timeout 8 --sleep 0.01
```

重复运行会复用同源本地日线并补到指定日期。调整结束日期时只读取对应日期以前的数据。原有AKShare前复权多年缓存、通达信历史和新浪独立不复权缓存均保持各自目录与来源标记。
