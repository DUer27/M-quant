# 本机登录自启与一键打开

2026-11-29（北京时间）。本机原先没有安装平台登录自启入口，重启后需要重新启动本地5555端口服务。本次复用已有平台守护完成配置，不修改股票池、采集开关或历史行情。

## 日常使用

- 登录Windows后，任务计划程序自动启动后台守护及平台。
- 双击桌面`M-quant`快捷方式即可打开平台。入口会先启用/确认后台服务，等待健康检查通过后再打开浏览器，避免页面先打开而服务还未就绪。
- 关闭浏览器、Codex或GitHub Desktop不负责停止这个系统任务。关机时本机服务停止，下一次登录再启动。
- 守护对自己启动的进程执行有上限的异常恢复；重复启动保持同一个实例。

## 本机部署

- 仓库：`C:\Users\20298\Documents\GitHub\M-quant`。
- 本机部署配置：`tools/windows/deployment.json`，已忽略，不提交GitHub。
- Node：`C:\Program Files\nodejs\node.exe`。
- Python：`C:\Users\20298\AppData\Local\Programs\Python\Python313\python.exe`，登录任务使用同目录`pythonw.exe`。
- 系统任务：`M-quant Platform Supervisor`，当前用户登录触发、普通权限、`IgnoreNew`、无执行时限，守护异常退出最多重试3次、间隔1分钟。
- 桌面入口：`C:\Users\20298\Desktop\M-quant.lnk`，运行现有`Start-MQuant.ps1 -OpenBrowser`，等待本机服务就绪后打开页面。
- 安装、心跳和事件：`outputs/live-market-data/service/`；服务日志滚动保存。

## 手动控制

在项目目录运行：

```powershell
# 启动并打开平台
.\tools\windows\Start-MQuant.ps1 -DeploymentRoot .\tools\windows -OpenBrowser

# 明确停止后台；停止状态会保留，直到再次使用启动入口
.\tools\windows\Stop-MQuant.ps1 -DeploymentRoot .\tools\windows
```

如果要停用登录触发，可在Windows任务计划程序中禁用`M-quant Platform Supervisor`。平台后台停止与行情自动采集开关是两个不同操作。

## 验证

- 已实际从系统任务启动守护与平台，轻量健康接口返回`ok=true`，守护处于`healthy/owned`。
- 已重复执行启动入口，守护PID和平台PID保持不变。
- 已读回登录触发器、普通权限、忽略重复实例及重试配置，核对桌面快捷方式目标与参数。
- 股票库、日线及盘中采集配置的SHA-256与设置前一致。
- 安装器修正：部署目录与脚本目录相同时跳过Start/Stop脚本自我复制，避免安装在`tools/windows/`中途失败。
- 未重启电脑或注销用户；登录触发器配置与当前启动已验证，真实重启后的启动仍由下一次正常登录检验。
