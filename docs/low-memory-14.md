# M-quant 低内存版 · 14 条策略服务器回测

适用于已有 M-quant 的 Ubuntu 服务器。仅用 **lowmem14** 包。前 4 步不提交回测。每次只执行一组，遇到报错就停，保留错误信息和批次编号。请勿点击网页的「并行回测全部策略」。

## 1　服务器 Bash 确认年度行情库

先确认这台机器上有项目和 5.16 GB 的年度行情库。增量包不含该库。下面的命令只查看文件和可用空间。

```bash
cd /opt/m-quant &&
ls -lh platform/quant-factor-platform/server.mjs outputs/long-backtest/snapshots/5965519cec9743fd1c922fc96671ad830fb3f881d9b56d1e9c9b9b7823390f09/data.sqlite &&
df -h . "$HOME"
```

看到 data.sqlite 约 4.9G 且可用空间充足再继续。若项目和主目录在同一块盘，建议上传前至少留 10 GB。安装器会完整核对 SHA-256。

**仅在缺少底库时使用下一组命令。已有底库请直接去第 2 步。** 确认项目已安装、没有其他任务且磁盘够用。底库连同下载缓存另需约 6 GB 空间。下面先核对项目内的版本，再用一个下载进程安装对应年度库，完成后重新检查空间。若提示版本冲突或下载失败，先停下。

```bash
cd /opt/m-quant &&
grep -q '5965519cec9743fd1c922fc96671ad830fb3f881d9b56d1e9c9b9b7823390f09' data-bundles/annual-data-release.json &&
python3 tools/install_annual_backtest_data.py --project-root /opt/m-quant --workers 1 &&
df -h . "$HOME"
```

## 2　自己电脑的 Windows PowerShell 上传

仅上传以下两个文件，不会安装、启动或重启服务。请核对服务器地址和账号。若提示验证主机身份，先通过云控制台核对 SSH 指纹。只在自己终端输入密码，输入时不会显示字符。

```powershell
Set-Location -LiteralPath "C:\Users\20298\Documents\GitHub\M-quant\outputs\three-year-release-20261214" -ErrorAction Stop
scp -o ConnectTimeout=12 -o ConnectionAttempts=1 -o ServerAliveInterval=15 -o ServerAliveCountMax=2 -l 8192 -P 22 .\M-quant-20261214-lowmem14.zip .\M-quant-20261214-lowmem14.zip.sha256 admin@47.116.189.166:./
```

传输限速约 1 MB/s，约 400 MB 的压缩包最快约 7 分钟。两个文件都显示 100% 后再操作。若卡住，别再开第二个上传窗口。相同路径重传会覆盖同名上传文件，中断的包不能安装。

## 3　回到服务器 Bash 校验与安装

先运行这一行。出现 OK 才表示上传完整。

```bash
cd "$HOME" && sha256sum -c M-quant-20261214-lowmem14.zip.sha256
```

以下命令在同一个 Bash 窗口依次执行。适用于 /opt/m-quant、mquant.service 和本机端口 5555。使用有项目维护权限的账号，建议 Node.js 24 和 Python 3.10 以上。安装器会检查 cf8db51f 的基础依赖以及已安装版本。可以从匹配的原版、13 条预备版或 14 条普通版升级。不要强制覆盖冲突。

```bash
cd "$HOME" &&
ROOT=/opt/m-quant &&
STAGE=$(mktemp -d "$HOME/mquant-lowmem.XXXXXXXX") &&
PKG="$STAGE/M-quant-20261214-lowmem14" &&
BACKUP="$STAGE/before-lowmem14" &&
DROP=/etc/systemd/system/mquant.service.d/90-mquant-lowmem14.conf &&
printf '请保存此路径 STAGE=%s\n' "$STAGE" &&
python3 -m zipfile -e M-quant-20261214-lowmem14.zip "$STAGE" &&
cd "$PKG" &&
sha256sum -c --quiet SHA256SUMS &&
systemctl is-active mquant.service &&
python3 -B deploy.py check --root "$ROOT"
```

看到「预检通过」和覆盖 14 / 16 后再安装。保存 STAGE 路径，保留备份目录。云盘读写较慢时，检查和导入可能持续多分钟，别重复执行。

在没有回测、模拟盘任务和导入任务的维护窗口执行。先按平常方式备份业务数据。下方只停止和启动平台服务，有短暂停机。独立配置文件会在服务重启后继续生效。若已存在同名配置，命令会停下，请先核对。

```bash
cd "$PKG" &&
test -n "$ROOT" && test -n "$BACKUP" &&
printf '%s\n' '[Service]' 'Environment=MQUANT_LOW_MEMORY=1' 'Environment=MQUANT_BACKTEST_CONCURRENCY=1' > "$STAGE/lowmem14.conf" &&
sudo mkdir -p /etc/systemd/system/mquant.service.d &&
sudo test ! -e "$DROP" && sudo test ! -L "$DROP" &&
sudo systemctl stop mquant.service &&
python3 -B deploy.py install --root "$ROOT" --backup "$BACKUP" &&
python3 -B deploy.py verify --root "$ROOT" &&
node --check "$ROOT/platform/quant-factor-platform/server.mjs" &&
sudo install -m 0644 "$STAGE/lowmem14.conf" "$DROP" &&
sudo systemctl daemon-reload &&
sudo systemctl start mquant.service &&
systemctl is-active mquant.service
```

