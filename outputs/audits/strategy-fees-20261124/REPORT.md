# 策略池与税费审计

审计日期：2026-11-24（Asia/Shanghai）。

本次提取当前仓库的策略池、策略定义、已导入结果及建仓压力测试报告，不联网重跑回测，不修改策略、费用参数或历史绩效。结论针对当前本地文件，不代表外部账户中的其他版本。

## 范围与结论

- 按前端 `buildUnifiedStrategies` 的合并及去重逻辑，主策略列表共有 **13 个条目**。
- `strategy-definitions.json` 有 4 个定义，其中 v2、v2.1 已在主列表；另有 **2 个独立定义**。合计 **15 个不同策略 ID**，其中包含候选包、研究模块，并非全部是已完成交易回测的策略。
- “AkShare强分层候选复核包”内还有 **6 条子策略路线**，单独列于下表，不额外计作 6 个主列表条目。
- 主策略中有扣除综合成本的交易回测，也有逐笔扣佣金、卖出印花税的压力测试；**不能统一认定所有结果都已独立计税**。
- 发现 JQ质量利润流动性策略 v1 的一份旧压力测试没有扣费；同策略的聚宽交易回测扣除了综合成本。
- 当前压力测试代码采用固定佣金和卖出印花税参数，**未找到按历史政策生效日期切换税费的实现，也未找到单列过户费的实现**。

## 费用口径

| 口径 | 实现 | 能确认的边界 |
| --- | --- | --- |
| A：按换手扣综合成本 | `cost = turnover × (0.0015 + 0.0002)`；部分成本压力结果还乘成本倍数 | 综合成本率 0.15% 与滑点率 0.02% 已影响净收益；未独立拆出佣金、卖出印花税、最低佣金及过户费。费率按买卖权重变化计算，不等于每期固定扣 0.17%。 |
| B：每期固定成本 | 本地 AkShare 候选验证采用 `net_return_5d = gross_return_5d - 0.001` | 每个 5 日组合观察期扣 0.10%，不是逐笔买卖、按实际换手计费；未独立计算印花税。 |
| C：资金账本逐笔计费 | 买入扣佣金；卖出扣佣金及印花税；滑点作用于买卖价格 | 当前默认买卖佣金 2.5bp（万分之 2.5）、每笔最低 5 元、卖出印花税 5bp（0.05%）、买卖价格各按 5bp 滑点调整。`totalCostAmount` 记录佣金与税费，滑点已体现在成交价格中。 |
| D：未扣费的事件收益 | 直接计算持有期价格收益或指数收益乘仓位 | 可以用于信号检验，不能当作扣费后的交易净值。 |
| E：尚无交易结果 | 只有定义、脚本或因子研究结果 | 只能说明代码是否设置费用，不能说明费用已经影响真实落盘结果。 |

## 主策略清单：13 个

