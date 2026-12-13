# 盘中模拟交易合同与验收清单

## 对象关系

```text
MarketEvent
  -> StrategyRunner
  -> SignalEvent
  -> RiskGate
  -> OrderIntent
  -> PaperExecution
  -> FillEvent / RejectEvent
  -> Ledger + Evidence
```

## 最小字段

`MarketEvent` 至少包含：

- `source`, `provider`, `code`, `sequence`;
- `source_time`, `received_at`, `phase`, `status`;
- `last`, `bid`, `ask`, `bid_size`, `ask_size`;
- `available_volume`, `lower_limit`, `upper_limit`, `volume_unit`。

`SignalEvent` 至少包含：

- `signal_id`, `strategy_id`, `strategy_version`;
- `signal_time`, `effective_at`, `expires_at`;
- `code`, `side` 或目标权重/目标数量;
- `quote_sequence`, `source_binding`, `risk_flags`。

`OrderIntent` 至少包含：

- `intent_id`, `account_id`, `signal_id`, `strategy_id`;
- `code`, `side`, `type`, `quantity`, `limit_price` 或价格保护策略;
- `created_at`, `expires_at`, `expected_revision`;
- `policy_hash`, `quote_sequence`, `status`。

`FillEvent` 必须引用 `intent_id` 和订单编号，并记录成交数量、价格、费用、行情序号、源时间、接收时间和容量证据。模拟估算必须带有明确的模型标识。

## 目标组合转换

对于目标权重信号：

1. 使用最新有效报价估算账户权益；持仓缺少有效报价时，暂停新增买入。
2. 将目标权重转换为整手目标数量；目标数量为空时只能由服务端按账户权益和报价计算。
3. 目标组合中不存在的持仓生成卖出意图；当前不可卖的 T+1 数量保留为待处理残差。
4. 先规划卖出，再规划买入；买入必须扣除其他未成交委托的资金预留。
5. 全部意图先做风险预检，再按一个账户版本提交；不能在浏览器中逐条并发提交旧版本。
6. 由于报价、资金和可卖数量会变化，实际成交可以小于目标数量；目标偏差和原因必须可见。

## 盘中多次信号

- 同一策略可在一天内产生多个信号，但每个信号必须有唯一 `signal_id` 和明确的过期时间。
- 同一证券在冷却窗口内不得重复创建方向相同的意图，除非信号明确是撤单/改单或新的策略版本。
- 新信号不能覆盖已经成交的历史；只能对剩余委托和当前可卖/可用资金重新规划。
- 策略决策频率与行情采样频率分开配置。公开快照源默认按低频盘中模拟处理，不开放高频或毫秒级承诺。

## 必须覆盖的测试

- 相同信号、相同意图和相同请求重试不会重复下单；同 ID 不同内容被拒绝。
- 行情重复、乱序、过期、源时钟超前、盘口不一致和交易日历未知时不产生新成交。
- 买入遵守资金、单笔、单股、总仓位和整手限制；卖出遵守 T+1。
- 部分成交后撤单只释放剩余预留，已成交数量和费用不回滚。
- 多标的规划在中断前后保持同一意图状态；孤立临时文件不会进入活动账本。
- 账户切换、服务重启、统一行情中心暂停和风控急停不会把旧行情送入新账户。
- 旧的日线回测、成功回测同步、逐日执行和历史账户结果哈希保持不变。
- 所有成交证据均标注为纸面模型估算，`brokerExecutionAllowed` 始终为 `false`。
