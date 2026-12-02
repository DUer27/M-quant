# 数学建模真实行情与来源切换

## 用户目标

在 M-quant 两条已有数学研究链中选择内置行情来源，实际拉取该来源的历史日线并代入计算；清楚看到所用来源、行情截止、股票覆盖和失败原因。保留原数学公式、50只跟踪池与收益映射的CSI500研究子样本及所有交易/风险参数。

## 现状与实现选择

FA读取live-market-data已发布快照，收益映射扫描旧按股缓存。现有“新浪综合”会调用自动多源回退的日线任务，通用缓存不区分来源，不能直接作为强制选源入口。

选择独立、不可变、按来源和股票池隔离的数学研究行情快照，复用已有日历、HTTP适配与校验能力。与修改全局自动更新相比，不改变其他人新增的采集/Paper功能；与只加下拉框相比，模型实际输入可验证。实现选择由代理作出，用户已明确要求完成该功能，不另设方案批准环节。

## 操作与边界

- 两研究页增加同一种紧凑面板：来源下拉、拉取并计算、已核验快照日期/覆盖/状态、失败明细。
- 可拉取东方财富eastmoney、新浪sina、腾讯tencent；严格单源，不自动换源。不支持的通达信历史日线显示原因：当前不复权、约250根，无法满足当前研究口径。保留legacy作为明确标注的旧缓存重算选项。
- 新UI默认新浪，不自动联网；点击才拉取。两模型分别保存来源偏好，不更改全局来源、自动开关或股票库。
- 拉取前保存当前模型参数。后端自己解析已保存配置与股票池；不接受客户端指定任意路径、股票清单、命令或URL。
- 拉取完整目标股票池，逐股显示进度。一个新任务失败或覆盖不全不发布新快照、不自动计算、不回退其他来源或上一份快照。旧成功报告和快照保留供明确历史阅读/重算。
- 腾讯缺真实amount；启用成交额因子时明确阻止使用，不补close×volume、不借其他来源成交额。腾讯必须确实返回qfqday，不能将day冒充前复权。
- 使用上海时区和真实交易日历，遵循现有completed_bar_after（当前16:30）确定最近完整日。历史asOf按日历截断；不能生成未来行情或把旧行情标为新鲜。
- 只取当前声明样本（FA当前daily50；RM按现行代码等间距选maxAssets），默认历史起点复用market-data.json的2024-01-01。模型继续执行自己的成熟标签、训练、留出与风险限制。

## 快照格式

目录：outputs/research-market-data/snapshots/md_<uuid>/。

manifest.json的schemaVersion为research-market-data.v1；包含snapshotId、scope（factor-activity/return-mapping）、source、sourceLabel、createdAt、requestedAsOf、targetDate、firstDate、lastDate、stocks（code/name）、assets、rows、poolHash、dataPath、calendarPath、dataHash、calendarHash、adjustment=qfq、volumeUnit=hands、coverage（requested/completed/failed/failures）、requestHash。

CSV为date/code/name/open/close/high/low/volume/amount/source/adjust等现有规范长表；amount可缺值但不能伪造。calendar.json包含真实source和递增唯一dates。路径必须在该快照目录内，拒绝越界、软链接逃逸、重复股票日、来源/复权/单位不符与文件内容指纹不符。

## 接口合同

新Node工厂createResearchMarketData({projectRoot,platformRoot,pythonExecutable,sendJson,...测试注入})返回：

- handle(req,res,pathname)：处理GET /research-data-api/status?scope=...&source=...、POST /research-data-api/refresh {scope,source,revision,configHash}。
- status(scope,source)：{scope,source,providers,ready,job}。ready为该来源/当前样本的上次有效manifest或null；job有jobId/state（running/succeeded/failed）、progress、snapshotId/error。保留失败与旧ready的区分。
- resolveInput(scope,reference,config)：reference={snapshotId,source}；校验已发布manifest、内容指纹、scope、来源、当前样本和必需字段后返回完整可信manifest。不传引用时由调用方保留legacy；显式空/无效引用必须报错。
- signature(manifest)：对manifest与CSV/日历实际内容生成签名，可用于计算前后及报告读取时校验。

refresh请求以已保存模型revision/configHash防止陈旧草稿；同scope不能并行重复启动。仅返回可预知的受控错误信息，不泄漏凭据或执行任意命令。

FA /run和RM /fit增加可选marketData引用，resolve后将完整manifest作为marketData传给Python；报告同时保存marketData与源签名。新输入的前后hash变化必须拒绝发布。结果/μ/组合校验绑定该不可变快照，不能混用其他来源；旧无引用路径保持兼容。

Python共享load_research_snapshot(project_root,market_data,scope,require_amount=False) -> (long_frame,calendar,manifest)。FA analyze/_load_source和RM load_market_data/fit入口增加可选marketData。显式输入失败不进入旧加载分支。

## 验收

1. 选源实际控制worker调用与两个模型输入；A源缓存不能满足B源请求。
2. 网络失败、部分覆盖、缺amount、qfq口径不足、路径越界、篡改、并发/参数变化均明确失败，不发布假成功或自动使用旧数据。
3. 真实拉取至少一个可用来源，实际重跑研究；若外部源不可达，记录真实失败与限制，不伪造成功。
4. UI显示来源、截止日、覆盖、取数/计算阶段，切源和刷新保留参数草稿；计算、下载、μ、组合、归因对应同一快照。
5. 跑相关Python与Node测试及平台完整Node套件，再用浏览器验证。保持其他功能和原风险限制，最后把核验后的局部改动应用到用户原GitHub工作目录并本地运行；不推送远端。