| 序号 | 策略 | 策略 ID | 当前费用结论 | 证据与限制 |
| --- | --- | --- | --- | --- |
| 1 | 中证500低拥挤反转指数增强候选策略 v0 | `csi500_low_crowding_reversal_index_enhancement_v0` | 已有 A、C 两种结果 | 导入结果中有 40 条扣综合成本的交易回测；压力测试也有独立佣金和印花税结果。另有一份 2024-01-01 至 2026-07-15 的旧报告缺费用字段且不完整，不能概括为全部报告均扣税。 |
| 2 | 中证500低拥挤反转指数增强候选策略 v1 | `csi500_low_crowding_reversal_index_enhancement_v1` | 候选回测为 A；短区间压力测试为 C | 最新 v1 候选包中 `cost_rate=0.0015`、`slippage_rate=0.0002`；2026-06-16 至 2026-07-15 的压力测试参数明确单列印花税。两套结果的数据与执行口径不同。 |
| 3 | 中证500低拥挤反转指数增强试验版 v2（固定名单版） | `csi500_low_crowding_reversal_index_enhancement_v2` | 已有 C 的落盘结果 | `position_stress_latest.json` 中计入佣金及卖出印花税，总费用 64,636.21 元，初始资金 1,000,000 元；这是该报告的值，不代表所有运行。该版本为固定名单篮子试验。 |
| 4 | 中证500低拥挤反转指数增强试验版 v2.1（动态池修正版） | `csi500_low_crowding_reversal_index_enhancement_v2_1` | 当前代码接入 C；未找到该 ID 的落盘压力测试报告 | 服务端通过公共 `position_stress_lab.py` 引擎执行，该引擎扣佣金及印花税。不能拿 v2 的历史报告当作 v2.1 已运行的证明。 |
| 5 | JQ质量利润流动性策略 v1 | `jq_quality_profit_liquidity_v1` | 导入交易回测为 A；一份旧压测为 D | 已导入 16 条扣综合成本的交易回测；`position_stress_20260706_20260713.json` 的 50 条记录均为原始收盘价收益，无费用字段，未计入税费与滑点。 |
| 6 | K线辅助确认策略 | `kline_assisted_confirmation` | 已有 A 的落盘交易回测 | 已导入 16 条交易回测，记录综合成本率和滑点率，净收益已扣成本；未单列印花税。事件收益记录不是同一费用口径。 |
| 7 | 核心量价趋势策略 v1 | `core_volume_price_trend_v1` | 已有 A 的落盘交易回测 | 已导入 16 条交易回测；通用导出脚本按换手扣综合成本及滑点，未拆税。 |
| 8 | AkShare本地高低波动切换策略 v1 | `akshare_regime_switch_contraction_mean_reversion_v1` | 本地历史为 B；短区间压力测试为 C | 本地切换策略沿用组件的已扣费净收益；现有预览每期扣 0.10%。2026-07-01 至 2026-07-08 的压力测试另按公共资金账本独立扣佣金及印花税。 |
| 9 | 资金跟随策略 v0 | `capital_follow_v0` | 已有 A 的落盘交易回测 | 已导入 16 条交易回测，按换手扣 0.15% 综合成本与 0.02% 滑点；未拆税。 |
| 10 | AkShare强分层候选复核包 | `akshare_ohlcv_candidate_review_pack` | 本地为 B；聚宽复核脚本设置 A，尚无对应聚宽实跑结果导入证据 | 这是 6 条路线的候选包。本地验证配置为每期 0.10%；聚宽复核脚本设置按换手扣 0.15% 综合成本与 0.02% 滑点。不能将脚本配置认定为已经完成外部回测。 |
| 11 | 主力资金广度K线确认策略 v0 | `money_flow_kline_confirmation_v0` | 已有 A 的落盘交易回测 | 已导入 16 条交易回测；脚本与结果都有综合成本及滑点扣减。当前状态为 hold，扣过成本不等于策略已通过验证。 |
| 12 | AkShare指数增强严格因子复测 v0 | `akshare_index_enhancement_volume_confirmation_v0` | E：尚无当前门禁放行的交易组合 | 当前严格研究文件 `portfolios=[]`、`portfolio_top=[]`，策略仍停留在因子门禁。不能把仓库旧的组合诊断结果说成当前策略已计税。 |
| 13 | 市场资金状态仓位模块 | `market_capital_regime_position` | D：现有研究脚本未扣交易费用；主列表当前没有对应导入交易结果 | 脚本为指数未来收益乘仓位系数，没有按调仓计费。仓库有旧的事件研究文件，但主列表当前状态为 `market_state_only`，不应当作完整交易回测。 |

## 策略定义中的另外 2 个条目

| 策略 | 策略 ID | 费用结论 |
| --- | --- | --- |
| 长江结构化反转因子指数增强策略 v1 | `structured_reversal_csi500_v1` | 定义与交易模拟脚本设置 A（综合成本 0.15%、滑点 0.02%）；本次未找到对应已导入交易结果或落盘策略交易报告。应标为“已配置、待实跑核验”，不能标成“已计税”。 |
| 华福情绪系数加权K线评分策略 | `huafu_emotion_weighted_kline` | 定义为部分数据研究路线，未找到本策略 ID 对应的完整交易回测及费用证据。不能用 `kline_assisted_confirmation` 的结果替代本 ID 的完成情况。 |

## 候选复核包内的 6 条子策略

这 6 条路线均有本地候选验证，采用 B；聚宽复核脚本均配置 A，当前没有对应的聚宽实跑结果导入证据。子策略不是额外的 6 个主列表卡片。

| 子策略路线 | 本地因子/策略 ID | 聚宽复核 ID |
| --- | --- | --- |
| 高波动均值回归－中流动性 | `ak_mean_reversion_quality_combo` | `ak_high_vol_mean_reversion_mid_liquidity` |
| 低波动防守确认－中流动性 | `ak_defensive_quality_combo` | `ak_low_vol_defensive_mid_liquidity` |
| 低波动量价趋势－中流动性 | `ak_volume_trend_quality_combo` | `ak_low_vol_volume_trend_mid_liquidity` |
| 高波动反拥挤－中流动性 | `ak_anti_crowding_reversal_combo` | `ak_high_vol_anti_crowding_mid_liquidity` |
| 低波动收缩突破－中流动性 | `ak_contraction_breakout_combo` | `ak_low_vol_contraction_breakout_mid_liquidity` |
| 低波动趋势回踩－中流动性 | `ak_trend_pullback_reversal_combo` | `ak_low_vol_trend_pullback_mid_liquidity` |

