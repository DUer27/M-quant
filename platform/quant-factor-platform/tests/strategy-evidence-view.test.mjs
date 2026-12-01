import assert from 'node:assert/strict';
import test from 'node:test';
import { renderStrategyEvidence, renderParameterTrials } from '../assets/strategy-evidence-view.js';

test('strategy view distinguishes an inactive cash history from a future success probability', () => {
  const html = renderStrategyEvidence([{ id: 'D', name: '动态方案', strategyEvidence: {
    status: 'paused', evidenceState: 'insufficient', activeDays: 12, observations: 412,
    currentExposure: 0, futureSuccessProbability: null,
    historicalSuccess: { activeBlocks: 2, cashOnlyBlocks: 39, successes: 0, frequency: null, observedFrequency: 0, minActiveBlocks: 20 },
    recentReturnEvidence: { ciLow: null, ciHigh: null }, reasons: ['风险预算已穿透'],
  } }]);
  assert.match(html, /风险暂停/);
  assert.match(html, /0 \/ 2/);
  assert.match(html, /39/);
  assert.match(html, /未来成功概率/);
  assert.match(html, /尚不能可靠估计/);
  assert.doesNotMatch(html, /undefined|NaN|成功概率[^<]*0\.00%/);
  assert.match(html, /10日/);
});

test('historical frequency is labelled conditional and a stale report is never a recommendation', () => {
  const html = renderParameterTrials({ stale: true, staleReasons: ['行情已变化<img src=x>'], report: {
    protocol: { candidateCount: 9, comparisonGroup: 'D' },
    split: { developmentEnd: '2026-08-01', tailStart: '2026-08-04', tailEnd: '2026-11-30' },
    selection: { status: 'no_eligible_candidate', selectedId: null, reason: '全部未过门槛<script>x</script>' },
    candidates: [{ id: 'trial-1', parameters: { topN: 10, riskReduceAt: .03, riskExitAt: .06 }, development: { eligible: false, totalReturn: -.02, maxDrawdown: .09, averageExposure: .05, activeDays: 12, rejectionReasons: ['有效交易日不足'] } }],
  } });
  assert.match(html, /9/);
  assert.match(html, /已过期/);
  assert.match(html, /没有合格候选/);
  assert.match(html, /有效交易日不足/);
  assert.doesNotMatch(html, /<script>|<img/);
});

test('missing or partial evidence stays unavailable and does not borrow a group result', () => {
  assert.match(renderStrategyEvidence([{ id: 'A' }]), /重新运行/);
  assert.match(renderParameterTrials({ report: null }), /尚无参数试验/);
});

test('an unverified ledger cannot display numerical return inference from stale evidence', () => {
  const html = renderStrategyEvidence([{ id: 'D', strategyEvidence: {
    status: 'insufficient_data', evidenceState: 'positive',
    historicalSuccess: { activeBlocks: 30, successes: 25, frequency: .833, interval: { low: .7, high: .9 } },
    recentReturnEvidence: { count: 120, mean: .01987, ciLow: .01876, ciHigh: .02098 },
  } }]);
  assert.doesNotMatch(html, /1\.987|1\.99%|1\.88%|2\.10%|83\.30%|70\.00%|90\.00%|正向证据（近似）/);
  assert.match(html, /未经核验/);
});
