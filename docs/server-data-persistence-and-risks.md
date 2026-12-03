# 服务器数据持久化与运行风险

更新时间：2026-12-03

本文说明 M-quant 通过服务器域名访问时，数据保存在哪里、哪些数据会被代码更新保留，以及当前必须注意的持久化和备份风险。

## 1. 当前部署结构

当前生产实例运行在服务器目录：

```text
/opt/m-quant
```

Node 服务由 systemd 管理：

```text
服务：mquant.service
工作目录：/opt/m-quant/platform/quant-factor-platform
内部监听：127.0.0.1:5555
公网入口：Nginx + HTTPS
```

域名、Cloudflare 和 HTTPS 只负责访问入口，不负责保存业务数据。通过同一个服务器域名进入平台的用户，共享同一个服务器实例和数据目录。

## 2. 主要数据保存位置

### 2.1 量化工程师资料和分析数据库

```text
/opt/m-quant/platform/quant-factor-platform/data/quant-engineer/quant-engineer.sqlite
/opt/m-quant/platform/quant-factor-platform/data/quant-engineer/documents/
```

这里保存：

- 上传的 PDF、DOCX、TXT 等资料；
- 资料元数据和摘要文本；
- 量化工程师分析记录；
- 因子定义；
- 策略定义；
- 验证要求和分析关联关系。

SQLite 使用 WAL 模式，相关的 `-wal` 和 `-shm` 文件也是数据库运行文件，不得手工删除或提交到 GitHub。

### 2.2 平台状态和导入结果

```text
/opt/m-quant/platform/quant-factor-platform/data/
```

典型文件包括：

```text
state.json
strategy-definitions.json
imported-backtest-results.json
imported-paper-watch-ledger.json
position-stress-selection.json
```

这些文件保存平台偏好、策略状态、导入结果和部分业务状态。

### 2.3 行情和日内运行数据

```text
/opt/m-quant/outputs/live-market-data/
```

这里保存：

- 日线和分钟行情缓存；
- 日内行情 SQLite 数据库；
- 行情中心状态；
- 历史补采状态；
- 数据质量审计；
- 采集快照和运行日志；
- 因子活动运行结果。

### 2.4 模拟盘数据

```text
/opt/m-quant/outputs/live-market-data/paper-desk/
/opt/m-quant/outputs/live-market-data/paper-replay/
/opt/m-quant/outputs/live-market-data/paper-real-feed/
```

这里保存模拟账户、持仓、订单、撮合结果、回放账户、行情接收状态和交易证据。模拟盘数据不是浏览器缓存，关闭浏览器或重启服务后仍应保留。

### 2.5 研究、回测和导出结果

```text
/opt/m-quant/outputs/
```

因子、策略、短回测、核心回测、压力测试、审计和模拟观察结果都可能写入该目录。行情原始数据通常比代码大很多，并且会随着自动更新继续增长。

## 3. 文件解析运行依赖

量化工程师的文件分析依赖服务器上的格式解析工具。生产服务器应安装：

```bash
sudo apt-get install -y poppler-utils unzip antiword
```

对应关系：

- `poppler-utils` 提供 `pdftotext`，用于 PDF；
- `unzip` 用于 DOCX 的 Word XML；
- `antiword` 用于旧版 `.doc`；
- XLS/XLSX/PPTX 等 OOXML 文件由项目内的 `tools/extract_document_text.py` 提取文本。

如果只上传文件但服务器缺少这些依赖，文件可能仍会保存到数据库，但正文为空，模型就无法从文件中产生因子。升级或迁移服务器后必须重新检查这些依赖。

## 3. 共享范围

### 通过服务器域名访问

使用：

```text
https://duer2727.dpdns.org/
```

的用户访问的是同一台服务器，因此量化工程师资料、分析记录和服务器端模拟盘数据是共享的。当前系统没有按登录用户隔离量化工程师数据库或模拟盘账本。

### 在本地 localhost 运行

如果某个用户在自己的电脑运行：

```text
http://127.0.0.1:5555
```

那么他的数据会写到自己的本地工作区，不会自动同步到服务器，也不会自动出现在服务器域名对应的实例中。

