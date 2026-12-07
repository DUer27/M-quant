import assert from 'node:assert/strict';
import test from 'node:test';
import { createInvestorResearchController, renderInvestorResearch } from '../assets/investor-research.js';

const api = '/investor-research-api';
const idea = '放量突破过去20日最高价，持有10天';
const volume = { id: 'volume_breakout', title: '放量突破', description: '放量创新高', example: idea };
const defaults = {
  holdDays: 10, lookback: 20, volumeRatio: 1.5, moveThreshold: 0.03,
  feeRate: 0.0003, slippage: 0.0002, maxPositions: 10,
};
const plan = {
  schema: 'investor-plan.v1', templateId: volume.id, title: volume.title, idea,
  ...defaults, rules: [{ label: '信号', value: '收盘高于历史高点' }],
  assumptions: ['使用前复权日线'],
};
const data = {
  sourceLabel: '发布快照', adjustment: '前复权', poolName: '静态样本', dataHash: 'sample',
  startDate: '2025-01-02', endDate: '2026-12-04', expectedDate: '2026-12-04', ageTradingDays: 0,
  requestedAssets: 7, eligibleAssets: 6,
  excluded: [{ code: '600000', name: '浦发银行', reason: '历史记录不足' }],
};
const preflight = {
  status: 'ready', data, checks: [{ id: 'coverage', label: '数据覆盖', state: 'pass', detail: '样本充足' }],
  limitations: ['静态股票池'], repairActions: [],
};
const report = {
  schema: 'investor-report.v1', status: 'completed', plan, data,
  verdict: {
    code: 'more_evidence', title: '补证据', summary: '独立验证批次不足',
    reasons: ['没有稳健的差额'], nextSteps: ['补充其他日期'],
  },
  metrics: {
    totalReturn: null, benchmarkReturn: 0.036, excessReturn: null, maxDrawdown: -0.01,
    winRate: null, independentPeriods: 7, signalTrades: 0, fees: 0, excessMean: null, excessCI: [null, null],
  },
  validation: {
    trainStart: '2025-01-02', trainEnd: '2026-06-24', testStart: '2026-07-10', testEnd: '2026-12-04',
    holdDays: 10, embargoDays: 10, independentPeriods: 7, baseline: '同池等权', method: '按时间验证',
  },
  series: [
    { date: '2026-07-10', strategy: 1, benchmark: 1, drawdown: 0 },
    { date: '2026-12-04', strategy: 1, benchmark: 1.036, drawdown: 0 },
  ],
  trades: [], periods: [], qualityChecks: [], limitations: ['静态股票池'],
};
const running = { jobId: 'run-a', state: 'running', stage: 'running', createdAt: '2026-12-07T16:00:00Z' };
const complete = { ...running, state: 'completed', stage: 'completed', report };
const history = {
  runs: [{
    jobId: 'run-a', title: plan.title, createdAt: running.createdAt,
    state: 'completed', verdict: 'more_evidence', dataEnd: '2026-12-04',
  }],
};

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

function harness({ storage = memoryStorage(), ...overrides } = {}) {
  const calls = [];
  const routes = {
    'GET /schema': () => ({ templates: [volume], defaults, capabilities: {} }),
    'GET /history': () => history,
    'POST /plan': ({ options } = {}) => ({
      status: 'ready', plan: { ...plan, ...options }, questions: [], unsupported: [], message: '',
    }),
    'POST /preflight': () => preflight,
    'POST /runs': () => running,
    'GET /runs/run-a': () => complete,
    ...overrides,
  };
  const fetchImpl = async (url, { method = 'GET', body } = {}) => {
    assert.ok(url.startsWith(api));
    const route = method + ' ' + url.slice(api.length);
    const payload = body ? JSON.parse(body) : undefined;
    calls.push({ route, payload });
    assert.ok(routes[route], route);
    const result = await routes[route](payload);
    return result instanceof Response ? result : Response.json(result);
  };
  const controller = createInvestorResearchController({ fetchImpl, storage, delay: async () => {} });
  return { controller, calls };
}

async function prepare(controller) {
  await controller.initialize();
  controller.selectTemplate('volume_breakout');
  await controller.makePlan();
  await controller.checkData();
}

