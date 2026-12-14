# 三年回测中的零碎送转股

从 2026-12-14 起，新建的完整 2023—2025 年模拟回测默认采用 `floor_with_audit`。该区间的首个交易日是 2023-01-03，所以开始日可为 1 月 1 日、2 日或 3 日，结束日须为 2025-12-31。其他区间默认 `block`。仅在请求没有指定处理方式时使用日期默认值。

| 选项 | 处理方法 |
| --- | --- |
| `floor_with_audit` | 按证券、登记日和公司行动对账户全部符合条件的持仓计算新增股数。只将新增股数向下取整，保留原有总成本，新增股份按来源上市日解除锁定。舍去部分不补发现金。 |
| `block` | 产生零碎股且缺少登记结算分配明细时，以 `FRACTIONAL_SHARE_REQUIRED` 停止。 |

本次设置仅适用于历史回测。未修改真实交易指令或模拟盘结算规则。缺少明细的其他公司行动、送转上市日不明、持仓跨越不支持的公司行动仍会触发原有保护。选择取整后如缺少有效估值价格仍停止。

## 使用和对账

- 项目回测表单的“零碎送转股处理”同时用于单条和批量回测。实时对比有单独的同名设置。日期改变时自动选择对应默认值，手动指定的设置优先。已保存的批次继续沿用每项的配置。
- 项目和批量请求传入 `config.corporateActions.fractionalSharePolicy`，单条运行请求直接提交该配置对象。实时对比使用顶层 `fractionalSharePolicy`。正式验收建议明确传值并核对归档参数。
- 服务器年度运行工具 `tools/run_annual_backtest.mjs` 支持 `--fractional-share-policy block`。逐项 HTTP 冒烟工具 `tools/smoke_three_year_backtests.mjs` 支持 `--fractional=block` 或 `--fractional=floor_with_audit`，未传时按区间确定默认值。
- 结果页和实时对比展示全次运行的近似分配笔数、舍去股数和估值差。分年或分月对比中同一策略的全期汇总不可重复相加。归档详情返回 `fractionalAllocation`。旧报告缺少该信息时保持空值。
- 完整报告中的 `corporateActions.fractionalAllocation` 提供汇总，`corporateActionLedger` 中 `phase=fractional_allocation` 的记录给出逐笔明细。年度和策略池输出目录还保存 `fractional-allocations.json`。零碎股估值差使用各次发生日有效收盘价，逐笔按分计量。它只用于披露，不计入交易、现金或收益。真实分配结果及期末收益差异可能不同。

## 复现旧中断案例

按 2024-06-07 的 688543 旧账本构造隔离事件。登记 517 股，每股转增 0.2 股，理论新增 103.4 股。取整模式新增 103 股，合计持有 620 股，按 43.65 元收盘价披露 0.4 股对应的 17.46 元差异。严格模式继续停止。该测试没有运行真实三年账户。

在项目根目录运行以下定向测试。

```powershell
node --test platform/quant-factor-platform/tests/fractional-shares.test.mjs platform/quant-factor-platform/tests/corporate-actions.test.mjs platform/quant-factor-platform/tests/live-comparison.test.mjs platform/quant-factor-platform/tests/results-database.test.mjs
```
