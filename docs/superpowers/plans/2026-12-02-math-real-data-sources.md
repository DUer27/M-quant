# 数学建模真实行情来源 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 让数学建模选择内置真实日线来源、拉取并校验，再用明确绑定的快照计算。

**Architecture:** 独立数学行情任务和不可变快照，不改全局采集控制器。两个Python引擎共用严格快照加载器；Node服务将引用解析为可信输入，UI统一展示取数与计算状态。

**Tech Stack:** 现有Node原生HTTP/ES modules、Python pandas/numpy/requests、原生页面JS/CSS、Node test与unittest。

**Spec:** docs/superpowers/specs/2026-12-02-math-real-data-sources-design.md

## Global Constraints

- 保留两链原股票池、统计/风险/交易参数及他人功能；不恢复已移走的新策略模块。
- 指定来源失败、显式快照无效或覆盖不全时不得自动换源、混源、回退旧缓存或伪造数据。
- Tencent必须确证qfqday；真实amount缺失且成交额因子启用时阻断，不代算或借用。
- 新快照必须记录来源、日期、覆盖、内容hash，且同一快照贯穿模型/μ/组合/归因。
- 上海时区，真实日历，最近完整日依据现有16:30配置；不把运行日期当行情日期。
- 不下单、不修改全局自动更新与股票库、不推送GitHub；独立工作区开发，核验后局部应用到原工作目录。

## Review Focus

- B源新拉取失败时仍存在A源或B源旧ready：不自动使用旧数据计算。
- 同一scope的多页/重复启动、参数修改或切源：任务与快照编号不会串。
- 文件篡改、伪造路径或软链接越界：Node/Python双层拒绝。
- 新股/停牌/字段缺失导致部分覆盖：可见失败而非幸存样本假成功。
- 原UI草稿、历史报告、组合引用：保留并正确标注，不误当新来源结果。

---

### Task 1: 独立真实行情任务与快照服务

**Files:**
- Create: platform/quant-factor-platform/research-market-data.mjs
- Create: tools/research_market_data.py
- Test: platform/quant-factor-platform/tests/research-market-data.test.mjs
- Test: tests/test_research_market_data.py

**Interfaces:**
- Consumes: spec中的scope/source/config与原fetch_source、validate_history、日历工具。
- Produces: createResearchMarketData工厂的handle/status/resolveInput/signature，以及spec固定manifest格式。Python worker接受stdin JSON并输出终态JSON，进度写独立任务文件。

- [x] Write tests proving source isolation, selected provider dispatch, failure/partial coverage no publication, strictTencent qfq/amount, bounded jobs and stale revision rejection.
- [x] Run the new tests and record expected failures before implementation.
- [x] Implement minimal independent service/worker, derive 50/CSI500 sample server-side and preserve old valid snapshots.
- [x] Run focused tests, self-review against spec and report exact test evidence; no commit/push.

### Task 2: Python两链共用严格快照加载

**Files:**
- Create: tools/research_data_snapshot.py
- Modify: tools/factor_activity_engine.py
- Modify: tools/factor_return_mapping.py
- Test: tests/test_research_data_snapshot.py
- Test: tests/test_factor_activity_engine.py
- Test: tools/test_factor_return_mapping.py

**Interfaces:**
- Consumes: marketData完整manifest或snapshot reference，固定目录/字段见spec。
- Produces: load_research_snapshot(project_root,market_data,scope,require_amount=False) -> (frame,calendar,manifest)；FA analyze(project_root,config=None,market_data=None)；RM load_market_data(project_root,config,market_data=None)，fit请求读取marketData。

- [x] Write failing tests using two hand-checked source snapshots with different literal prices; prove both engines consume chosen snapshot rather than legacy cache.
- [x] Add rejection tests for traversal/symlink, hash/source/scope/unit/adjustment mismatch, duplicate stock dates, malformed/missing fields and missing amount when required.
- [x] Implement strict loader and narrow new input branches, preserving all model math and no-field legacy behavior.
- [x] Run new and existing relevant Python suites and report exact evidence; no commit/push.

### Task 3: Node模型服务绑定与应用接线

**Files:**
- Modify: platform/quant-factor-platform/factor-activity-service.mjs
- Modify: platform/quant-factor-platform/return-mapping-service.mjs
- Modify: platform/quant-factor-platform/server.mjs
- Test: platform/quant-factor-platform/tests/factor-activity-service.test.mjs
- Test: tools/test_return_mapping_service.mjs

**Interfaces:**
- Consumes: Task1研究行情对象，Task2引擎marketData输入。
- Produces: /run和/fit可选marketData={snapshotId,source}，报告保存marketData；源签名校验覆盖计算前后与读取/应用。

- [x] Write and run failing tests for explicit source snapshot forwarding, invalid reference no fallback, mid-run tamper and old reports preserved on failure.
- [x] Inject shared researchData into both services; wire authenticated API routes without unrelated source/Paper behavior changes.
- [x] Include the shared Python loader in engine fingerprints and bind μ/组合/归因 to the exact data reference.
- [x] Run both service suites plus platform full Node test suite; record baseline failures separately.

### Task 4: 两页面真实来源操作面板与浏览器验收

**Files:**
- Create: platform/quant-factor-platform/assets/research-market-data.js
- Create: platform/quant-factor-platform/assets/research-market-data.css
- Modify: platform/quant-factor-platform/assets/factor-activity-lab.js
- Modify: platform/quant-factor-platform/assets/return-mapping.js
- Modify: platform/quant-factor-platform/index.html
- Test: platform/quant-factor-platform/tests/research-market-data-ui.test.mjs

**Interfaces:**
- Consumes: GET status、POST refresh和可选marketData run/fit。
- Produces: 紧凑面板（sina/eastmoney/tencent、明确legacy、不可用TDX说明）；主按钮保存参数→拉取→校验→计算，已有快照重算明确显示其日期。

- [x] Write failing controller tests for save-before-refresh, exact job identity, failed new fetch not using old ready, selected source/reference forwarding and busy-state release.
- [x] Implement using existing visual styles, preserving drafts and readable result provenance; no redesign.
- [x] Run focused UI/既有展示测试，浏览器验证切源、真实拉取与两个模型计算/失败流程。
- [x] Independent review full diff, apply verified local changes to original checkout, restart local service and verify current UI.
