# 工程师组合成品与回测策略池互联

流程：不同因子 → 组合并装入策略骨架 → 生成新的完整策略 → 确认成品 → 加入回测策略池。

骨架是可复用素材，单独因子也是素材。它们继续保存在工程师工作区，没有直接加入回测策略池的接口。

## 使用位置

量化工程开发师“生成结果”标题旁提供“加入回测池”入口；“完整策略”标签展示已保存的组合成品、代码和完整定义。
工程师从资料识别生成因子和策略骨架，整合并保存完整策略后，标题旁入口才可用。单个结果直接确认入池；多个结果先展开“完整策略”，逐个选择，不批量发布未选中的成品。
因子库、策略骨架库及骨架详情没有入池入口。只生成因子或骨架、生成中、生成失败或保存失败时，不允许通过标题旁入口发布上一轮结果。
成品卡片仍可单独确认入池；成功后显示入池状态和“前往回测策略池”，失败显示原因并可重试。
研究策略池、数据回测下拉框、结果对比池读取同一份记录，支持当前页面和同源跨标签页同步。
跳转选中成品时保留已有日期、资金和其他表单设置。

成品卡片提供“查看生成代码”和“查看完整定义”。代码预览可原样下载已保存的实现；Python 使用 `.py`，JavaScript 使用 `.js`，其他语言使用 `.txt`。预览或下载不执行代码，也不代表已通过语法、交易规则或回测引擎适配检查。

## 不完整历史记录的识别与说明

“完整策略”中保留独立的“待补齐记录”区域，逐条展示骨架、空定义和不完整组合，而不是隐藏后只显示数量。页面按实际字段核对组合状态、骨架编号与版本、因子绑定和非零数值权重、股票池、排序、调仓、入场/退出及实现代码；缺项以中文清单展示。

旧记录缺少`assembly`或其下的`skeleton`、`factor_bindings`时，不直接解引用这些字段，不影响其他完整记录显示。缺项记录可以查看已有定义和已有代码，不能通过成品卡片或本次结果入口入池。旧版曾入池的记录显示说明，不把已有入池状态当作定义完整；不自动删除、迁移或改写其原始记录。

完整策略数量只统计通过页面结构检查的记录。结构齐全仍不表示代码已通过运行或交易回测。此兼容处理需随页面和前端模块同步部署到目标服务器，单独更新本机代码不会改变域名站。

## 生成服务与失败提示

工程师使用当前后端实例的 API 配置。本地服务和域名服务器各自读取自己的配置，不会因 Git 拉取自动共享密钥。本机已核对没有生成模型配置；用户确认仅在域名服务器配置过模型。

模式标题按 `/quant-engineer-api/status` 动态显示“生成 API 已配置”“尚未接通策略生成”或状态读取失败。“已配置”只说明配置存在，连通性以实际生成请求为准。未配置或生成请求失败时明确报错，不再回退、展示或保存固定演示策略；已有历史结果也不会让失败请求显示为完成。

模型只返回因子和骨架时保存研究结果，并显示“代码成品未完成”。模型返回满足组合成品结构的 `strategy_products` 后，才保存成品并开放确认入池入口；原始文件没有可读取正文时不凭文件名生成策略。

已识别的重复分析返回 409 和 `DUPLICATE_ANALYSIS`；一般模型调用错误返回 502，未配置返回 503。前端显示实际错误，不将网络故障误认为重复分析。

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

2026-12-03 本地复查：上述 34 项相关 Node 测试和 11 组隔离浏览器验收通过，覆盖未配置阻断、模型失败、仅蓝图返回、代码成品保存/预览/原样下载、旧结果下的新请求失败、确认入池、刷新恢复、幂等、失败重试、跨标签页和手机操作。

生成测试调用实际服务端生成与规范化函数，仅将外部网络响应替换为明确的测试模型返回；不读取真实密钥，不调用真实模型。验收证明收到完整代码后能完成保存和成品交接，尚不能证明真实模型能稳定生成可执行策略。现有执行器不自动加载生成代码，相关成品仍为 `canRunBacktest: false`，也没有本轮真实回测绩效。

本轮修改只保存在本地工作区，尚未部署域名服务器。静态前端刷新后可读取，服务端错误处理需在后续重载后端时生效。

2026-12-04 生成结果入口调整：入池入口整合到“生成结果”标题旁与“完整策略”标签中，骨架库保留素材管理职责。13 项相关 Node 测试与 12 组隔离浏览器交接检查通过，覆盖文本文件正文进入生成接口、本次结果绑定、仅蓝图时禁用、单成品确认、多成品选择、失败重试及桌面/手机显示。浏览器生成响应使用测试模型替身，不代表真实模型或生成代码已完成交易回测。验收文件位于 `outputs/audits/engineer-result-entry-20261204/`；本次未部署域名服务器。
