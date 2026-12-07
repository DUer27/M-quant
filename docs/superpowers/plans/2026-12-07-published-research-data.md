# 已发布日线接通 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** 用已核验的本机发布日线刷新数学研究，保留数据与结果追溯。
**Architecture:** 本地发布导入→既有不可变研究快照→既有两套Python数学引擎。
**Tech Stack:** 既有Node/Python/原生UI，无新依赖。
**Spec:** docs/superpowers/specs/2026-12-07-published-research-data-design.md

## 约束与复核重点
- 精确股票池与来源、复权、单位、发布日期/输入指纹，不缩池、不联网、不修改旧报告。
- 非复权5582股不伪装qfq，缺SQLite的年度清单不算可运行。
- 显式坏输入阻塞；源变更与scope/revision错配阻塞；旧来源和不可变下载无回归。

## Task1 Python导入和读取合同
Files: tools/research_market_data.py、research_data_snapshot.py、相关Python测试。
- [x] 对published导入/真实来源保留、清单/单位/池/日历/篡改/成交额需求先写失败测试。
- [x] 实现本地导入、origin证据与读取校验；跑现有与新增测试。

## Task2 Node数据服务
Files: research-market-data.mjs及其tests。
- [x] 对published状态/不可用原因、精确池、源变更、无网络和发布流程先写失败测试。
- [x] 实现模块相对worker、发布源状态及Node校验，保持旧snapshot兼容；跑相关服务测试。

## Task3 UI与交付
Files: assets/research-market-data.js、相关UItests、docs。
- [x] published选项、本地计算文案、历史实际来源和不可用原因测试后实现。
- [x] 独立复核两实现，隔离真实导入和活性重算；相关套件与必要全量检查。
- [x] 保持本机配置，合入本地仓库，安全载入并验证新报告，记录完整数据接通/未接通清单。
