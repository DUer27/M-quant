# 普通投资者策略研究 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有M-quant本地服务中交付真实可运行、规则可核对、证据可追溯的普通投资者研究流程。

**Architecture:** 独立Python固定规则研究引擎，Node规划/预检/任务/历史API，原生ES module工作台。复用现有真实日线发布快照与登录保护，保留默认折叠的专业研究工具；不改动原模型算法。

**Tech Stack:** 既有Node ES modules、Python/pandas/numpy、原生HTML/CSS/SVG，无新增运行依赖。

**Spec:** docs/superpowers/specs/2026-12-07-investor-research-design.md

## Global Constraints

- 仅A股日线，用户不需要代码/统计知识；参考Spec的JSON合同和四类明确规则。
- 自然语言不支持的内容明确阻塞；不冒充通用大模型策略编译。
- 不更改自动采集开关、旧账户、旧数据和原数学模型；仅新任务写outputs/investor-research。
- 关键数据日期、成本、范围、风险与证据不足保持可见；专业细节按需展开。
- Python解释器用原项目 /Users/chensong/Documents/GitHub/M-quant/.venv-market-data/bin/python。

## Review Focus

- 文字只部分可解析时不能忽略剩余财务/新闻或退出条件；规划测试覆盖。
- 下一开盘和未来批次价格不能参与信号；引擎用未来数据扰动回归测试。
- 样本排除、过旧与缺日必须显式告知；预检和运行指纹绑定测试。
- 重复点击/页面重新进入不能发起重复任务或覆盖历史；服务及控制器测试。
- 无信号、零方差、样本不足或来源变化不得展示通过；引擎/结果展示测试。

## Task 1 — 真实数据与固定规则引擎

Files: tools/investor_research.py；tests/test_investor_research.py。
Interface: preflight(project_root,plan)、run_research(project_root,plan,expected_hash=None)及stdin协议，严格遵守Spec对象结构。
- [ ] 写失败测试：四规则、下一日开盘、分割隔离、双边费用、缺日/坏值、旧数据、指纹变化、无信号和证据门槛。
- [ ] 实现预检与研究引擎，使上述测试通过。
- [ ] 使用真实发布日线预检及运行一个例子，输出摘要；不改生产缓存。

## Task 2 — 规则规划与任务服务

Files: platform/quant-factor-platform/investor-research-plan.mjs、investor-research-service.mjs及tests/investor-research-plan.test.mjs、investor-research-service.test.mjs。
Interface: export createInvestorResearchService({projectRoot,pythonExecutable,sendJson,runWorker?}) → async handler(req,res,pathname)；完整API和plan字段见Spec。
- [ ] 写失败测试：有限自然语言、默认规则清楚、复杂未知意图不误识别、请求校验与数据指纹、并发、任务失败、历史/导出。
- [ ] 实现规划器与有界Pythonworker调用，固定本地文件路径和JSON输出大小；历史不可变。
- [ ] Node服务/规划测试通过，交付Task3可用的API。

## Task 3 — 投资者交互工作台

Files: platform/quant-factor-platform/assets/investor-research.js、investor-research.css，tests/investor-research-ui.test.mjs。
Interface: export mountInvestorResearch(root,{fetchImpl?,storage?,delay?}={})；只消费Spec API。控制器也应导出可测。
- [ ] 写失败测试：从想法到计划/预检/运行、明确同意排除、错误与重试、历史恢复、并发按钮锁定、草稿保留和结果显示。
- [ ] 实现高质感的四步流程、规则卡/可修改设置、真实日期证据、分段净值曲线、明确结论/下一步和JSON导出。
- [ ] 收起复杂参数、完整规则/交易证据；桌面与移动端布局/键盘/reduced-motion检查。

## Task 4 — 平台集成、核验与本地展示

Files: server.mjs、index.html（复测中心数学建模工作台、仅数学工具details）、docs/investor-research-guide.md，必要的导航测试。
- [ ] 接入服务并保留原登录保护，新API加入API路由白名单；引擎代码路径与数据根分开。
- [ ] 添加工作台模块与样式；保留旧页面所有ID、方法、数据与入口，仅数学建模专业工具默认折叠，全局导航与其他板块保持原样。
- [ ] 三任务独立复核并修复实质问题，执行相关Python/Node及完整Node套件，记录旧基线失败。
- [ ] 隔离端口真实预检/运行/历史导出，检查桌面移动页面；应用原仓库、重启既有本地守护、展示可用页面。

## 过程决定

用户已明确要求不再澄清、直接实现；设计文档作为可追溯的实施选择保存，不再次索要批准。并行任务只修改各自文件，根线程负责集成。开发在独立worktree完成，最终有选择地应用原GitHub Desktop仓库，不推送共享远端。