test('the workbench is headed 数学建模 while retaining its accessible heading binding', async () => {
  const { controller } = harness();
  await controller.initialize();
  const html = renderInvestorResearch(controller.getState());
  assert.match(html, /<section class="irl-lab" aria-labelledby="irl-title">/);
  assert.match(html, /<h2 id="irl-title">数学建模<\/h2>/);
});

test('runs the confirmed canonical plan and requires separate consent for excluded stocks', async () => {
  const { controller, calls } = harness();
  await controller.initialize();
  controller.selectTemplate('volume_breakout');
  assert.equal(controller.getState().idea, idea);
  await controller.makePlan();
  assert.equal(controller.getState().phase, 'plan');
  controller.setOption('holdDays', '7');
  await controller.checkData();
  assert.equal(controller.getState().phase, 'preflight');
  assert.deepEqual(calls.findLast(({ route }) => route === 'POST /plan').payload, {
    idea, templateId: 'volume_breakout', options: { ...defaults, holdDays: 7 },
  });
  assert.equal(calls.find(({ route }) => route === 'POST /preflight').payload.plan.holdDays, 7);
  assert.match(renderInvestorResearch(controller.getState()), /收盘高于历史高点/);
  assert.match(renderInvestorResearch(controller.getState()), /持有 7 个交易日/);
  await controller.run();
  assert.equal(calls.some(({ route }) => route === 'POST /runs'), false);
  assert.match(renderInvestorResearch(controller.getState()), /浦发银行/);
  controller.setAcceptExclusions(true);
  await controller.run();
  assert.deepEqual(calls.find(({ route }) => route === 'POST /runs').payload, {
    plan: { ...plan, holdDays: 7 }, dataHash: 'sample', confirmed: true, acceptExclusions: true,
  });
  assert.equal(controller.getState().phase, 'result');
  assert.equal(controller.getState().job.report.verdict.code, 'more_evidence');
});

test('a second parameter edit preserves the first edit in the next canonical plan', async () => {
  const { controller, calls } = harness();
  await prepare(controller);
  controller.backToRules();
  controller.setOption('holdDays', '7');
  await controller.checkData();
  controller.backToRules();
  controller.setOption('volumeRatio', '1.9');
  await controller.checkData();
  const { plan: sentPlan } = calls.findLast(({ route }) => route === 'POST /preflight').payload;
  assert.equal(sentPlan.holdDays, 7);
  assert.equal(sentPlan.volumeRatio, 1.9);
});

test('keeps an unrecognized idea editable and displays the supported rule questions', async () => {
  const { controller } = harness({
    'POST /plan': () => ({
      status: 'needs_clarification', plan: null, questions: ['请选一个量价条件'],
      unsupported: ['财报'], message: '这条想法需要其他数据',
    }),
  });
  await controller.initialize();
  controller.selectTemplate(volume.id);
  controller.setIdea('放量突破且财报达标');
  await controller.makePlan();
  assert.equal(controller.getState().templateId, '');
  assert.equal(controller.getState().phase, 'idea');
  assert.match(renderInvestorResearch(controller.getState()), /财报/);
  assert.match(renderInvestorResearch(controller.getState()), /请选一个量价条件/);
});

test('an expired fingerprint requires a new preflight and new consent', async () => {
  let runs = 0;
  const { controller, calls } = harness({
    'POST /runs': () => {
      runs += 1;
      if (runs === 1) return Response.json({ code: 'DATA_CHANGED', error: '日线数据已有更新' }, { status: 409 });
      return running;
    },
  });
  await prepare(controller);
  controller.setAcceptExclusions(true);
  await controller.run();
  assert.equal(controller.getState().phase, 'plan');
  assert.equal(controller.getState().preflight, null);
  assert.equal(controller.getState().acceptExclusions, false);
  assert.match(renderInvestorResearch(controller.getState()), /日线数据已有更新/);
  await controller.checkData();
  await controller.run();
  assert.equal(calls.filter(({ route }) => route === 'POST /runs').length, 1);
  controller.setAcceptExclusions(true);
  await controller.run();
  assert.equal(controller.getState().phase, 'result');
});

test('a blocked preflight shows the repair action and cannot launch a run', async () => {
  const { controller, calls } = harness({
    'POST /preflight': () => ({
      status: 'blocked', data: null,
      checks: [{ id: 'source', label: '日线快照', state: 'fail', detail: '快照找不到' }],
      limitations: [], repairActions: ['重新发布日线快照'],
    }),
  });
  await prepare(controller);
  await controller.run();
  assert.ok(calls.every(({ route }) => route !== 'POST /runs'));
  assert.match(renderInvestorResearch(controller.getState()), /重新发布日线快照/);
});

