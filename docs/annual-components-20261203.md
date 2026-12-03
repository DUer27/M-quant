# 年度三组件复用接入记录（2026-12-03）

范围：历史沪深北全A，2023-01-01—2025-12-31。已验收目标证券为5596只，股票池与第一条策略的公式、权重保持原定义。

## 复用选择

| 组件 | 实际接入 | 本次补充 |
| --- | --- | --- |
| 因子重算 | `annual_factor_batch.py`、`core_backtest_factors.py`、现有 pandas/NumPy | `annual_factor_runner.py`：单证券滚动指标预处理、SQLite中间落盘、每日完整历史全A截面计算；保留原公式边界重算 |
| 冻结快照 | `prepare_long_backtest.build_bundle`、SQLite、SHA-256 | 绑定所有JSONL与元数据输入哈希；构建前后比对；保护已有同名快照及清单，篡改时报错 |
| 基准核验 | 项目腾讯原始指数适配器、已安装AKShare的新浪指数解码器 | `annual_benchmark.py`：逐日双源核验、基准日和完整日历覆盖、保留原回包和哈希、不插值 |

没有安装Qlib、DVC或RQAlpha。当前任务已具备原策略公式、账户引擎和SQLite快照协议；直接把这些框架代入仍需转换公式或数据协议。本次复用项目和现有环境里可工作的组件，避免另做一套公式或替换账户执行模型。

## 已实际执行

- 沪深300价格指数：含2022-12-30基准日，共728条；2023年242日、2024年242日、2025年243日。
- 腾讯与新浪两来源完整覆盖728日；绝对价差容差为0.011指数点，超容差差异0条，插值0条。这里是价格指数，不能标为全收益指数。
- 原公式等价性验证：使用现有真实核心快照的2026-11-02、11-13、11-27三个截面，共6300个因子值，最大差异约3.1711e-15，超过1e-8的差异0个。此项是组件验证，不是全A三年重算结果。
- 合成输入单元测试验证了因子完整截面与原公式一致、禁止缩池缩日期、未来插值与未知状态阻断、时区时间判断、任务互斥和快照篡改识别。

证据：

- `outputs/long-backtest/pipeline/benchmark-verification.json`
- `outputs/long-backtest/pipeline/benchmark/benchmark.jsonl`
- `outputs/long-backtest/pipeline/component-validation/formula-validation.json`
- `outputs/long-backtest/pipeline/components-status.json`

## 执行入口

在项目根目录使用已配置的Python环境：

```powershell
python -B tools/annual_components.py --action run --fetch
```

`--fetch`只请求尚无缓存的公开指数数据。已禁用的BaoStock与SSE静态域名不在调用链中。去掉该参数只复用缓存。

也可分别执行：

```powershell
python -B tools/annual_components.py --action benchmark --fetch
python -B tools/annual_components.py --action factors
python -B tools/annual_components.py --action freeze
python -B tools/annual_components.py --action check
```

默认输入为`outputs/long-backtest/bundle`，采用已有`mquant-long-snapshot.v1`协议。`meta.json`、`calendar.jsonl`、`securities.jsonl`、`bars.jsonl`、`memberships.jsonl`、`actions.jsonl`由前置数据装配阶段提供。因子命令生成`factors.jsonl`；通过核验的基准输出复制为`benchmark.jsonl`，随后交给原有快照构建器。

全量因子只能在历史成员、代码沿革、退市覆盖、公司行动、逐日状态等输入证据齐备后运行。预热与每年交易日历必须完整；正式入口会核对5596只目标证券集合及三年完整交易日集合。股票池不足、缺行、未知ST/停牌状态、未来可见数据会报错，不静默过滤。

运行采用SQLite互斥，防止两个组件任务同时改写发布结果。流式中间库保存在`pipeline/factor-run`下的临时目录，成功或受控失败后清理；该库不是正式快照。单次运行失败不发布半份因子。

## 仍未完成的实际数据工作

基准已经通过，原公式执行器已经通过对照。全A实际因子重算和正式快照尚未完成。

当前第二阶段工作库仍有2294条未知交易状态、2条交易状态来源冲突、2292条未解释行情缺口；这些集合有交集，不能相加。公司行动派息日/送转上市日、特殊交易阶段与价格限制、2023年前预热数据还需核齐。现有逐日状态证据SQLite不能直接冒充包含全部上述数据的正式输入。

因此统一入口会如实报告标准bundle输入缺失，并阻断全A因子及冻结阶段。原有五阶段政策不因此改为完成；`canRunBacktest`保持false。

用户授权的前后均值行情保留在独立探索性用途，因其包含未来信息，不能被本组件标记为严格历史可用数据。ST、停牌、公司行动与复权因子不使用均值构造。

正式快照生成后仍为`awaiting_engine_audit`，必须继续经过原有年度引擎逐日检查和2023—2025连续回测验收，才可声明整段回测成功。