## 4. 代码更新与数据保护

部署同步时，以下服务器运行数据应被保留，不应被本地代码覆盖：

```text
platform/quant-factor-platform/.env.local
platform/quant-factor-platform/data/quant-engineer/
outputs/live-market-data/
.venv/
```

其中：

- `.env.local` 包含 API 配置和访问密钥，不进入 GitHub；
- `quant-engineer/` 包含 SQLite 数据库和用户上传资料；
- `live-market-data/` 包含行情、日内和模拟盘运行数据；
- `.venv/` 是服务器 Python 运行环境。

如果重装系统、删除 `/opt/m-quant`、手工覆盖数据库，以上保护规则不会阻止数据丢失。执行迁移、恢复或清理前必须先备份。

## 5. 当前风险标注

### 高风险：当前尚未配置异地备份

目前业务数据主要保存在服务器本地磁盘，尚未配置自动上传到 OSS、另一台服务器或其他异地存储的备份任务。因此以下事件可能导致数据丢失：

- 云服务器磁盘损坏；
- 实例被重置、释放或误删除；
- 误删 `/opt/m-quant`；
- 手工删除 SQLite 数据库或 WAL 文件；
- 磁盘空间耗尽导致写入失败；
- 未验证的恢复操作覆盖了新数据。

特别需要保护：

```text
platform/quant-factor-platform/data/quant-engineer/
outputs/live-market-data/paper-desk/
outputs/live-market-data/paper-replay/
outputs/live-market-data/paper-real-feed/
```

### 中风险：磁盘空间会持续增长

行情缓存、历史数据、快照、日志和回测结果会持续增加。磁盘空间不足时，可能出现：

- 文件写入失败；
- SQLite 无法提交事务；
- 行情采集任务失败；
- 模拟盘账本无法保存；
- 上传资料返回保存失败。

部署维护时应检查：

```bash
df -h /
du -sh /opt/m-quant/outputs
```

### 中风险：SQLite 适合当前单实例部署

量化工程师数据库当前是服务器本地 SQLite，适合当前单实例、低并发工作区。它不是多节点数据库，也不应由多个进程同时直接写入。若未来需要多实例、高并发或更严格的审计，应迁移到 PostgreSQL 等独立数据库。

### 中风险：外部服务不可用不等于本地数据丢失

量化工程师模型调用依赖外部 API。API 超时、额度不足、网络错误或协议不匹配时，模型分析可能失败，但已经保存到 SQLite 的资料和历史记录不应因此消失。排查时应区分：

- 模型请求失败；
- 文件上传失败；
- SQLite 写入失败；
- 服务器磁盘空间不足。

### 低风险：证书和域名依赖外部配置

HTTPS 证书由 Certbot 自动续期，域名解析由 DNS/Cloudflare 管理。域名或证书异常会影响访问，但不会直接删除服务器本地数据。证书续期失败时应优先检查 80/443 端口、DNS 解析和 Certbot 日志。

## 6. 当前备份建议

在正式长期使用前，至少配置以下备份：

1. 每日备份 `data/quant-engineer/`；
2. 每日备份模拟盘账户、订单和账本目录；
3. 定期备份关键行情状态和策略结果；
4. 备份保存到服务器以外的位置；
5. 定期执行一次恢复演练，确认备份确实可读。

备份文件不得提交到公开 GitHub 仓库，也不得把 API Key、服务器密码或 SSH 私钥放入备份说明和示例配置中。

## 7. 运维检查清单

```bash
# 服务状态
systemctl is-active mquant.service nginx.service

# 磁盘空间
df -h /
du -sh /opt/m-quant/outputs

# 量化工程师数据库和资料
ls -lh /opt/m-quant/platform/quant-factor-platform/data/quant-engineer/

# 模拟盘运行数据
find /opt/m-quant/outputs/live-market-data/paper-desk \\
     /opt/m-quant/outputs/live-market-data/paper-replay \\
     -maxdepth 1 -type f -ls 2>/dev/null
```

任何清理、迁移、升级或重装操作，都应先确认备份已完成，再操作数据目录。