## 实际数据核对

读取当前主策略来源中的 199 条展开导入记录，其中包含 6 个未进入当前主列表的 `index_growth_*` 历史策略 ID。本次策略池计数不包含这 6 个历史条目。

对主策略相关的 120 条已导入交易记录与最新 v1 候选包的 14 条交易记录，共 134 条交易结果，核对其保存的曲线点：

- 4,682 个同时保存毛收益、成本、净收益的点满足 `gross_return - cost = period_return`，误差容限 `1e-8`。
- 6,558 个保存换手与费率的点满足成本公式，包含已记录的成本压力倍数，误差容限 `1e-8`。
- 当前 v2 压测报告的 655 笔有效卖出记录，均满足 `sellCost = max(卖出金额 × 0.00025, 5) + 卖出金额 × 0.0005`，允许金额四舍五入误差 0.02 元。
- 旧 JQ质量利润流动性压测的 50 条记录均满足 `return = exitClose / entryClose - 1`，误差容限 `1e-6`；结合无费用、滑点字段，可以确认这是未扣费的原始收益结果。
- AkShare切换策略保存的 20 条预览记录，毛收益与净收益之差均为 0.001，即每期 0.10%。

核对通过只证明保存结果符合这些费用公式，不证明成交模型、股票池或策略有效性已经完整通过审计。保存曲线可能只是尾部或预览，本次没有重算未保存的完整历史。

## 需要统一的问题

1. **历史结果混合口径**：同一策略名下可能同时存在事件毛收益、固定成本净收益和逐笔税费净收益，展示时需要标出结果类型和费用版本。
2. **按日期变化的税费尚未实现**：当前固定 5bp 的卖出印花税不能直接用于整个 2009—2026 历史区间；需引入政策生效日期规则表。
3. **综合成本不等于独立计税**：A、B 已计入成本，但没有逐项证明佣金、印花税、过户费和最低佣金已按实际规则执行。
4. **页面通用费率没有统一控制这些策略**：现有真实结果来自各脚本或外部导入，不能通过修改通用参数自动重算。`/backtest-api/run` 仍调用旧的示意净值生成逻辑，其中 `feeDrag` 不是这些策略的真实成交扣费流程。
5. **旧报告不会因引擎更新自动修正**：特别是旧 JQ 压测不能因当前引擎新增税费而改称“已扣费”；需要以新配置重新运行并生成新报告。

## 证据入口

- [前端主策略合并逻辑](../../../platform/quant-factor-platform/assets/app.js#L3113)
- [策略池与结果来源](../../../platform/quant-factor-platform/server.mjs#L6887)
- [策略定义](../../../platform/quant-factor-platform/data/strategy-definitions.json)
- [通用聚宽交易模拟费用设置](../../../platform/quant-factor-platform/server.mjs#L3395)
- [通用聚宽交易模拟实际扣费](../../../platform/quant-factor-platform/server.mjs#L3528)
- [v1 真实调仓扣费](../../../outputs/sources/joinquant/scripts/build_csi500_lcr_v1_candidate.py#L236)
- [本地候选验证扣费](../../../outputs/sources/akshare/scripts/validate_strategy_candidates.py#L143)
- [本地候选验证费率](../../../outputs/sources/akshare/results/akshare_strategy_candidate_validation.json#L13)
- [AkShare聚宽复核费率](../../../outputs/sources/joinquant/scripts/m_quant_akshare_ohlcv_candidate_review.py#L28)
- [压力测试默认税费](../../../outputs/position-stress/scripts/position_stress_lab.py#L52)
- [压力测试实际卖出计税](../../../outputs/position-stress/scripts/position_stress_lab.py#L1465)
- [当前 v2 压力测试报告](../../../outputs/position-stress/results/position_stress_latest.json)
- [未扣费的旧 JQ 压力测试报告](../../../outputs/position-stress/results/position_stress_20260706_20260713.json)
- [市场仓位事件收益计算](../../../outputs/sources/joinquant/scripts/m_quant_market_regime_position_backtest.py#L148)
- [结构化反转策略模拟扣费](../../../outputs/sources/joinquant/scripts/m_quant_structured_reversal_index_enhancement.py#L155)
- [旧示意净值接口的费用折减](../../../platform/quant-factor-platform/server.mjs#L1300)

本目录保存的 `inventory.json` 为本次读取到的完整主列表、定义、导入记录和最新 v1 候选包快照；`pressure-evidence.json` 保存逐报告费用参数与成交样例；`validation.json` 保存上述数值核对结果。
