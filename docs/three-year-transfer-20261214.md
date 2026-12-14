# 三年回测输入的离线增量迁移

> 本页记录早期阶段。财务质量策略已通过输入核验，最新范围见[14 条输入核验和离线包说明](three-year-ready14-20261214.md)。

2026-12-14，本机已逐文件读取并核对 38 个文件。范围为 2023—2025 年、727 个交易日。按已移除长江结构化反转的 16 条策略计，13 条有冻结输入，剩余财务质量、资金跟随、主力资金广度 K 线确认 3 条待补。K 线可选全 A 或沪深 300，按一条策略计数。

| 本次核对项 | 结果 |
| --- | --- |
| 年度底库 | 5,159,571,456 字节，SHA-256 为 `5965519cec9743fd1c922fc96671ad830fb3f881d9b56d1e9c9b9b7823390f09` |
| 源端输入 | 底库与内外清单 3 个文件、共享数据和清单 13 个文件、11 个策略快照和对应的 11 份 `latest.json` |
| 既有审计 | 三组年度库与股票池组合、11 个专属快照均与原先通过逐字段核验的 ID 一致 |
| 规划假设 | 假定目标已有同一年度底库和两份清单，其余数据为空，可复用 5,159,577,296 字节，另需补 35 个文件，未压缩共 3,064,303,923 字节 |

只读盘点与模拟计划见 [本机清单](../outputs/audits/three-year-prep-20261214/transfer/inventory.json)、[模拟计划](../outputs/audits/three-year-prep-20261214/transfer/plan-base-only.json)、[收据核验](../outputs/audits/three-year-prep-20261214/transfer/receipt-check.json)。模拟计划固定为 `simulated=true`、`canTransfer=false`。后续已另行生成真实输入离线预备包，未连接目标服务器或启动回测。

## 无目标清单时的 13 条预备包

已有 [输入预备包](../outputs/three-year-release-20261214/inputs-13-of-16.zip)、[逐文件清单](../outputs/three-year-release-20261214/inputs-manifest.json) 和 [目标端使用说明](../outputs/three-year-release-20261214/inputs-README.md)。仅在需要重新制作预备包时执行以下命令，输出路径必须未占用。

```powershell
python -B tools/three_year_transfer.py prepare-offline --assume-same-base --root . --bundle prep-13.zip
```

该命令只允许上表 13 条输入恰好齐备、缺少指定 3 条的情况。源端重新计算 SHA-256，核对年度股票池绑定及各专属快照的 727 日逐字段审计收据。这里唯一的复用假设为目标有相同的 `data.sqlite`，故包内也附带两份年度清单。若目标已具备这两份清单，将复用它们，补入其余 35 个文件。目标只有匹配的底库时，需补入全部 37 个文件。两种情况均另外读取包内 `transfer.json` 作为校验凭据。

预备包标记为 `targetVerified=false`、`baseMatched=null`、`canTransfer=false`。该命令不会生成目标盘点结果、不改变正式打包规则。目标核验及导入均须明确传入 `--allow-partial`，每次都将读取实际年度底库校验 SHA-256。服务器底库缺失、内容不符或已有同名不同内容的文件时停止。

## 1. 在两端分别盘点

工具 [three_year_transfer.py](../tools/three_year_transfer.py) 仅依赖 Python 3.10+ 标准库。以下命令在对应端项目根目录执行。输出路径必须是新文件。省略 `--out` 可直接读取 JSON。先在服务器生成 `server.json`，再将这份小清单带回源端。

```powershell
python -B tools/three_year_transfer.py inventory --root . --out server.json
```

在源端生成清单并比较。没有目标清单时，可单独使用最后一条模拟命令估算体积。

```powershell
python -B tools/three_year_transfer.py inventory --root . --out local.json
python -B tools/three_year_transfer.py plan --source local.json --target server.json --out plan.json
python -B tools/three_year_transfer.py plan --source local.json --simulate-base-only
```

