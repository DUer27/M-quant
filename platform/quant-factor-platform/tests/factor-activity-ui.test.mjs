import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createFactorActivityController,
  formatActivityNumber,
  parseFactorActivityDraft,
  renderActivityParameterTrials,
  renderFactorActivityReport,
} from '../assets/factor-activity-lab.js';

const config = () => ({
  schemaVersion: 'factor-activity.v1', asOf: null, windows: [60, 120, 252],
  minCrossSection: 15, minPeriods: 40, trainPeriods: 252, holdoutPeriods: 60,
  maxCorrelation: 0.9, factors: [{ id: 'momentum', lookback: 20, direction: 1, enabled: true }],
  policy: { stepDown: 0.2, stepUp: 0.1, weakConfirmations: 2, recoveryConfirmations: 3 },
  simulation: { initialCapital: null, topN: 10, riskBudget: 0.1 },
});

function apiFixture() {
  let current = config(), revision = 1, sourceStale = false, failSave = false, failRun = false, replaceBeforeDownload = false, mismatchDownload = false, mismatchVerification = false;
  let wrapper = { report: null, stale: false, staleReasons: [] };
  const reports = new Map();
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsedUrl = new URL(url, 'http://localhost'), path = parsedUrl.pathname.replace('/factor-activity-api', ''), method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, method, body, runId: parsedUrl.searchParams.get('runId') });
    let value;
    if (path === '/schema') value = { schemaVersion: 'factor-activity.v1', defaults: config(), factors: [{ id: 'momentum', name: '动量' }], dataSummary: { available: true, assets: 50, rows: 10000, firstDate: '2024-01-01', lastDate: '2026-11-27', calendarAvailable: true }, capabilities: {} };
    else if (path === '/config' && method === 'GET') value = { config: current, revision, configHash: `hash-${revision}` };
    else if (path === '/config' && method === 'PUT') {
      if (failSave || body.revision !== revision) return { ok: false, status: 409, json: async () => ({ error: '版本冲突，请保留草稿' }) };
      current = structuredClone(body.config); revision += 1;
      value = { config: current, revision, configHash: `hash-${revision}` };
    } else if (path === '/run') {
      if (failRun) return { ok: false, status: 500, json: async () => ({ error: '计算失败' }) };
      assert.equal(body.revision, revision, 'run must use the saved revision');
      wrapper = { report: { runId: 'fa_original', status: 'insufficient_data', configHash: `hash-${revision}`, config: current, marketData: body.marketData, factors: [], warnings: ['成熟样本不足'] }, stale: false, staleReasons: [] };
      reports.set(wrapper.report.runId, wrapper.report);
      value = wrapper;
    } else if (path === '/result') {
      const runId = parsedUrl.searchParams.get('runId');
      const report = runId && !mismatchVerification ? reports.get(runId) : wrapper.report;
      value = { ...wrapper, report, stale: sourceStale, staleReasons: sourceStale ? ['行情来源已变化'] : [] };
    } else if (path === '/download') {
      if (replaceBeforeDownload) wrapper = { ...wrapper, report: { ...wrapper.report, runId: 'fa_newer' } };
      value = mismatchDownload ? { ...wrapper.report, runId: 'fa_unexpected' } : parsedUrl.searchParams.has('runId') ? reports.get(parsedUrl.searchParams.get('runId')) : wrapper.report;
    }
    else throw new Error(`Unexpected route ${method} ${path}`);
    return { ok: true, status: 200, json: async () => structuredClone(value) };
  };
  function publishTencent() {
    const report = { ...wrapper.report, runId: 'fa_tencent', marketData: { source: 'tencent', snapshotId: 'md_tencent' } };
    wrapper = { ...wrapper, report };
    reports.set(report.runId, report);
  }
  return { calls, fetchImpl, remoteEdit() { revision += 1; current.trainPeriods = 300; }, sourceChanged() { sourceStale = true; }, failSave() { failSave = true; }, failRun() { failRun = true; }, replaceBeforeDownload() { replaceBeforeDownload = true; }, mismatchDownload() { mismatchDownload = true; }, publishTencent, mismatchVerification() { mismatchVerification = true; } };
}

