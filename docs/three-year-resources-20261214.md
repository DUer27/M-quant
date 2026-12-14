# 三年回测容量预检

仅首批 14 条时，执行 `node tools/check_three_year_resources.mjs --systemd --ready-14 --concurrency 1`。检查 2 条年度策略和 12 条独立快照。核对 `input.ready=14`、`input.total=14`、`passed=true`。全池统计见 `input.fullPool`。其他策略缺失不会挡住本批，选中策略缺失、输入文件损坏或资源不足仍会阻止通过。下文未带 `--ready-14` 的命令检查全池。

[检查程序](../tools/check_three_year_resources.mjs)在当前机器上运行，使用 Node 的 `node:sqlite`、Python 3.10+ 标准库和本项目迁移工具。检查 16 条登记路线，不启动账户回测，不调整服务设置。只在业务目录内建立独立临时目录验证 SQLite 的 WAL 和完整性，完成后移除临时目录。新生成的 Python 策略另行检查依赖、容器与隔离执行。

## 本机结果

[最终本机检查](../outputs/audits/three-year-prep-20261214/capacity-check.json)返回状态码 2。尚缺 3 条输入，本机当时可用内存约 2.75 GB，容量估算未放行。当前 16 条使用年度和策略池执行器，本机未检测到可用的 Python 容器镜像，暂不影响这 16 条。未连接云端。

| 真实输入样本 | JSON 大小 | 只读校验的进程峰值内存 |
| --- | ---: | ---: |
| 市场状态切换 | 168 MB | 936 MB |
| 缩量突破组合 | 227 MB | 1.18 GB |
| 低拥挤反转 v0 | 449 MB | 2.18 GB |

样本均在单独进程内通过 727 日输入校验。重测一份快照可用 `node tools/profile_three_year_input.mjs . csi500_low_crowding_reversal_index_enhancement_v0`。该命令会读取整份 JSON，运行前请留足内存。只读阶段无法测得完整成交账本和多任务同时执行的真实峰值。

## 部署时检查

在已加载对应代码的服务器项目根目录，使用与服务相同的运行用户、Node 版本和堆参数。导入前可附上由源端和目标端真实清单生成的迁移计划，估算额外磁盘空间。导入后不再传入已完成的计划。以下示例按 2 个并发任务试算，工具不会修改服务的并发数。

```bash
node tools/check_three_year_resources.mjs --systemd --concurrency 2 --plan plan.json --out before-import.json
node tools/check_three_year_resources.mjs --systemd --concurrency 2 --out after-import.json
```

- `--systemd` 读取活动的 `mquant.service` 在 Linux cgroup v2 下的 CPU 配额、CPU 集合和内存上限，同时考虑父级限制。普通模式检查当前进程环境。命令行 `--concurrency` 优先，其次读取检查进程的 `MQUANT_BACKTEST_CONCURRENCY`，两者均未设时按 16 条计。显式传入服务实际配置可避免登录终端和服务环境不一致。
- 输出文件必须是新文件。退出码 0 表示本次输入和预算检查通过，2 表示检查完成但有阻断项，1 表示工具或环境错误。核对 `blockers`、`input` 和 `budget`。导入前目标数据缺失、使用模拟计划均会阻断最终放行。待输入齐全后应再次检查。
- 加 `--require-python` 会要求 Docker 和指定镜像可用。镜像使用检查进程中的 `MQUANT_PYTHON_IMAGE` 或平台默认值。服务器部署后用 `node tools/check_python_execution.mjs` 单独验证 Python 实际运行能力。

## 如何理解容量建议

三个样本的校验峰值约为 JSON 文件的 4.84 至 5.59 倍。按每个策略池任务 6 倍文件大小加 256 MiB、每个年度任务 1.25 GiB、主线程缓存与预检 8 倍最大文件加 512 MiB 进行保守试算。缺失输入暂用最大已知文件估算。按内存开销从大到小计算并发，建议值再受可用 CPU、磁盘及 Node 堆限制。建议 0 表示当前不宜按此预算启动。

本轮 16 条同时运行的估算为约 37 GB 可用内存。该估算会随输入和环境变化。服务器需先用真实小区间观察实际内存，再确定服务的 `MQUANT_BACKTEST_CONCURRENCY`。降低并发时队列仍会执行整批策略。磁盘预估计入两倍增量字节用于包和解压暂存，每条归档预留 256 MiB，另留 1 GiB。不同挂载点需分别核对空间。
