# 已发布日线接通数学研究

用户希望查明他人新增改动，并将合格数据接通结果和复测。既定约束是仅数学建模/研究数据范围，不改自动采集、账户、原有公式，不再反复追问。当前远程与本地main一致3eeb3ba6。

审计证据：本机5582股raw合并历史真实存在，但未获策略准入；年度清单对应SQLite缺失，不能假称已接通。已有50股qfq成功发布截止12-04，共35370行，能满足当前因子活性池；当前活性报告仍是12-02的35270行。收益映射60股池与发布50股仅交集1，不得改池或取交集凑成功。investor四规则已直接读取该发布，不重复接线。

选择复用现有research-market-data不可变快照接口：新增显式published来源，中文“采集中心已发布日线”。仅本地导入并检查已发布qfq，绝不联网取数。保留原CSV真实来源，不能写成published.daily.qfq。

Python工具新函数 import_published(request,root)，复用现有worker候选目录发布合同。读取status.last_success固定outputs内快照daily-qfq.csv及calendar.json，核对释放股票池hash、元数据日期/数量/行数、单位、价格、来源、日历、请求池exact codes/names、成交额需求。不存在/越界/变更/不匹配则失败，不改原快照、原配置和最新报告。必要时按requestedAsOf截取，但来源证据绑定完整原始输入；不得把实际末日替换为应有日期。

manifest沿用research-market-data.v1及md_ ID，source=published，origin保存固定发布事实（last_success完整副本及其sha256、原始CSV相对路径/sha256、原日历sha256、真实sourceCounts）。快照目录额外source-publication.json作为原发布事实证据，hash与origin一致。Node和Python均校验origin/证据/CSV来源一致；旧来源继续采用严格单来源规则。已存档报告可在原发布更新后阅读，不要求旧源仍是当前last_success；创建期间源文件和发布事实前后必须一致，旧快照不可覆盖。

Node服务仍独占每scope任务/精确revision/configHash，使用模块相对worker代码路径+独立数据root，发布后重新核原输入与候选，注册immutable快照。status预检查published是否匹配本scope当前股票池，ready显示实际截止/覆盖；不匹配明确“发布50/请求60，缺59”且available=false，不显示能成功执行的暗示。POST仍服务端校验，不能靠UI状态授权。具体实现可复用既有execute流程，用worker不联网分支；不得无限读取巨文件。

UI增加published选项，因子活性首次无偏好时可默认published，既有偏好保留；按钮“使用已发布日线计算”，运行期间写“本地核验”，不能写拉取。不可用时展示来源原因并阻止运行，旧报告实际来源与日期保持可见，已移除失败网络源不恢复。

验收：相同数据结果可复算，变更/伪造/缺少证据/混源/池错配阻塞；60股不缩池；无网络；显式坏引用不回退；动态原快照变化不发布或覆盖报告；现有来源回归通过。真实活性在保持配置下重算并比较数据日期/行数和报告状态，不能承诺更高收益。展示新输入及未接通资产的准确原因。生产重启前等待现有自动采集安全结束，保持原开关和账户。