test('double submission issues one request and a refreshed page resumes an existing job by GET', async () => {
  const storage = memoryStorage();
  let release;
  let startPolling;
  const polling = new Promise((resolve) => { startPolling = resolve; });
  const first = harness({
    storage,
    'POST /runs': () => new Promise((resolve) => { release = resolve; }),
    'GET /runs/run-a': () => {
      startPolling();
      throw new Error('connection interrupted');
    },
  });
  await prepare(first.controller);
  first.controller.setAcceptExclusions(true);
  const pending = first.controller.run();
  await first.controller.run();
  assert.equal(first.calls.filter(({ route }) => route === 'POST /runs').length, 1);
  release(running);
  await polling;
  await pending;
  assert.equal(first.controller.getState().phase, 'run');
  assert.match(renderInvestorResearch(first.controller.getState()), /继续查看进度/);
  const second = harness({ storage });
  await second.controller.initialize();
  assert.equal(second.controller.getState().phase, 'result');
  assert.ok(second.calls.some(({ route }) => route === 'GET /runs/run-a'));
  assert.ok(second.calls.every(({ route }) => route !== 'POST /runs'));
});

test('draft rules and edited parameters survive refresh while the sample must be checked again', async () => {
  const storage = memoryStorage();
  const first = harness({ storage });
  await prepare(first.controller);
  first.controller.backToRules();
  first.controller.setOption('holdDays', '8');
  const second = harness({ storage });
  await second.controller.initialize();
  assert.equal(second.controller.getState().idea, idea);
  assert.equal(second.controller.getState().phase, 'plan');
  assert.equal(second.controller.getState().options.holdDays, '8');
  assert.equal(second.controller.getState().preflight, null);
  await second.controller.checkData();
  assert.equal(second.calls.find(({ route }) => route === 'POST /preflight').payload.plan.holdDays, 8);
});

test('restoring a saved report shows dated evidence, costs, chart and export without filling absent returns', async () => {
  const { controller, calls } = harness();
  await controller.initialize();
  await controller.restore('run-a');
  assert.deepEqual(calls.map(({ route }) => route), ['GET /schema', 'GET /history', 'GET /runs/run-a']);
  const html = renderInvestorResearch(controller.getState());
  assert.match(html, /补证据/);
  assert.match(html, /未计算/);
  assert.match(html, /2026-07-10/);
  assert.match(html, /2026-12-04/);
  assert.match(html, /0\.03%/);
  assert.match(html, /<svg/);
  assert.match(html, /分段研究组合/);
  assert.match(html, /\/investor-research-api\/runs\/run-a\/download/);
});

test('a worker failure is visible and its draft can be checked again', async () => {
  const { controller } = harness({
    'GET /runs/run-a': () => ({ ...running, state: 'failed', stage: 'failed', error: '日线文件已变动' }),
  });
  await prepare(controller);
  controller.setAcceptExclusions(true);
  await controller.run();
  assert.match(renderInvestorResearch(controller.getState()), /日线文件已变动/);
  controller.backToRules();
  assert.equal(controller.getState().phase, 'plan');
  assert.equal(controller.getState().acceptExclusions, false);
  assert.equal(controller.getState().preflight, null);
});

test('a failed historical job never shows the dates and source of a different draft', async () => {
  const { controller } = harness({
    'GET /runs/run-a': () => ({ ...running, state: 'failed', stage: 'failed', error: '历史任务失败' }),
  });
  await prepare(controller);
  await controller.restore('run-a');
  const visible = renderInvestorResearch(controller.getState()).split('<details class="irl-history"')[0];
  assert.match(visible, /历史任务失败/);
  assert.doesNotMatch(visible, /发布快照|2026-12-04/);
});

