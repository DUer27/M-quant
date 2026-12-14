# 2023—2025 三年回测输入预备包 · 13/16

本包供离线导入现有 13 条策略输入。服务器底库尚未核实。财务质量、资金跟随、主力资金广度 K 线确认未包含在本次输入包中。包内不含年度底库、平台代码、回测结果或原始财报。

| 文件 | 用途 |
| --- | --- |
| `inputs-13-of-16.zip` | 369,373,901 字节，含 37 个数据及清单文件和一份内部核验收据 |
| `inputs-13-of-16.zip.sha256` | 源端整包校验值 |
| `inputs-manifest.json` | 目标需已有的年度底库、37 个文件的路径、大小和 SHA-256、已备策略及缺项 |
| `inputs-transfer.py` | Python 3.10+ 标准库导入程序，和项目 `tools/three_year_transfer.py` 相同 |

年度库应位于项目根目录下的 `outputs/long-backtest/snapshots/5965519cec9743fd1c922fc96671ad830fb3f881d9b56d1e9c9b9b7823390f09/data.sqlite`，大小为 5,159,571,456 字节。工具重新计算散列并核对目录名。若已有相同两份底库清单，则只补其余 35 个文件。目标仅有年度库时，最多新增 3,064,309,763 字节。

## 目标端操作

在以上文件所在目录执行。将示例中的目标路径改为实际项目根目录。请用可信来源核对整包 SHA-256。不要直接解压覆盖项目。先执行只读核验。

```powershell
$root = 'D:\M-quant'
$sha = '5b23fa976993ac298337f41944bd1c15b3a6a0e7b13c8ea34603cff3c644801b'
python -B inputs-transfer.py verify --root $root --bundle inputs-13-of-16.zip --sha256 $sha --allow-partial
```

核验通过后，在输入目录无并发读写时导入。目标目录需支持硬链接并有足够可用空间。若报告冲突，请保留原文件并核对版本。工具拒绝覆盖不同内容。

```powershell
python -B inputs-transfer.py import --root $root --bundle inputs-13-of-16.zip --sha256 $sha --allow-partial
python -B inputs-transfer.py verify --root $root --bundle inputs-13-of-16.zip --sha256 $sha --allow-partial
```

导入后再次核验的 `toAdd` 应为空。工具按文件原子新增，常规失败回滚，断电时重放同一包可补齐缺项。当前已在本机隔离目录实测首次新增 37 个文件、再次新增 0 个文件、共 38 个文件与源端一致。服务器部署、运行核验和三年账户回测仍待执行。
