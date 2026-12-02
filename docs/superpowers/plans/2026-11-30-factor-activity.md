# 因子活性与模拟验证 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 将已讨论的因子选择、近期活性、渐进调权和模拟对照接入现有因子活性页面。
**Architecture:** 独立 Python 数学与研究模拟引擎，Node 本地服务负责配置、快照及并发控制；前端沿用现有布局。现有采集、持仓和历史评分保持独立。
**Tech Stack:** 现有 Node ESM、原生浏览器模块、Python 3.11+、numpy/pandas；不新增安装依赖。
**Spec:** `docs/factor-activity-simulation-design-2026-11-30.md`

## Global Constraints

- 10 日主预测期，5/20 日辅助；每周调权、可续持、周中风险只减仓、恢复按周。
- 10% 最大回撤为设计预算，不是保证；具体策略参数标为待验证候选。
- 只使用当时可见的已成熟标签；训练与留出隔离，方向冻结，不自动反向。
- 资金为空时净收益/资金模拟待配置；数据缺失不得补零；非历史时点股票池必须披露。
- 当前主要行情是复权价格：研究模拟使用复权单位和显式费用假设，不能冒充真实股数、整手、涨跌停或实盘可成交验证。资金与持仓、费用账本须一致，严格执行能力单独报告。
- 不改动现有未提交的用户数据与配置，不推送、不安装交易连接，不提交凭据。
- 用户已批准设计并要求加入本地项目；直接连续完成实现与验证，不再要求业务批准。

## Review Focus

- 尚未成熟/未来行被加入历史活性或影响留出之前的选择。
- 缺失、停牌、空因子及常数截面被写成有效、零成本或零风险。
- 改配置/换行情后旧快照仍被描述为当前结果。
- 并发计算、过期编辑、子进程失败导致配置或结果互相覆盖。
- 模拟总账、续持、风险减仓及周度恢复不一致；研究模拟冒充严格执行。

## Shared Interface

### Config

`schemaVersion:'factor-activity.v1', asOf:null, windows:[60,120,252], minCrossSection:15, minPeriods:40, trainPeriods:252, holdoutPeriods:60, maxCorrelation:0.9, factors:[{id,lookback,direction,enabled}], policy:{stepDown:0.2,stepUp:0.1,weakConfirmations:2,recoveryConfirmations:3}, simulation:{initialCapital:null,topN:10,commissionRate:0.00025,minCommission:5,sellTaxRate:0.0005,slippageRate:0.0005,riskBudget:0.1,riskReduceAt:0.06,riskExitAt:0.09,recoveryStep:0.1}`.

Engine and service merge defaults; strict finite/type/range validation. Horizon and weekly cadence fixed. All tuning defaults are candidate assumptions, not calibrated findings. Default factors: momentum(20,+1), reversal(5,-1), volatility(20,-1), volume_stability(20,-1), liquidity(20,+1, disabled). Exact object exports and report names below must match.

### Python engine `tools/factor_activity_engine.py`

CLI JSON stdin `{projectRoot,config,action:'analyze'}` → JSON report stdout. Export `analyze(project_root, config)` and `validated_config(input)` for tests. Source is `outputs/live-market-data/status.json` last_success.snapshot; enforce containment beneath project outputs, use actual calendar `outputs/live-market-data/calendar.json`. No web calls.

Report: `{status,asOf,config,data:{source,path,firstDate,lastDate,assets,rows,limitations},training:{end,labelEnd,holdoutStart,eligibleFactors},factors:[{id,name,state,stateLabel,baseWeight,multiplier,effectiveWeight,lastMaturedDate,windows:[{window,count,mean,standardError,ciLow,ciHigh,positiveRatio}],eligibility:{status,reason},evidence:[str]}],decisions:[{date,factorId,state,beforeMultiplier,afterMultiplier,reason,labelEndDate}],simulation,warnings:[str]}`. No NaN/Infinity; unavailable values null.

Engine computes factors with calendar-aligned open/close and matured 5/10/20 labels, training-only redundancy/qualification, weekly replay. Directions fixed. Windows use HAC with actual dated gaps. Forecast evidence is distinguished from realized portfolio outcomes. Immutable report only on successful run; engine never writes source state.

### Python research simulation `tools/factor_activity_simulation.py`

