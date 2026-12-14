# M-quant · 14 条策略服务器部署与三年回测

2026-12-14 版，适用于已有 M-quant 的 Linux 服务器。**只上传 `M-quant-20261214-ready14.zip` 和同名 `.sha256`** 到维护账号主目录。可以直接安装，也可以从 13 条预备版升级。安装和预检均不发起回测。使用 Bash，在同一个终端按顺序执行，每组都成功后再继续。

本批已含 **JQ质量利润流动性策略 v1**。只排除 **资金跟随策略 v0** 和 **主力资金广度K线确认策略 v0**，两者缺少符合原策略分档和信号时间的资金流。保留完整策略目录。**请用下方带 `--ready-14` 的命令，网页的「并行回测全部策略」会连同缺数据的策略一起提交。**

## 1. 核对服务器与上传文件

- 默认路径 `/opt/m-quant`，服务 `mquant.service`，本机端口 5555。维护账号须能读写项目和备份目录，服务账号须能读写项目运行目录。以下步骤仅管理服务时使用 sudo。建议 Node.js 24，Python 3.10 以上，同一文件系统支持硬链接。
- 本包基于 `cf8db51f` 和已整合的 13 条预备包。安装器会核对代码版本、配置、输入及年度底库。遇到同名不同内容文件时先保留原件。不要用强制覆盖解决冲突。
- 服务器已有年度底库时，建议预留约 10 GB 磁盘空间，含上传、解包、最多 3.29 GB 新增输入和结果余量。单并发保守估算需要约 7.1 GB 可用内存，按第 3 步实测决定。
- 5.16 GB 的年度行情库不在增量包中。底库 SHA-256 为 `5965519cec9743fd1c922fc96671ad830fb3f881d9b56d1e9c9b9b7823390f09`。若提示缺少 `data.sqlite`，先按项目 `docs/annual-data-release-install.md` 安装对应底库，命令为 `cd /opt/m-quant && python3 tools/install_annual_backtest_data.py --project-root /opt/m-quant`。底库版本有冲突时先核对，不覆盖。

```bash
cd "$HOME" &&
sha256sum -c M-quant-20261214-ready14.zip.sha256 &&
ROOT=/opt/m-quant &&
STAGE=$(mktemp -d "$HOME/mquant14.XXXXXXXX") &&
python3 -m zipfile -e M-quant-20261214-ready14.zip "$STAGE" &&
PKG="$STAGE/M-quant-20261214-ready14" &&
BACKUP="$HOME/mquant-before14-$(date +%Y%m%d-%H%M%S)" &&
printf '安装目录 %s\n备份目录 %s\n' "$PKG" "$BACKUP" &&
cd "$PKG" &&
sha256sum -c --quiet SHA256SUMS &&
systemctl is-active mquant.service &&
python3 -B deploy.py check --root "$ROOT"
```

看到「预检通过」和覆盖 14 / 16 后，保存输出的安装、备份目录。此时服务仍在运行。未通过时先排查原因。

## 2. 在空闲维护窗口安装

先确认没有回测、模拟盘或数据导入任务在运行，按平时方式备份业务数据。安装器单独备份本次修改的代码与配置。使用上一步的终端。

```bash
cd "$PKG" &&
sudo systemctl stop mquant.service &&
python3 -B deploy.py install --root "$ROOT" --backup "$BACKUP" &&
python3 -B deploy.py verify --root "$ROOT" &&
node --check "$ROOT/platform/quant-factor-platform/server.mjs" &&
sudo systemctl start mquant.service &&
systemctl is-active mquant.service
```

等待服务启动，然后检查健康状态。若中途报错，按文末说明恢复服务。

```bash
curl --retry 8 --retry-connrefused --retry-delay 2 -fsS http://127.0.0.1:5555/market-data-api/service/health
```

## 3. 只读预检

使用服务相同的 Node.js 版本、堆限制和运行账号。资源检查读取 Linux cgroup v2 下的活动服务限额，使用独立临时库验证 SQLite，随后清理。平台接口沿用现有本机登录设置。

```bash
cd /opt/m-quant &&
node tools/check_three_year_resources.mjs --systemd --ready-14 --concurrency 1 &&
node tools/smoke_three_year_page.cjs --api --ready-14
```

应看到 `input.ready=14`、`input.total=14`、`passed=true` 和 `preflight_passed`。全池仍可显示 14/16。若显示 `MEMORY_BUDGET`、`DISK_BUDGET` 等阻断项，先解决再提交。仅此批限制每次运行 1 条，自动依次执行 14 条，不修改服务全局并发。

## 4. 手动提交短测和三年回测

以下带 `--submit` 的命令会在服务器创建真实回测任务并写入结果库。建议使用 tmux 等可恢复的终端。第一步运行 2023-01-03 至 2023-01-06 共 4 个交易日，默认严格处理零碎股。

```bash
cd /opt/m-quant &&
node tools/smoke_three_year_page.cjs --api --ready-14 --submit --small
```

等待 `status=passed` 且 `verified=14`，把返回的短测 `batchId` 填入下一组命令。第一条 Node 命令复核短测，成功后第二条发起 2023-01-01 至 2025-12-31 共 727 个交易日的回测。全期送转产生的零碎股默认向下取整并记录估值差，可能与实际结算不同。

```bash
cd /opt/m-quant &&
SMALL_ID='替换为成功短测的批次编号' &&
node tools/smoke_three_year_page.cjs --api --ready-14 --full --small-batch-id="$SMALL_ID" &&
node tools/smoke_three_year_page.cjs --api --ready-14 --submit --full --small-batch-id="$SMALL_ID" --timeout-ms=86400000
```

记下新返回的全期 `batchId`。结果可在平台回测数据库查看。验收报告位于项目的 `outputs/audits/three-year-batch-acceptance/`。以全期 `passed` 且 `verified=14` 为完成依据。24 小时是客户端等待时限，超时、断线不会自动取消服务器任务。

## 5. 断线复核与回滚

先在页面确认原批次状态，避免重复提交。任务已结束后用对应编号只读复核。复核短测将 `--full` 改为 `--small`。暂停、失败、待补存均未完成验收。

```bash
cd /opt/m-quant &&
FULL_ID='替换为全期批次编号' &&
node tools/smoke_three_year_page.cjs --api --ready-14 --full --batch-id="$FULL_ID"
```

安装异常时先核对 `sudo journalctl -u mquant.service -n 80 --no-pager`。若没有修改代码且原服务已停止，执行 `sudo systemctl start mquant.service`。若已更新代码，需要回滚时，使用安装时保存的 ROOT、PKG、BACKUP。只有本次实际写入过代码并生成 `backup.json` 的备份可用于回滚。

```bash
cd "$PKG" &&
test -f "$BACKUP/backup.json" &&
sudo systemctl stop mquant.service &&
python3 -B deploy.py rollback --root "$ROOT" --backup "$BACKUP" &&
sudo systemctl start mquant.service &&
systemctl is-active mquant.service
```

回滚恢复本次代码和配置，保留新增冻结数据和业绩。若安装后代码又被改过，先核实差异。服务器安装器不会删除历史结果或强制更新 Git 分支。

## 数据说明

财务策略按巨潮公告重建原始指标，保留无法核验的缺项，原公式在排名时对缺项给中性分 0.5。逐日 Top30 共 21,810 个席位中有 1,999 个部分缺项，均非全缺。未证实数值与聚宽供应商逐项一致。输入核验不代表已跑出收益。