test('preflight discloses the applied cap before launch and keeps source identifiers in details', async () => {
  const mixedSource = 'eastmoney.daily.qfq、sina.daily.qfq、tencent.daily.qfq';
  const { controller } = harness({
    'POST /preflight': () => ({
      ...preflight,
      data: { ...data, sourceLabel: mixedSource },
      checks: [{ id: 'source', label: '发布快照', state: 'pass', detail: `${mixedSource}，250 条日线。` }],
    }),
  });
  await prepare(controller);
  controller.backToRules();
  controller.setOption('maxPositions', '13');
  await controller.checkData();
  const html = renderInvestorResearch(controller.getState());
  assert.match(html, /每批最多持有 13 只/);
  const visible = html.replace(/<details[^>]*>[\s\S]*?<\/details>/g, '');
  assert.match(visible, /东方财富日线、新浪日线、腾讯日线/);
  assert.ok(html.includes(`<p>${mixedSource}</p></details>`));
  assert.doesNotMatch(visible, /(?:eastmoney|sina|tencent)\.daily\.qfq/);
});

test('reports return differences in percentage points and qualifies drawdown as batch-end only', async () => {
  const { controller } = harness({
    'GET /runs/run-a': () => ({
      ...complete,
      report: { ...report, metrics: { ...report.metrics, excessReturn: 0.1853, excessCI: [-0.16, -0.06] } },
    }),
  });
  await controller.initialize();
  await controller.restore('run-a');
  const visible = renderInvestorResearch(controller.getState()).split('<details class="irl-details"')[0];
  assert.match(visible, /18\.53 个百分点/);
  assert.match(visible, /-16\.00 至 -6\.00 个百分点/);
  assert.match(visible, /批次期末最大回撤/);
  assert.match(visible, /持有期内的回撤未计入/);
});

test('marks skipped batches with a shaded gap and builds separate segments on either side', async () => {
  const { controller } = harness({
    'GET /runs/run-a': () => ({
      ...complete,
      report: {
        ...report,
        series: [
          { date: '2026-07-10', strategy: 1, benchmark: 1 },
          { date: '2026-07-24', strategy: 1.02, benchmark: 1.01 },
          { date: '2026-08-21', strategy: 0.99, benchmark: 1.02 },
          { date: '2026-09-04', strategy: 1.03, benchmark: 1.01 },
        ],
        periods: [{ signalDate: '2026-07-24', entryDate: '2026-07-27', exitDate: '2026-08-07', state: 'skipped' }],
      },
    }),
  });
  await controller.initialize();
  await controller.restore('run-a');
  const html = renderInvestorResearch(controller.getState());
  assert.equal([...html.matchAll(/<polyline class="irl-chart-strategy"/g)].length, 2);
  assert.equal([...html.matchAll(/<polyline class="irl-chart-benchmark"/g)].length, 2);
  assert.match(html, /<rect class="irl-chart-gap"[^>]*><title>2026-07-27 至 2026-08-07/);
  assert.match(html, /跳过的批次留空/);
});

test('opens history while editing and returns to the same draft without prior sample consent', async () => {
  const { controller } = harness();
  await prepare(controller);
  controller.setAcceptExclusions(true);
  await controller.restore('run-a');
  assert.match(renderInvestorResearch(controller.getState()), /返回当前草稿/);
  controller.returnToDraft();
  assert.equal(controller.getState().phase, 'plan');
  assert.equal(controller.getState().preflight, null);
  assert.equal(controller.getState().acceptExclusions, false);
  controller.setOption('holdDays', '15');
  await controller.restore('run-a');
  controller.returnToDraft();
  assert.equal(controller.getState().idea, idea);
  assert.equal(controller.getState().options.holdDays, '15');
});

test('a competing preflight preserves the canonical draft and allows a retry', async () => {
  let attempt = 0;
  const { controller, calls } = harness({
    'POST /preflight': () => ++attempt === 1
      ? Response.json({ error: '正在检查另一份研究计划的数据，请稍后重试。', code: 'PREFLIGHT_IN_PROGRESS' }, { status: 409 })
      : preflight,
  });
  await controller.initialize();
  controller.selectTemplate(volume.id);
  await controller.makePlan();
  controller.setOption('holdDays', '15');
  await controller.checkData();
  assert.equal(controller.getState().plan.holdDays, 15);
  assert.equal(controller.getState().phase, 'plan');
  assert.match(renderInvestorResearch(controller.getState()), /重新检查数据/);
  await controller.checkData();
  assert.equal(controller.getState().phase, 'preflight');
  assert.equal(calls.findLast(({ route }) => route === 'POST /preflight').payload.plan.holdDays, 15);
});