test('an unsaved draft cannot run; saving sends the original revision and run uses its successor', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh();
  const draft = controller.getState().draft; draft.simulation.initialCapital = 100000;
  controller.setDraft(draft);
  await assert.rejects(controller.run(), /保存/);
  assert.equal(api.calls.filter(call => call.path === '/run').length, 0);
  await controller.save(); await controller.run();
  assert.deepEqual(api.calls.find(call => call.method === 'PUT').body, { config: draft, revision: 1 });
  assert.deepEqual(api.calls.find(call => call.path === '/run').body, { revision: 2 });
  assert.equal(controller.getState().dirty, false);
  assert.equal(controller.getState().report.status, 'insufficient_data');
});

test('a refresh preserves unsaved edits and their conflict revision instead of overwriting them', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh();
  const draft = controller.getState().draft; draft.trainPeriods = 400; controller.setDraft(draft);
  api.remoteEdit(); await controller.refresh();
  assert.equal(controller.getState().draft.trainPeriods, 400);
  assert.equal(controller.getState().revision, 1);
  assert.equal(controller.getState().revisionConflict, true);
  await assert.rejects(controller.save(), /版本/);
  assert.equal(controller.getState().draft.trainPeriods, 400);
  assert.equal(controller.getState().dirty, true);
  await controller.refresh({ discardDraft: true });
  assert.equal(controller.getState().draft.trainPeriods, 300);
  assert.equal(controller.getState().revision, 2);
  assert.equal(controller.getState().dirty, false);
  assert.equal(controller.getState().revisionConflict, false);
});

test('an incomplete editor blocks run and download without adding editor-only fields to saved config', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh();
  controller.setDraft(controller.getState().draft, { editorError: '活性窗口需填写正整数' });
  assert.equal(controller.getState().dirty, true);
  await assert.rejects(controller.run(), /保存/);
  await assert.rejects(controller.save(), /窗口/);
  assert.equal(api.calls.some(call => call.method === 'PUT'), false);
  controller.setDraft(controller.getState().draft);
  assert.equal(controller.getState().dirty, false);
  await controller.save();
  assert.equal(Object.hasOwn(api.calls.find(call => call.method === 'PUT').body.config, '__incompleteEditor'), false);
});

test('save and run errors retain a draft, old report and visible error, and release busy state', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh(); await controller.run();
  const draft = controller.getState().draft; draft.simulation.initialCapital = 80000; controller.setDraft(draft);
  api.failSave(); await assert.rejects(controller.save(), /版本冲突/);
  assert.equal(controller.getState().draft.simulation.initialCapital, 80000);
  assert.equal(controller.getState().report.status, 'insufficient_data');
  assert.equal(controller.getState().busy, false);
  assert.match(controller.getState().error, /版本冲突/);
  const other = apiFixture(), second = createFactorActivityController({ fetchImpl: other.fetchImpl });
  await second.refresh(); await second.run(); other.failRun();
  await assert.rejects(second.run(), /计算失败/);
  assert.equal(second.getState().report.status, 'insufficient_data');
  assert.equal(second.getState().busy, false);
});

test('download detects staleness of the displayed report before fetching it', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh();
  await assert.rejects(controller.download(), /报告/);
  await controller.run(); api.sourceChanged();
  await assert.rejects(controller.download(), /过期/);
  assert.equal(controller.getState().stale, true);
  assert.deepEqual(controller.getState().staleReasons, ['行情来源已变化']);
  assert.equal(api.calls.filter(call => call.path === '/download').length, 0);
});

test('downloading the displayed Sina report still uses its run ID after another tab publishes Tencent', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh();
  await controller.run({ marketData: { source: 'sina', snapshotId: 'md_sina' } });
  api.publishTencent();
  const downloaded = await controller.download();
  assert.equal(downloaded.marketData.source, 'sina');
  assert.equal(controller.getState().report.marketData.source, 'sina');
  assert.deepEqual(api.calls.slice(-2).map(({ path, runId }) => [path, runId]),
    [['/result', 'fa_original'], ['/download', 'fa_original']]);
});