如果服务停下后安装失败，先看文末恢复步骤。启动成功后继续。

## 4　检查服务、可用内存、磁盘和 14 条输入

```bash
cd /opt/m-quant &&
curl --retry 8 --retry-connrefused --retry-delay 2 -fsS http://127.0.0.1:5555/market-data-api/service/health &&
node tools/check_three_year_resources.mjs --systemd --concurrency 1 --ready-14 --low-memory &&
node tools/smoke_three_year_page.cjs --api --ready-14 --low-memory
```

通过条件为资源报告 passed=true、input.ready=14、input.total=14，服务预检 lowMemory=true、batchConcurrency=1、preflight_passed。资源工具会检查 Linux cgroup v2、至少 1 核、320 MiB 的 V8 堆上限、600 MiB 可用内存和安装后 4.5 GiB 可用磁盘。Swap 不计入可用内存。任一检查失败就不要提交。低内存模式将整个服务的批量回测并发固定为 1。

## 5　服务器先跑 4 个交易日

从这一步起，带 --submit 的命令会创建真实回测任务并写入数据库。建议在可恢复的终端执行。短测覆盖 2023-01-03 至 2023-01-06，采用严格零碎股处理。记下 batchId。运行中不要再点网页回测或导入数据。

```bash
cd /opt/m-quant &&
node tools/smoke_three_year_page.cjs --api --ready-14 --low-memory --submit --small
```

只有最后显示 status=passed 和 verified=14 才继续。短测通过仍需关注全期内存和磁盘，真实持仓数量、成交量和报告大小会影响峰值。

## 6　服务器跑完整三年

把第一行引号内的文字换成刚才通过的短测 batchId。命令会重新检查资源、复核短测，再提交 2023-01-01 至 2025-12-31 的 727 个交易日。全期送转产生的零碎股默认向下取整并记录估值差，可能与实际结算不同。

```bash
SMALL_ID='替换为短测的批次编号' &&
cd /opt/m-quant &&
node tools/check_three_year_resources.mjs --systemd --concurrency 1 --ready-14 --low-memory &&
node tools/smoke_three_year_page.cjs --api --ready-14 --low-memory --full --small-batch-id="$SMALL_ID" &&
node tools/smoke_three_year_page.cjs --api --ready-14 --low-memory --submit --full --small-batch-id="$SMALL_ID" --timeout-ms=86400000
```

记下新返回的全期 batchId。以全期 status=passed 且 verified=14 为完成依据。结果在平台回测数据库，验收记录在 outputs/audits/three-year-batch-acceptance/。24 小时是客户端等待时限。断线或超时后原任务可能仍在运行，请先查看平台批次状态，避免重复提交。

原任务结束后用以下命令只读复验。短测复验把 --full 改成 --small。

```bash
BATCH_ID='替换为要复验的批次编号' &&
cd /opt/m-quant &&
node tools/smoke_three_year_page.cjs --api --ready-14 --low-memory --full --batch-id="$BATCH_ID"
```

## 恢复与回滚

若安装器失败且代码和服务配置都没改，只需执行 sudo systemctl start mquant.service。若已完成代码升级，先确保没有正在运行的任务。重新打开 Bash 后，用保存的路径恢复变量。

```bash
STAGE='替换为安装时保存的完整 STAGE 路径' &&
PKG="$STAGE/M-quant-20261214-lowmem14" &&
BACKUP="$STAGE/before-lowmem14" &&
ROOT=/opt/m-quant &&
DROP=/etc/systemd/system/mquant.service.d/90-mquant-lowmem14.conf &&
cd "$PKG" && test -f "$BACKUP/backup.json"
```

以下命令只移走本次新增且内容未变化的配置，恢复本次备份的代码，保留冻结数据和历史结果。若配置文件内容已变化，先人工核对。若安装时没有代码变化、没有生成 backup.json，则仅需核对并移走本次新增的低内存配置，再执行 daemon-reload 和重启服务。

```bash
cd "$PKG" && test -f "$BACKUP/backup.json" &&
( sudo test ! -e "$DROP" || sudo cmp -s "$DROP" "$STAGE/lowmem14.conf" ) &&
sudo systemctl stop mquant.service &&
python3 -B deploy.py rollback --root "$ROOT" --backup "$BACKUP" &&
( sudo test ! -e "$DROP" || sudo mv "$DROP" "$STAGE/lowmem14.disabled" ) &&
sudo systemctl daemon-reload &&
sudo systemctl start mquant.service &&
systemctl is-active mquant.service
```

## 数据范围

本包包含 JQ质量利润流动性策略 v1，财务指标按公告重建，部分缺项沿用原公式的中性分 0.5，尚未证实与聚宽逐值一致。资金跟随策略 v0、主力资金广度K线确认策略 v0 仍缺匹配原分档和信号时间的资金流，本批不会运行这两条。真实输入只读核验和合成回测只用于验证程序，本机未运行真实三年账户。