Export `run_comparisons(frame, exposures, weights_by_date, base_weights, config, calendar, evaluation_start)`.
`frame`: long pandas DataFrame date/code/open/close/high/low/volume/amount; `exposures`: dict factorId → date-index/stock-column pandas DataFrame (directed rank/standardized scores); `weights_by_date`: dict ISO date → dict factorId → effective weight (frozen until next entry); `base_weights`: dict; config is whole config. `calendar`: ascending dates; `evaluation_start`: ISO date. Returns `{status,mode,limitations,groups:[{id,name,metrics,curve,ledger}],...}`. Missing capital returns needs_capital, no zero net returns. Open trades use previous close's signal and no future exposure. Research units explicitly disclosed for adjusted-price data; preserve cash+holdings=nav and fees, block nonexistent prices/zero-volume/locked bars, flag incomplete valuations rather than inventing returns. All groups independent. Daily drawdown reduction with weekly recovery; weekly selection and incumbent continuation. Return plain JSON-safe values. This module does not run network or write anything.

### Node service `platform/quant-factor-platform/factor-activity-service.mjs`

Export `DEFAULT_CONFIG`, `validateConfig`, `createFactorActivityService({projectRoot,pythonExecutable,sendJson})`. Routes `/factor-activity-api/schema`, `/config` GET/PUT (revision), `/run` POST, `/result` GET (`report:null` initially), `/download` GET. Config and reports under git-ignored `outputs/live-market-data/factor-activity/`. Snapshots contain runId, createdAt, configHash, sourceSignature, engineHash; result wrapper `{report,stale,staleReasons}`. Reject overlapping writes/runs, stale revision, bad input, changed source during compute. No arbitrary executable/path options.

### Browser `assets/factor-activity-lab.js` + `.css`

Mount in `<div id="factor-activity-lab"></div>` inside existing activity view. Fetch schema/config/result; show current source scope and time, data gates, parameter draft with blank capital, save/run/download controls; evidence table, weekly state changes, four-group research comparison and ledger detail. Dirty editor cannot run until saved; errors retain draft; refresh doesn't drop it. Wording in Chinese and consistent with existing UI. Existing historical table clearly labeled 历史研究评分; no live orders.

## Task 1: Engine and factor evidence

**Files:** new engine + `tests/test_factor_activity_engine.py`.
- [x] Write tests for maturation, calendar holes, constant factors, training freeze, direction, bounded weekly changes; watch them fail.
- [x] Implement engine; invoke simulation module with the shared interface when available.
- [x] Run focused numerical tests. Save concise report under `outputs/live-market-data/factor-activity-work/engine-report.md`.

## Task 2: Research simulation

**Files:** new simulation + `tests/test_factor_activity_simulation.py`.
- [x] Test next-open timing, cash ledger, fee subtraction, weekly continuation, zero-volume constraints, daily risk and weekly recovery, missing capital and valuations.
- [x] Implement independent four-group replay; label basis limitations.
- [x] Run focused tests, report in the work folder.

## Task 3: Browser interface

**Files:** new UI module/css + `platform/quant-factor-platform/tests/factor-activity-ui.test.mjs`.
- [x] Test draft/revision flow, missing values, error handling and safe report rendering with real module behavior.
- [x] Build accessible existing-theme UI; no changes to index/app owned by integration task.
- [x] Run focused tests, report in the work folder.

## Task 4: Service and integration

**Files:** new service/tests; minimal server/index/app additions; usage documentation.
- [x] Test config validation, bounded input, optimistic saves, mutual exclusion, snapshots, invalid child result and stale signatures.
- [x] Implement service, integrate mount/import/route and label history accurately.
- [x] Run baseline suites and new modules, compute on actual core50 snapshot, inspect browser, restart existing supervisor.
- [x] Independent review of evidence timing, simulation accounting and service/UI states; fix and verify findings.

## Execution rulings

- Work in the existing non-main local checkout to make the requested running project concrete; preserve all pre-existing diffs and use separate new modules. No unrelated staging/commits.
- Workers operate in disjoint files with the interfaces above; parent owns existing-file integration. Review packages use working-tree diffs including new files because the work is not committed.
- Numeric configuration and missing-capital state remain visible in the product. An exploratory report is not an automatic paper-order authorization.
