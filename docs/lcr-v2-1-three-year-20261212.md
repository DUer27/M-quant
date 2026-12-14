# 低拥挤反转指数增强试验版 v2.1 三年回测输入

2026-12-13 更新：下面保留的是12月12日的核对记录。当前 `prepare_lcr_v2_1_three_year.py` 已替换为原公式准备入口，先检查真实历史成分，放行后调用 `prepare_pool_backtest.py`；两者共用 `lcr_input_contract.load_original_scores()`，直接读取原 `position_stress_lab.py:add_strategy_scores`。不再生成下面描述的代理评分实验。当前缺2023年成分，默认运行会在准备前失败退出，且不覆盖正式输入。检查命令与逐日缺口见 [本轮说明](three-year-readiness-20261213.md)。

`tools/prepare_lcr_v2_1_three_year.py` 是覆盖 `2023-01-01` 至 `2025-12-31` 的独立代理评分实验生成器。2026-12-12 复核发现它的三项核心因子加权公式与原 `position_stress_lab.py` 的 v2.1 公式不同，因此不能作为原 v2.1 的三年输入。

输入来自已核验的年度 SQLite 日线、交易状态、涨跌停、证券主表和公司行动；基准单独读取真实中证500指数 `000905` 的历史行情。每日从当时可见的全A成员中按冻结量价分数取前500只作为动态代理池，再按 `low_crowding_reversal_score` 选股，次日开盘成交并沿用 v2.1 动态持仓规则、费用和账户检查。

现已将输出隔离到 `outputs/pool-backtest/experiments/`，使用独立 `annual_core_factor_proxy_experiment_v1` variant；禁止通过 `--output` 覆盖 `outputs/pool-backtest/inputs/`。原策略执行器会拒绝该 variant。数据库哈希改为计算一次，避免每个交易日重新扫描约5GB文件。仅生成独立实验输入的命令：

```bash
python tools/prepare_lcr_v2_1_three_year.py
```

本轮原策略 `latest.json` 仍只覆盖 `2025-10-09` 至 `2025-12-31`；不能在页面宣称 v2.1 已有完整三年输入。补齐原公式所需数据与历史股票池后，需另行冻结专属快照并实际执行验收。
