# 财报、资金流和分钟输入并行准备

2026-12-14。本轮不部署服务器、不启动本机三年账户回测。财报原PDF下载保持运行；已启动已下载PDF提取，并新增公开资金流缺日和分钟来源补查。

- 财报：`collect_cninfo_original_reports.py --download`继续原任务；`extract_original_financial_tables.py --follow-downloads`并行提取已发布清单中的PDF，复用原PDF/解析器SHA缓存。下载清单更新后再次扫描；下载完成且末轮清单身份不变才结束，来源失败或30分钟无更新则停止等待并保留结果。没有把部分提取标记为完整策略指标。
- 资金流：对缺日证券中的000001、000333、600000、600519，分别复查原接口正/倒序及备用接口，共12次请求，原2024-07-16缺日仍未找回。原300条缺口未删除。另核对样例三年原始净额与四档净额之和；供应商自身金额守恒不能证明与聚宽的分单阈值、主动买卖、净占比分母和单位等价，禁止直接重命名为原策略因子。
- 分钟：东方财富2023年5分钟请求仍返回0行；GitHub后续搜索遇HTTP403、Hugging Face连接超时，Kaggle本轮结果未验证出匹配历史成员的完整2023—2025分钟档案。请求返回200和搜索命中不代表覆盖完整；未下载无关大包或用日线替代分钟。

补查脚本使用最多3个网络线程、连接/读取超时和4MiB响应上限。原始回包、请求地址、文件SHA及结论保存在`outputs/audits/parallel-data-fill-20261214/`；不覆盖任何正式策略输入。`status.json`是生成时刻快照，后台财报进展应以最新清单、进程和日志为准。

```powershell
python tools/extract_original_financial_tables.py --follow-downloads
python tools/probe_remaining_strategy_sources.py --kind fundflow
python tools/probe_remaining_strategy_sources.py --kind minute
```

本轮财报提取解析4项已有单元测试通过，两个脚本语法检查通过；资金流/分钟实际请求完成并保存收据。四条策略的完整冻结输入仍未就绪，财报下载完成后还需原公告指标核验与当时可见的单季度构造。
