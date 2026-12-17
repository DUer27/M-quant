# M-quant 两条日线策略增量包

用于已装好 lowmem14 的 Linux 服务器。**先完成原 14 条部署包的安装和校验，等旧批次结束、没有回测或导入任务时再装本包。** 这个包不会登录服务器、重启服务、修改原策略名单或自动发起回测。无需重传旧包或数据库。

安装后，旧包的 deploy.py verify 会报告 python-engine.mjs 与原始指纹不符，因为旧包只认可更新前的引擎。请保留本包的安装回执，用本包的 check 复核兼容性。不要重新覆盖旧版引擎，MACD 的分组委托需要新版本。

## 1　自己的 Windows 电脑

打开 PowerShell。确认使用原来的维护账号和服务器地址后，复制下面两行。密码只在本机输入，输入时屏幕不会显示字符。若遇到新的 SSH 指纹，请通过云控制台核实。

~~~powershell
Set-Location -LiteralPath "C:\Users\20298\Documents\GitHub\M-quant\outputs\docx-daily-20261215" -ErrorAction Stop
scp -o ConnectTimeout=12 -o ConnectionAttempts=1 -P 22 .\M-quant-daily2-20261215.zip .\M-quant-daily2-20261215.zip.sha256 admin@47.116.189.166:./
~~~

等两个文件都显示 100% 再继续。上传本身不会安装或执行任何策略。

## 2　服务器 Bash 检查

以下各组请在同一个窗口按顺序执行。任何一组报错就停下，保留报错和备份路径。适用于 /opt/m-quant、mquant.service、Node.js 24、Python 3.10 及以上和已初始化的工程师库。

~~~bash
cd "$HOME" &&
ZIP=M-quant-daily2-20261215.zip &&
sha256sum -c "$ZIP.sha256" &&
ROOT=/opt/m-quant &&
STAGE=$(mktemp -d "$HOME/mquant-daily2.XXXXXXXX") &&
PKG="$STAGE/M-quant-daily2-20261215" &&
python3 -m zipfile -e "$ZIP" "$STAGE" &&
cd "$ROOT" &&
DB="$ROOT/platform/quant-factor-platform/data/quant-engineer/quant-engineer.sqlite" &&
OWNER=$(stat -c %U "$DB") &&
printf '工程师库账号 %s\n安装目录 %s\n' "$OWNER" "$STAGE" &&
systemctl is-active mquant.service &&
python3 -B "$PKG/install.py" check
~~~

看到「检查通过」后，在服务实际使用的账号下确认 Docker 可以加载项目的隔离镜像。以下按工程师库所属账号与服务账号相同、使用默认镜像编写。若两者不同，先核对服务配置。检查程序不拉取镜像，不产生订单或业绩。

~~~bash
cd "$ROOT" && sudo -u "$OWNER" node tools/check_python_execution.mjs
~~~

看到 ready 才继续。若提示镜像不存在、Docker 不可用或权限不足，先处理运行环境。不要切换到非隔离运行。

## 3　服务器 Bash 安装和导入

在维护账号有项目目录写权限的前提下，执行下面这一组。安装器核对原文件指纹并备份，只更新 backtest/python-engine.mjs 以支持按组提交相同目标金额，逐只风控和成交规则保持不变。新回测会启动独立 Worker 加载这份文件。已匹配的版本会跳过替换，其他版本如有冲突会停下。

~~~bash
cd "$ROOT" &&
test -n "$OWNER" && test -n "$ZIP" &&
python3 -B "$PKG/install.py" engine &&
IMPORT=$(sudo -u "$OWNER" mktemp -d /var/tmp/mquant-daily2.XXXXXXXX) &&
sudo install -m 600 -o "$OWNER" "$HOME/$ZIP" "$IMPORT/$ZIP" &&
sudo -u "$OWNER" python3 -m zipfile -e "$IMPORT/$ZIP" "$IMPORT" &&
sudo -u "$OWNER" python3 -B "$IMPORT/M-quant-daily2-20261215/install.py" publish
~~~

看到「已核对两条日线策略的入池记录」即完成。重复导入完全相同的包会复用已有的策略编号。记录输出的旧引擎和工程师库备份路径，私有库备份请移入日常受限备份区保管，不要对外传输。出现版本或同名冲突时不要强制覆盖，也不要用旧库直接替换在用库。

## 4　打开策略回测页面

刷新后分别按名称查找，先选一条，历史全 A 股，日期 2023-01-03 至 2023-01-06，检查任务成功和报告可读。实际四天内可能没有成交。两条短测都正常且资源有余量后，再逐条选 2023-01-01 至 2025-12-31。2 GB 服务器只开一个任务，不点「并行回测全部策略」。这个包未在你的服务器上实测资源，出错请先记录任务编号和错误。

- **MACD 动量 · 全A日线版** 使用 12、26、9，原价收盘金叉、DIF 大于 0、当日涨幅至少 1%。按 round(DIF × 100, 1) 降序，平分按代码升序，取前 50。每只目标 2%，空位留现金，落榜清仓。建议最大持仓设为 50。首次入选股票池最多取 126 根收盘价初始化，至少 37 根，其后逐日递推。
- **打板 v2 · 日线降级研究版** 用原文静态降级条件，收盘比涨停价低最多 0.01 元且未触板收盘，涨幅达到对应门槛的 80%，量比至少 0.5，按涨幅排序。量比为当天成交量除以前 5 个有成交日均量。每个新仓目标 20%，最多 5 只，不加仓，空位留现金。订单未成交部分在下一次收盘撤销。按实际买入成交均价亏损达到 5% 或从持仓最高收盘价回落达到 7% 时提交清仓。卖单受阻则继续尝试。没有还原五档盘口、排队或盘中成交。
- 两条均按当时可见的历史股票池运行。沿用平台默认的剔除 ST、上市满 60 个交易日。收盘发信号，下一交易日开盘尝试成交。停牌、涨跌停、交易单位、资金和流动性均可能影响实际持仓。MACD 的 50 只指目标名单，旧仓因停牌等无法卖出时会延后处理。
- 本机已完成三年输入预检和模拟行情的 727 日流程测试。实际账户的三年收益、服务器 Docker 和内存占用须在正式运行时核对。原 14 条的固定批次不包含这两条。旧服务的三年清单可能缺少 Python 静态检查，按单条策略的任务状态及报告确认。
