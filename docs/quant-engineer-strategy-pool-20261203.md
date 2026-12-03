# 工程师组合成品与回测策略池互联

流程：不同因子 → 组合并装入策略骨架 → 生成新的完整策略 → 确认成品 → 加入回测策略池。

骨架是可复用素材，单独因子也是素材。它们继续保存在工程师工作区，没有直接加入回测策略池的接口。

## 使用位置

量化工程开发师的生成结果下方新增“组合完成的策略”区域。
工程师输出完整组合成品后，确认“将组合成品加入策略池”，再点击“前往回测策略池”。
研究策略池、数据回测下拉框、结果对比池读取同一份记录，支持当前页面和同源跨标签页同步。
跳转选中成品时保留已有日期、资金和其他表单设置。

## 工程师完成组合后的输出协议

分析结果继续包含 `factors` 和 `strategies`，分别保存因子与骨架；组合后的新策略放入独立 `strategy_products` 数组。

```json
{
  "factors": [
    { "id": "quality", "name": "质量因子", "formula": "已定义的质量表达式" },
    { "id": "momentum", "name": "动量因子", "formula": "已定义的动量表达式" }
  ],
  "strategies": [
    { "id": "ranking_skeleton", "version": "1", "name": "截面排序骨架" }
  ],
  "strategy_products": [{
    "id": "quality_momentum_v1",
    "kind": "assembled_strategy",
    "name": "质量动量组合策略",
    "version": "1",
    "assembly": {
      "status": "completed",
      "skeleton": { "id": "ranking_skeleton", "version": "1" },
      "combination_method": "weighted_sum",
      "factor_bindings": [
        { "factor_id": "quality", "weight": 0.6 },
        { "factor_id": "momentum", "weight": 0.4 }
      ]
    },
    "universe": "实际股票池定义",
    "ranking": "0.6 * quality + 0.4 * momentum",
    "rebalance": "实际调仓规则",
    "entry_rule": "实际入场规则",
    "exit_rule": "实际退出规则",
    "implementation": { "language": "python", "function_name": "build_strategy_signals", "code": "工程师组合后的完整代码" }
  }]
}
```

上例只说明字段结构和权重含义，不是已验证的投资策略。实现代码与所有规则必须由实际生成环节提供。

保存分析时，服务端核对成品类型、完成状态、骨架版本、至少两个不同因子的绑定、明确的非零数值权重和实现代码。
引用必须能对应本次因子/骨架定义，或用已保存数据库记录ID引用历史素材。权重按原值保存，不擅自归一化或补齐。
不满足条件的输出保留在原分析结果里，问题记录在 `productIssues`，不会创建成品或进入策略池。
单独存在 `strategies`、`strategy` 或 `factors` 不会自动变成组合成品。

## 互联接口

- GET `/quant-engineer-api/strategy-pool-contract`：协议。
- GET `/quant-engineer-api/strategy-products`：已完成装配的成品。
- GET `/quant-engineer-api/strategy-products/{productId}`：成品及完整来源快照。
- POST `/quant-engineer-api/strategy-products/{productId}/publish`：用户确认后发布。

```json
{ "confirmed": true }
```

`productId` 是保存分析后返回的 `strategyProducts[].id`，不是模型输出ID，也不是骨架记录ID。
发布只提交确认，服务端读取已保存成品，不接受客户端覆盖因子、权重、骨架或绩效。
首次发布返回201，重复发布返回200和同一池内策略ID；缺少确认400，跨来源403，成品不存在404。
`POST /quant-engineer-api/strategies/{id}/publish` 不提供功能，不能把骨架当成成品发布。

## 保存和回测状态

原工程师SQLite增量增加 `strategy_products` 和 `strategy_pool_entries`。
成品与骨架独立保存。入池快照保存完整成品、组合权重、来源骨架与版本、所用因子定义、资料ID和SHA-256。
管理或删除工程师工作区的骨架，不会改写已经冻结的成品。
原 `strategy-definitions.json` 不需要手工复制或改写。

已入池的成品统一出现在：

- GET `/strategy-api/definitions`
- GET `/strategy-backtest-api/strategies`
- GET `/strategy-backtest-api/database` 的 `strategyPool`

本次实现成品交接，不自动执行模型代码。`canRunBacktest` 仍由对应执行适配器和历史数据核验决定；入池不表示已经回测成功，不会产生或导入虚构绩效。

## 验证

```powershell
node --test platform/quant-factor-platform/tests/quant-engineer*.test.mjs platform/quant-factor-platform/tests/strategy-catalog.test.mjs platform/quant-factor-platform/tests/results-database.test.mjs
node tools/test_quant_engineer_pool_ui.cjs
```

所有发布测试均使用临时数据库，不在用户策略池写入测试成品。