test('a mismatched verification response keeps the displayed report and stops before downloading', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh();
  await controller.run({ marketData: { source: 'sina', snapshotId: 'md_sina' } });
  api.publishTencent();
  api.mismatchVerification();
  await assert.rejects(controller.download(), /快照/);
  assert.equal(controller.getState().report.marketData.source, 'sina');
  assert.equal(api.calls.some(call => call.path === '/download'), false);
});

test('parameter trial details are identified as legacy history alongside a sourced report', () => {
  const parameterTrials = { report: { protocol: { candidateCount: 9 }, candidates: [], selection: { status: 'no_eligible_candidate' } } };
  const state = { report: { marketData: { source: 'sina', snapshotId: 'md_sina' } }, parameterTrials };
  const html = renderActivityParameterTrials(state);
  assert.match(html, /<summary>[^<]*旧缓存[^<]*历史[^<]*<\/summary>/);
  assert.match(html, /按固定规则比较参数/);
});

test('download pins the verified runId when a newer report appears between verification and download', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh(); await controller.run(); api.replaceBeforeDownload();
  const report = await controller.download();
  assert.equal(report.runId, 'fa_original');
  assert.equal(api.calls.find(call => call.path === '/download').runId, 'fa_original');
});

test('download rejects a response that does not match the verified runId', async () => {
  const api = apiFixture(), controller = createFactorActivityController({ fetchImpl: api.fetchImpl });
  await controller.refresh(); await controller.run(); api.mismatchDownload();
  await assert.rejects(controller.download(), /快照/);
  assert.equal(controller.getState().report.runId, 'fa_original');
  assert.equal(controller.getState().busy, false);
});

test('blank capital remains null and editing main fields retains advanced assumptions', () => {
  const parsed = parseFactorActivityDraft(config(), {
    initialCapital: '', windows: '60，120,252', trainPeriods: '300', holdoutPeriods: '60', topN: '8',
  });
  assert.equal(parsed.simulation.initialCapital, null);
  assert.deepEqual(parsed.windows, [60, 120, 252]);
  assert.equal(parsed.trainPeriods, 300);
  assert.equal(parsed.simulation.topN, 8);
  assert.equal(parsed.simulation.riskBudget, 0.1);
  assert.equal(config().trainPeriods, 252);
  assert.throws(() => parseFactorActivityDraft(config(), { windows: '60,垃圾' }), /窗口/);
});

test('missing numbers render as unavailable, never zero return or zero cost', () => {
  for (const value of [null, undefined, '', NaN, Infinity]) assert.equal(formatActivityNumber(value), '—');
  assert.equal(formatActivityNumber(0), '0');
  const html = renderFactorActivityReport({ report: {
    status: 'ok', data: {}, training: {}, factors: [], config: config(),
    simulation: { status: 'needs_capital', mode: 'research', groups: [], limitations: [] }, warnings: [],
  } });
  assert.match(html, /资金待配置/);
  assert.doesNotMatch(html, /0\.00%/);
});

