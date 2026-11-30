# 策略回测第2阶段：真实数据源验证报告

验证时间：2026-11-26T18:51:10+08:00。版本：2.0.0。

本报告只记录真实请求、原始小样本和本地只读审计。没有生成、插值、补造行情或任何回测绩效。

## 验证结论

数据源验证工作已执行，正式回测数据门禁仍未放行。接口返回200或有旧年份K线，不等于历史成分、交易状态、公司行动和近期完整性全部具备。

| 能力 | 样本状态 | 正式回测 |
| --- | --- | --- |
| 2009年历史不复权行情 | verified_sample | 未放行 |
| 上一交易日增量行情 | partial | 未放行 |
| 历史与近期基准指数 | verified_sample | 未放行 |
| 带生效日期的历史成分股 | unverified | 未放行 |
| 退市股票的历史行情和证券主表 | partial | 未放行 |
| 历史ST、停牌、涨跌停及上市天数 | unverified | 未放行 |
| 不复权价格、复权因子和公司行动 | partial | 未放行 |
| 完整交易日历及上一交易日解析 | partial | 未放行 |
| 有官方来源的生效日期税费表 | unverified | 未放行 |

## 行情逐请求结果

| 请求ID | 状态 | 行数 | 实际区间 |
| --- | --- | --- | --- |
| `eastmoney_action_qfq` | verified_sample | 41 | 2023-06-01 ～ 2023-07-31 |
| `eastmoney_action_raw` | verified_sample | 41 | 2023-06-01 ～ 2023-07-31 |
| `eastmoney_benchmark_old` | verified_sample | 12 | 2009-01-05 ～ 2009-01-20 |
| `eastmoney_benchmark_recent` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `eastmoney_delisted_old` | verified_sample | 12 | 2009-01-05 ～ 2009-01-20 |
| `eastmoney_old_qfq` | network_error | — | — ～ — |
| `eastmoney_old_sh_raw` | network_error | — | — ～ — |
| `eastmoney_old_sz_raw` | network_error | — | — ～ — |
| `eastmoney_recent_chinext` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `eastmoney_recent_star` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `eastmoney_recent_stock` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `eastmoney_recent_sz` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `eastmoney_suspension_window` | empty | 0 | — ～ — |
| `eastmoney_warmup_raw` | network_error | — | — ～ — |
| `tencent_action_qfq` | verified_sample | 41 | 2023-06-01 ～ 2023-07-31 |
| `tencent_action_raw` | verified_sample | 41 | 2023-06-01 ～ 2023-07-31 |
| `tencent_benchmark_old` | verified_sample | 12 | 2009-01-05 ～ 2009-01-20 |
| `tencent_benchmark_recent` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `tencent_delisted_old` | verified_sample | 12 | 2009-01-05 ～ 2009-01-20 |
| `tencent_old_qfq` | partial | 12 | 2009-01-05 ～ 2009-01-20 |
| `tencent_old_sh_raw` | verified_sample | 12 | 2009-01-05 ～ 2009-01-20 |
| `tencent_old_sz_raw` | verified_sample | 12 | 2009-01-05 ～ 2009-01-20 |
| `tencent_recent_chinext` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `tencent_recent_star` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `tencent_recent_stock` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `tencent_recent_sz` | verified_sample | 13 | 2026-11-09 ～ 2026-11-25 |
| `tencent_suspension_window` | empty | 0 | — ～ — |
| `tencent_warmup_raw` | verified_sample | 13 | 2008-01-02 ～ 2008-01-18 |

## 关键限制

- 近期请求截止日为验证日前一自然日；上一交易日必须由真实交易日历解析，本阶段没有将自然日减一冒充交易日。
- 前复权老价格可能非正；保留原样作为数据特性，不用于成交账本。不复权价格存在非正值时校验不通过。
- 原价和复权价对照不能替代完整复权因子、现金分红/送转/退市处理和可用时间。
- K线缺行或空返回不能证明停牌；缺少明确历史状态时不能模拟为正常成交。
- 当前成分股、当前ST名称及单只退市样本不能替代当时的股票池和证券主表。
- 一次近期采样不能承诺每日更新SLA；连续交易日更新和重试属于第8阶段。

## 聚宽权限

凭证与SDK检测：`{"accountPresent": false, "passwordPresent": false, "clientInstalled": false, "status": "auth_required"}`。只保存布尔状态，不保存账号密码。

## 公开补充来源

Baostock探测状态：`dependency_unavailable`。详见baostock.json；只有真实返回并经过日期校验的字段才计作证据。

## 本地缓存

发现5581个CSV缓存，实际只读审计24个样本；详见local-audit.json。

## 第3阶段建议

1. 可先用已核验的不复权行情、基准及来源版本建立小区间存储，保留复权序列分层。
2. 补齐历史成分、历史ST/停牌/涨跌停、上市退市主表、公司行动与完整日历后再运行正式策略。
3. 优先验证聚宽同一来源全字段；没有权限时保留公开行情研究数据，并明确阻断缺失的成交/历史成分能力。
4. 原始响应保存SHA-256，脚本可重跑；不得静默用其他来源或代理字段替代缺口。

该阶段完成的是数据源能力核验，不代表2009—2026数据已全部采集，也不代表可以开始正式撮合。