- `inventory` 按真实文件字节计算 SHA-256，核对快照 ID、日期、727 个因子日、成分与基准清单。清单中的 `ready` 只统计文件覆盖，进一步查看 `missingShared` 和 `errors`。本工具不执行账户撮合。
- `plan` 中的 `transfer`、`reuse`、`conflicts` 分别列出缺少的文件、可复用文件和目标已有同名异内容文件。正式打包要求 `baseMatched=true` 且 `canTransfer=true`。底库缺失或不同即阻断，不自动运送或替换底库。
- 目标有其他年份、其他版本的 `latest.json` 或不同映射时，先保留原目录，核对版本，必要时选择单独的项目数据副本承接新版本。工具不会覆盖旧快照、指针或数据库。目标单独存在的未索引文件在导入前仍会重新比较。

## 2. 在源端打包

打包会从源目录重新盘点，核对 `tools/audit_three_year_executors.mjs` 生成的 `outputs/audits/three-year-executors-20261213/validation.json`，也支持通过 `--audit` 指定同格式的新收据。补齐最后三条后须用对应新收据，旧收据无法放行新快照。默认要求 16 条完整，当前 13 条仅可显式使用 `--allow-partial` 作为预备包。

```powershell
python -B tools/three_year_transfer.py pack --root . --target server.json --bundle delta.zip
```

限定文件包括策略快照和清单、三年及预热沪深 300 与中证 500 成分、证券身份映射、指数基准与配套清单。ZIP 内含校验收据。原始 PDF、采集缓存、账号、运行队列和业绩库都不在白名单内。迁移包适合执行已冻结的回测，重新生成因子仍需原始来源。用可信渠道保留源端打包输出的 `sha256`。

## 3. 目标离线校验与导入

将环境变量 `MQUANT_DELTA_SHA256` 设为源端传来的整包散列。预备包需在下列两条命令分别追加 `--allow-partial`。正式包省略该参数。

```powershell
python -B tools/three_year_transfer.py verify --root . --bundle delta.zip --sha256 $env:MQUANT_DELTA_SHA256
python -B tools/three_year_transfer.py import --root . --bundle delta.zip --sha256 $env:MQUANT_DELTA_SHA256
python -B tools/three_year_transfer.py inventory --root . --out server-after.json
```

`verify` 只读。导入会重新校验包、复用文件及所有新增文件，拒绝额外路径、软链接和目录联接。使用支持硬链接的同一文件系统，例如 NTFS 或 ext4。可用空间应覆盖存放的压缩包和待补文件解压体积。离线导入期间避免并发更新或读取正在发布的输入。

新文件全部验证后才逐个原子发布，先写数据，最后写策略指针。常规异常会撤销本次新增的文件。进程被强制终止或断电时，多个目录不具备整批原子性，可能保留已校验的新文件。重新运行同一包将复用相同内容，只补缺少的文件。最后再次比较两端清单，确认 `transfer` 和 `conflicts` 均为空，再按策略做服务器运行验收。

## 隔离验证

```powershell
python -B -X utf8 -m unittest -v tools.test_three_year_transfer
```

[10 项测试](../outputs/audits/three-year-release-20261214/transfer/tests.log) 使用临时合成文件，覆盖无目标清单的离线预备、预备导入、再增量补齐至 16 条、重复导入、冲突、校验失败、旧收据、越界路径及发布失败回滚。当前 Windows 环境不允许创建软链接，目录联接拒绝路径使用模拟的重解析点属性验证。

[真实预备包的隔离验证](../outputs/audits/three-year-release-20261214/transfer/isolation.json) 仅通过硬链接读取年度底库。首次导入新增 37 个文件，再导入新增 0 个文件。与底库合计 38 个文件和源端散列一致。模拟的清单冲突、底库冲突均被拒绝，原内容保持不变。验证结束后已清理临时目录。
