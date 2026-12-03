import assert from 'node:assert/strict';
import test from 'node:test';
import { renderActivitySummary } from '../assets/factor-activity-summary.js';

const state = () => ({
  report: { status: 'ok', asOf: '2026-11-30', training: { eligibleFactors: ['volume_stability'], factorTrials: 5 },
    simulation: { status: 'ok', evaluationStart: '2025-03-21', evaluationEnd: '2026-11-30', riskBudget: .1,
      groups: [{ id: 'D', status: 'ok', ledgerComplete: true, requiresReview: true,
        metrics: { totalReturn: -.1063535879, maxDrawdown: .1084645374, initialCapital: 100000, finalNav: 89364.64, valuationComplete: true, riskBudgetBreached: true },
        strategyEvidence: { status: 'paused', paused: true, activeDays: 13, observations: 412, currentExposure: 0, futureSuccessProbability: null,
          historicalSuccess: { activeBlocks: 2, minActiveBlocks: 20, cashOnlyBlocks: 39 } } }] } },
  parameterTrials: { stale: false, report: { protocol: { candidateCount: 9 }, split: { evaluationStart: '2025-03-21', developmentEnd: '2026-07-31' },
    candidates: Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, development: { eligible: false } })), selection: { status: 'no_eligible_candidate' }, applied: false } },
});

test('summary foregrounds the decision and actual D metrics with explicit period labels', () => {
  const html = renderActivitySummary(state());
  for (const text of ['本轮未通过，保留原参数', '-10.64%', '10.85%', '0.85个百分点', '13 / 412', '2 / 20', '0 / 9', '完整回放', '2026-07-31', '开发段', '尚不能可靠估计']) assert.ok(html.includes(text), text);
  assert.match(html, /data-fa-jump="trials"/);
  assert.match(html, /data-fa-jump="report"/);
  assert.doesNotMatch(html, /undefined|NaN/);
});

test('no report, missing D and unverified data never invent zero performance', () => {
  assert.match(renderActivitySummary({}), /等待研究结果/);
  const missing = state(); missing.report.simulation.groups[0].id = 'A';
  assert.match(renderActivitySummary(missing), /D组结果缺失/);
  assert.doesNotMatch(renderActivitySummary(missing), /-10.64%/);
  const invalid = state(); invalid.report.simulation.groups[0].ledgerComplete = false;
  assert.match(renderActivitySummary(invalid), /数据待核验/);
  assert.doesNotMatch(renderActivitySummary(invalid), /-10.64%|10.85%/);
});

test('stale and dirty snapshots override the apparent current verdict', () => {
  const stale = state(); stale.stale = true;
  const old = renderActivitySummary(stale);
  assert.match(old, /报告已过期/); assert.match(old, /旧快照/);
  assert.doesNotMatch(old, /本轮未通过，保留原参数/);
  const dirty = state(); dirty.dirty = true;
  assert.match(renderActivitySummary(dirty), /草稿未保存/);
  assert.match(renderActivitySummary(dirty), /已保存参数/);
  const trialStale = state(); trialStale.parameterTrials.stale = true;
  assert.match(renderActivitySummary(trialStale), /参数试验已过期/);
  assert.doesNotMatch(renderActivitySummary(trialStale), /0 \/ 9/);
});

test('a selected candidate is pending review and real zero returns remain numeric', () => {
  const value = state(), group = value.report.simulation.groups[0];
  group.requiresReview = false; group.metrics.riskBudgetBreached = false; group.metrics.totalReturn = 0; group.metrics.maxDrawdown = .02;
  group.strategyEvidence.status = 'active'; group.strategyEvidence.paused = false;
  value.parameterTrials.report.candidates[0].development.eligible = true;
  value.parameterTrials.report.selection = { status: 'selected', selectedId: '<img src=x>' };
  const html = renderActivitySummary(value);
  assert.match(html, /候选待复核/); assert.match(html, /0.00%/);
  assert.doesNotMatch(html, /策略成功|<img/);
});

test('legacy parameter trial selection cannot determine the verdict of a sourced report', () => {
  const value = state();
  value.report.marketData = { source: 'sina', snapshotId: 'md_sina' };
  value.parameterTrials.report.sourcePath = 'outputs/live-market-data/legacy.csv';
  const html = renderActivitySummary(value);
  assert.match(html, /策略处于风险暂停状态/);
  assert.match(html, /旧缓存参数试验[^<]*历史记录/);
  assert.doesNotMatch(html, /本轮未通过，保留原参数|0 \/ 9/);
  const group = value.report.simulation.groups[0];
  group.requiresReview = false;
  group.strategyEvidence.paused = false;
  group.strategyEvidence.status = 'active';
  group.metrics.riskBudgetBreached = false;
  group.metrics.maxDrawdown = .02;
  value.parameterTrials.report.candidates[0].development.eligible = true;
  value.parameterTrials.report.selection = { status: 'selected' };
  const selected = renderActivitySummary(value);
  assert.match(selected, /研究结果可读，仍需继续验证/);
  assert.doesNotMatch(selected, /候选待复核/);
});