test('report rendering escapes evidence, stale reasons, factor names and ledger cells and shows HAC bounds', () => {
  const attack = '<img src=x onerror=alert(1)>';
  const html = renderFactorActivityReport({ stale: true, staleReasons: [attack], report: {
    status: 'ok', config: { ...config(), simulation: { initialCapital: 100000 } },
    data: { firstDate: '2024-01-01', lastDate: '2026-11-27', assets: 50, rows: 10000, limitations: [attack] },
    training: { end: '2026-08-01', labelEnd: '2026-08-15', holdoutStart: '2026-08-16', eligibleFactors: ['momentum'] },
    factors: [{ id: 'momentum', name: attack, state: 'effective', stateLabel: '有效', baseWeight: 1, multiplier: 0.8, effectiveWeight: 0.8, lastMaturedDate: '2026-11-13', lastMaturedLabelEndDate: '2026-11-27', eligibility: { status: 'candidate', reason: attack }, evidence: [attack], windows: [{ window: 60, count: 45, mean: 0.02, standardError: 0.01, ciLow: -0.01, ciHigh: 0.05, positiveRatio: 0.6 }] }],
    decisions: [{ date: '2026-11-20', factorId: 'momentum', state: 'active', beforeMultiplier: 0.7, afterMultiplier: 0.8, reason: attack, labelEndDate: '2026-11-19' }],
    simulation: { status: 'ok', mode: 'research_adjusted_units', limitations: ['复权研究单位'], groups: [{ id: 'dynamic', name: attack, metrics: { totalReturn: null, totalFees: null }, curve: [{ date: '2026-11-20', nav: null, cash: 3000, drawdown: null }], ledger: [{ date: '2026-11-20', code: attack, side: 'buy', units: 1, price: 2, notional: 2, fee: null, reason: attack, cashAfter: 3000 }] }] }, warnings: [attack],
  } });
  assert.doesNotMatch(html, /<img|onerror="/);
  assert.match(html, /&lt;img/);
  assert.match(html, /HAC/);
  assert.match(html, /-0\.0100/);
  assert.match(html, /0\.0500/);
  assert.match(html, /2026-11-13/);
  assert.match(html, /最后成熟信号日/);
  assert.match(html, /标签结束日/);
  assert.match(html, /候选统计证据/);
  assert.match(html, /已过期/);
  assert.match(html, /复权研究单位/);
  assert.match(html, /资金与成交明细/);
});

test('simulation status and risk review remain visible despite an ok factor report, including escaped valuation issues', () => {
  const html = renderFactorActivityReport({ report: {
    status: 'ok', data: {}, training: {}, factors: [], warnings: [],
    config: { ...config(), simulation: { initialCapital: 100000 } },
    simulation: { status: 'incomplete_data', requiresReview: true, groups: [{
      id: 'dynamic', name: '动态调权组', status: 'incomplete_data', requiresReview: true,
      metrics: { initialCapital: 100000, finalNav: null, totalReturn: null, valuationComplete: false, missingValuationDays: 2, riskBudgetBreached: true },
      curve: [], ledger: [], valuationIssues: [{ date: '2026-11-25', code: '600000', reason: '<img src=x onerror=alert(1)>' }],
      riskRecovery: { status: 'requires_review', latchedAt: '2026-11-24', highWaterReset: false, candidateRule: '候选恢复规则', lastMarketEvidence: { date: '2026-11-23', status: 'insufficient_market_data', completePeriods: 18, repaired: false, index: null, mean20: null } },
    }] },
  } });
  assert.match(html, /模拟数据不完整/);
  assert.match(html, /已穿透风险预算/);
  assert.match(html, /需要人工复核/);
  assert.match(html, /估值缺失天数/);
  assert.match(html, /估值问题明细/);
  assert.match(html, /2026-11-25/);
  assert.match(html, /暂停恢复，等待复核/);
  assert.match(html, /2026-11-24/);
  assert.match(html, /市场修复证据不足/);
  assert.match(html, /18/);
  assert.match(html, /候选恢复规则/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
});

test('factor report includes mathematical gate explanations with source numbers rather than only a score', () => {
  const html=renderFactorActivityReport({report:{status:'ok',data:{},training:{},config:{minPeriods:40,maxCorrelation:.9},candidatePolicy:{trainingCoverageFloor:.6},warnings:[],factors:[{
    id:'reversal',name:'短期反转',state:'not_admitted',stateLabel:'未入池（训练未通过）',baseWeight:0,multiplier:0,effectiveWeight:0,
    eligibility:{status:'rejected',coverage:1,halfMeans:[.027649,.058865],trainingEvidence:{count:252,mean:.0432569,standardError:.0275598,ciLow:-.010760308,ciHigh:.097274108}},windows:[],
  }],decisions:[],simulation:{status:'needs_capital',groups:[]}}});
  assert.match(html,/fa-math-explanation/);
  assert.match(html,/0\.0432569/);
  assert.match(html,/0\.0275598/);
  assert.match(html,/1\.96/);
  assert.match(html,/不能.*(?:无效|亏钱)/);
});
