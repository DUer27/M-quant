import assert from 'node:assert/strict';
import test from 'node:test';
import {
  investorResearchSchema, normalizePlan, planIdea,
} from '../investor-research-plan.mjs';

test('each published example maps to its own fixed rule', () => {
  assert.deepEqual(investorResearchSchema.templates.map(({ id }) => id), [
    'volume_breakout', 'pullback_breakout', 'reversal', 'low_volatility',
  ]);
  for (const { id, example } of investorResearchSchema.templates) {
    const result = planIdea({ idea: example });
    assert.equal(result.status, 'ready', example);
    assert.equal(result.plan.templateId, id);
    assert.equal(result.plan.holdDays, 10);
    assert.equal(result.plan.lookback, 20);
    assert.match(result.plan.rules.map(({ value }) => value).join(' '), /下一市场日开盘/);
    assert.match(result.plan.rules.map(({ value }) => value).join(' '), /双边/);
    assert.match(result.plan.assumptions.join(' '), /代码/);
    assert.deepEqual(normalizePlan(JSON.parse(JSON.stringify(result.plan))), result.plan);
  }
});

test('recognizes bounded phrasing without changing the mathematical rule', () => {
  const breakout = planIdea({ idea: '我想测试一下放量突破前期高点的A股。' });
  assert.equal(breakout.plan.templateId, 'volume_breakout');
  assert.match(breakout.plan.rules.map(({ value }) => value).join(' '), /最高价/);
  const reversal = planIdea({ idea: '我想研究超跌后反弹' });
  assert.equal(reversal.plan.templateId, 'reversal');
  assert.equal(reversal.plan.moveThreshold, 0.08);
  assert.match(reversal.plan.rules.map(({ value }) => value).join(' '), /8%/);
});

test('drafts a rule from a stated pullback hypothesis without swallowing an additional condition', () => {
  const hypothesis = '我觉得缩量回踩后，再放量上涨的股票更容易继续涨。';
  assert.equal(planIdea({ idea: hypothesis }).plan.templateId, 'pullback_breakout');
  for (const idea of [
    '我觉得缩量回踩后，再放量上涨的股票更容易继续涨，盈利3%时卖出。',
    '我觉得缩量回踩后，再放量上涨的股票更容易继续涨，等财报发布后再考虑。',
    '我觉得缩量回踩后，只要换手率大于3%再放量上涨的股票更容易继续涨。',
  ]) {
    assert.equal(planIdea({ idea }).status, 'needs_clarification', idea);
  }
});

test('options change the exact rule shown to the investor', () => {
  const { plan } = planIdea({
    idea: '', templateId: 'pullback_breakout',
    options: { holdDays: 8, lookback: 32, moveThreshold: 0.05, volumeRatio: 1.25, feeRate: 0, slippage: 0 },
  });
  assert.equal(plan.holdDays, 8);
  const rules = plan.rules.map(({ value }) => value).join(' ');
  assert.match(rules, /32/);
  assert.match(rules, /1\.25/);
  assert.match(rules, /5%/);
  assert.match(rules, /0\.8/);
  assert.match(rules, /第8个市场日/);
});

test('unsupported financial, news, execution, exit, and extra rules require clarification', () => {
  const ideas = [
    '放量突破，再加入财报利润同比上升',
    '放量突破，利好公告发布后才买',
    '放量突破，参考内幕交易',
    '放量突破就帮我实盘下单',
    '放量突破，亏三点就退出',
    '放量突破的时候也等布林带开口',
    '如果放量突破但北向资金净流入才买',
    '放量突破、低波动顺势都要',
    '放量突破后第二个星期的周三卖出',
    '不做放量突破',
    '根据我的想象来判断',
  ];
  for (const idea of ideas) {
    for (const templateId of [undefined, 'volume_breakout']) {
      const result = planIdea({ idea, templateId });
      assert.equal(result.status, 'needs_clarification', idea);
      assert.equal(result.plan, null);
      assert.ok(result.questions.length, idea);
      assert.ok(result.unsupported.length, idea);
    }
  }
});

test('consecutive declines or advances are separate unimplemented signal conditions', () => {
  for (const idea of ['连续大跌后反转', '连续上涨后放量突破']) {
    for (const templateId of [undefined, idea.includes('反转') ? 'reversal' : 'volume_breakout']) {
      const result = planIdea({ idea, templateId });
      assert.equal(result.status, 'needs_clarification', idea);
      assert.equal(result.plan, null);
    }
  }
});

test('requires a single consistent template instead of overriding the idea', () => {
  const result = planIdea({ idea: '超跌回升', templateId: 'low_volatility' });
  assert.equal(result.status, 'needs_clarification');
  assert.equal(result.plan, null);
  assert.equal(planIdea({ idea: '' }).status, 'needs_clarification');
});

test('validates the schema and canonical rule text before used to run', () => {
  const { plan } = planIdea({ idea: '放量突破' });
  assert.throws(() => normalizePlan({ ...plan, filePath: '/tmp/data.csv' }));
  assert.throws(() => normalizePlan({ ...plan, holdDays: undefined }));
  assert.throws(() => normalizePlan({ ...plan, rules: [{ label: '信号', value: '任意表达式' }] }));
  assert.throws(() => normalizePlan({ ...plan, idea: '财报发布后放量突破' }));
});

test('rejects coercion, out of bounds values, and inert option overrides', () => {
  for (const options of [
    null, [], { foo: 1 }, { holdDays: 3.5 }, { holdDays: '3' }, { holdDays: 21 },
    { lookback: 4 }, { volumeRatio: 0.99 }, { feeRate: -0.001 }, { slippage: 0.021 },
    { maxPositions: 1 }, { moveThreshold: 0.31 }, { volumeRatio: Infinity },
    { volumeRatio: NaN }, { moveThreshold: 0.01 },
  ]) {
    assert.throws(() => planIdea({ idea: '放量突破', options }), { status: 400 });
  }
  assert.throws(() => planIdea({ idea: '放量突破', templateId: 'custom' }), { status: 400 });
  assert.throws(() => planIdea({ idea: '量'.repeat(1001) }), { status: 400 });
});
