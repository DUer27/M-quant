# 三年回测数据Release与一键安装

Git仓库只保存安装脚本、数据包描述和小型清单，约5.16GB的年度数据库通过GitHub Release附件分发。`git pull`不会下载Release附件；更新代码后需执行一次数据安装命令。

## 服务器安装

在服务器项目目录执行：

```bash
cd /opt/m-quant
git pull --ff-only
python3 tools/install_annual_backtest_data.py --project-root /opt/m-quant
```

需要Python 3和SQLite标准库、GitHub下载网络，以及项目数据目录的写入权限；受保护目录可由管理员执行安装。安装器不需要NumPy、pandas、Git LFS或第三方解压程序。当前包建议至少预留7GB磁盘空间，容纳压缩包、解压后的数据库和校验空间。

脚本按`data-bundles/annual-data-release.json`中的固定版本下载，支持分卷断点续传。分卷、解压后数据库SHA-256及SQLite检查通过后，才将数据库发布到`outputs/long-backtest/snapshots/<snapshotId>/data.sqlite`并切换`latest-snapshot.json`。清单历史备份保存在`outputs/long-backtest/manifest-history/`，不覆盖账户、工程师资料或行情采集库。

已有正确的同名快照会复用；已有同名但校验不符的数据库会停止安装，交由管理员核对。下载中断可重跑相同命令；已验证分卷会复用，未完成分卷保留断点。下载缓存保存在`outputs/long-backtest/downloads/<releaseTag>/`，默认保留。

安装完成后，在网页“全A年度回测”中刷新状态并重新检查数据。安装不自动重启服务，也不自动创建回测任务。若出现“已有数据安装任务”，先确认相应任务确已结束，再检查`outputs/long-backtest/.annual-data-install.lock`；不要删除仍在运行任务的锁。

## 离线安装

先从相同Release下载`annual-data-release.json`、所有`.partNNN`分卷和`install_annual_backtest_data.py`到同一目录，然后执行：

```bash
python3 install_annual_backtest_data.py --project-root /opt/m-quant --manifest annual-data-release.json --from-dir .
```

各分卷是同一gzip流的连续部分，不应逐卷单独解压；安装器会按清单顺序合并读取。分卷大小上限为1,000,000,000字节，默认每卷16MB，便于并行传输和失败重试。安装默认4路并行下载，可用`--workers 1`改为串行。

## 维护者打包与发布

```powershell
python tools/build_annual_data_release.py
python tools/publish_annual_data_release.py outputs/release-bundles/annual-data-2023-2025-5965519cec97
```

第二条命令创建或续传Release草稿，不公开发布。测试安装器、用真实数据离线还原并提交配套脚本与描述后，再执行带`--finalize --target <提交SHA>`的相同发布命令。工具使用已有Git凭据或`GH_TOKEN`/`GITHUB_TOKEN`，不在日志或Release中写入密钥；不同内容的同名附件不会被静默覆盖。

输出目录包含数据库gzip分卷、`annual-data-release.json`、原快照清单、独立安装脚本、安装说明和`SHA256SUMS`。维护者应将数据包描述复制到`data-bundles/annual-data-release.json`，并随配套安装脚本提交Git；大数据包留在忽略目录中。

## 范围

本包是2023—2025历史全A年度核心量价策略的冻结输入，包含预热行情、历史成员、因子、状态、公司行动和沪深300基准。源快照身份和原始证据标记按原样保留，分发时不改写成“策略有效”或“全部策略可回测”。安装完整性不代替逐日执行检查，其他策略仍需自己的历史输入和执行适配。

## 本版验证

安装与恢复相关11项测试通过，包括多分卷还原、损坏分卷/错误数据库拦截、已有数据保护、清单备份、断点续传、并行下载顺序及发布续传。实际5,159,571,456字节SQLite压缩为844,350,636字节，按16MB拆成53卷；完整离线安装及SQLite检查通过，还原SHA-256与原快照一致。

还原目录由项目原生`openLongDataset`再次读取并核验SHA-256，确认5596只历史证券、2023-01-03至2025-12-31共727个区间交易日及首日因子可读取。该验证是数据分发与加载验收，没有额外运行或宣称新的策略回测收益。
