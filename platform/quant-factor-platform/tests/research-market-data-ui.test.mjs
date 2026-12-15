import assert from 'node:assert/strict';
import test from 'node:test';
import { createFactorActivityController, renderFactorActivityReport } from '../assets/factor-activity-lab.js';
import { createResearchMarketDataController, mountResearchMarketDataPanel, researchDataFacts, researchReportData } from '../assets/research-market-data.js';

const scope = 'factor-activity';
const fresh = { scope, source: 'sina', sourceLabel: '新浪', snapshotId: 'md_fresh', lastDate: '2026-12-01', coverage: { completed: 50, requested: 50, failed: 0 } };
const old = { ...fresh, snapshotId: 'md_old', lastDate: '2026-11-28' };
const job = (state, extra = {}) => ({ scope, source: 'sina', jobId: 'fresh-job', state, progress: { requested: 50, completed: 12, failed: 0, failures: [] }, ...extra });
const status = (value = null, ready = old) => ({ scope, source: 'sina', providers: [{ id: 'sina', label: '新浪', available: true }], ready, job: value });
const response = (value, ok = true) => ({ ok, status: ok ? 200 : 409, json: async () => value });

function fixture({ start = status(job('running')), polls = [status(job('succeeded', { snapshotId: 'md_fresh' }), fresh)], saveError } = {}) {
  const calls = [], changes = [];
  const controller = createResearchMarketDataController({
    scope,
    storage: { getItem: () => 'legacy' },
    fetchImpl: async (path, options) => {
      const endpoint = new URL(path, 'http://localhost');
      const source = endpoint.searchParams.get('source');
      if (options?.method === 'POST') {
        calls.push(['refresh', JSON.parse(options.body)]);
        return response(start);
      }
      calls.push(['status', endpoint.searchParams.get('scope'), source]);
      if (source === 'sina' && !calls.some(([name]) => name === 'refresh')) return response(status());
      return response(polls.shift() || { scope, source, providers: [], ready: null, job: null });
    },
    save: async () => { calls.push(['save']); if (saveError) throw Error(saveError); return { revision: 7, configHash: 'saved-config' }; },
    run: async (value) => { calls.push(['run', value]); return { result: 'calculated' }; },
    delay: async () => {},
    onChange: state => changes.push(state),
  });
  return { controller, calls, changes };
}

test('the chosen source refresh starts only after save and runs with the exact completed snapshot and saved revision', async () => {
  const { controller, calls, changes } = fixture({ polls: [
    status(job('running')), status(job('succeeded', { snapshotId: 'md_fresh' }), fresh),
  ] });
  assert.equal(controller.getState().source, 'legacy');
  assert.deepEqual(calls, []);
  await controller.select('sina');
  assert.deepEqual(calls, [['status', 'factor-activity', 'sina']]);
  assert.deepEqual(await controller.calculate(), { result: 'calculated' });
  assert.deepEqual(calls.slice(1), [
    ['save'],
    ['refresh', { scope: 'factor-activity', source: 'sina', revision: 7, configHash: 'saved-config' }],
    ['status', 'factor-activity', 'sina'],
    ['status', 'factor-activity', 'sina'],
    ['run', { revision: 7, marketData: { snapshotId: 'md_fresh', source: 'sina' } }],
  ]);
  assert.ok(changes.some(value => value.phase === 'fetching' && value.job?.progress?.completed === 12));
  assert.ok(changes.some(value => value.phase === 'calculating' && value.ready?.lastDate === '2026-12-01'));
  assert.equal(controller.getState().busy, false);
});

test('a successful job belonging to another refresh cannot trigger the model', async () => {
  const { controller, calls } = fixture({ polls: [status(job('succeeded', { jobId: 'another-job', snapshotId: 'md_fresh' }), fresh)] });
  await controller.select('sina');
  await assert.rejects(controller.calculate(), /任务.*标识|任务.*变化/);
  assert.equal(calls.some(([name]) => name === 'run'), false);
  assert.equal(controller.getState().busy, false);
});

test('a failed refresh keeps the old snapshot available for a later explicit calculation', async () => {
  const failed = status(job('failed', { error: '新浪来源请求超时' }));
  const { controller, calls } = fixture({ polls: [failed, failed] });
  await controller.select('sina');
  await assert.rejects(controller.calculate(), /请求超时/);
  assert.equal(calls.some(([name]) => name === 'run'), false);
  assert.equal(controller.getState().busy, false);
  assert.equal(controller.getState().ready.snapshotId, 'md_old');
  await controller.calculate({ cached: true });
  assert.deepEqual(calls.at(-1), ['run', { revision: 7, marketData: { snapshotId: 'md_old', source: 'sina' } }]);
  assert.equal(calls.filter(([name]) => name === 'refresh').length, 1);
});

test('a save error releases the controls and neither refreshes nor runs', async () => {
  const { controller, calls } = fixture({ saveError: '参数版本冲突' });
  await controller.select('sina');
  await assert.rejects(controller.calculate(), /版本冲突/);
  assert.deepEqual(calls.map(([name]) => name), ['status', 'save']);
  assert.equal(controller.getState().busy, false);
});

test('preferences are independent across model pages and legacy explicitly runs without a reference', async () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const calls = [];
  function make(model) {
    return createResearchMarketDataController({ scope: model, storage, save: async () => ({ revision: 4, configHash: 'saved' }),
      run: async value => calls.push(['run', model, value]),
      fetchImpl: async (path, options) => {
        const query = new URL(path, 'http://localhost').searchParams;
        calls.push([options?.method || 'GET', query.get('source')]);
        return response({ scope: model, source: query.get('source'), providers: [], ready: null, job: null });
      },
    });
  }
  const rm = make('return-mapping'), fa = make('factor-activity');
  await fa.select('legacy');
  assert.equal(make('factor-activity').getState().source, 'legacy');
  assert.equal(rm.getState().source, 'sina');
  await rm.select('legacy');
  await rm.calculate();
  assert.deepEqual(calls, [['run', 'return-mapping', { revision: 4, legacy: true }]]);
  assert.equal(make('return-mapping').getState().source, 'legacy');
});

test('removed provider preferences fall back to Sina without requesting an unavailable source', async () => {
  for (const [model, removed] of ['return-mapping', 'factor-activity'].flatMap(model =>
    ['eastmoney', 'tencent', 'tdx'].map(source => [model, source]))) {
    const key = `mquant.research-market-data.${model}`;
    const values = new Map([[key, removed]]);
    const calls = [];
    const controller = createResearchMarketDataController({
      scope: model,
      storage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
      fetchImpl: async path => {
        const query = new URL(path, 'http://localhost').searchParams;
        calls.push(query.get('source'));
        return response({ scope: model, source: query.get('source'), providers: [], ready: null, job: null });
      },
    });
    assert.equal(controller.getState().source, 'sina');
    assert.equal(values.get(key), 'sina');
    await controller.refreshStatus();
    await controller.select(removed);
    assert.equal(controller.getState().source, 'sina');
    assert.deepEqual(calls, ['sina']);
  }
});

test('archived reports retain their source labels after options are removed', () => {
  assert.equal(researchDataFacts({ source: 'eastmoney' })[0][1], '东方财富');
  assert.equal(researchDataFacts({ source: 'tencent' })[0][1], '腾讯');
});

test('factor activity keeps the saved model revision and selected snapshot in the calculation request', async () => {
  const calls = [];
  const controller = createFactorActivityController({ fetchImpl: async (path, options = {}) => {
    calls.push([path, options.body && JSON.parse(options.body)]);
    if (path.endsWith('/config')) return response({ config: {}, revision: 7, configHash: 'saved-config' });
    if (path.endsWith('/run')) return response({ report: { status: 'insufficient_data' } });
    return response({});
  } });
  await controller.refresh();
  await controller.run({ revision: 7, marketData: { source: 'tencent', snapshotId: 'md_fresh' } });
  assert.deepEqual(calls.at(-1), ['/factor-activity-api/run', { revision: 7, marketData: { source: 'tencent', snapshotId: 'md_fresh' } }]);
});

test('the activity report identifies its own source, last trading day and stock coverage', () => {
  const html = renderFactorActivityReport({ report: { status: 'ok', data: { lastDate: '2026-12-01', assets: 50 }, marketData: fresh } });
  assert.match(html, /新浪/);
  assert.match(html, /2026-12-01/);
  assert.match(html, /50 \/ 50 只/);
});

test('the activity report shows the actual history cut and the archived snapshot day separately', () => {
  const html = renderFactorActivityReport({ report: { status: 'ok', asOf: '2026-10-30',
    data: { lastDate: '2026-10-30', assets: 49 }, marketData: fresh } });
  assert.match(html, /<dt>行情截止<\/dt><dd>2026-10-30<\/dd>/);
  assert.match(html, /<dt>存档快照末日<\/dt><dd>2026-12-01<\/dd>/);
  assert.match(html, /49 \/ 50 只/);
});

test('mapping provenance displays the model rawEnd and only uses snapshot metadata for the archive date', () => {
  const report = { data: { rawEnd: '2026-10-30', asOf: '2026-10-29', loadedAssets: 96, requestedAssets: 100 },
    marketData: { ...fresh, scope: 'return-mapping', coverage: { completed: 100, requested: 100 } } };
  assert.deepEqual(Object.fromEntries(researchDataFacts(researchReportData(report))), {
    来源: '新浪', 行情截止: '2026-10-30', 股票覆盖: '96 / 100 只', 存档快照末日: '2026-12-01',
  });
});

test('factor research can choose a local publication and run only its exact immutable snapshot', async () => {
  const calls = [];
  const snapshot = { scope, source: 'published', sourceLabel: '采集中心已发布日线',
    snapshotId: 'md_local', lastDate: '2026-12-04', coverage: { completed: 50, requested: 50, failed: 0 } };
  const controller = createResearchMarketDataController({ scope, storage: { getItem: () => 'legacy' },
    save: async () => ({ revision: 4, configHash: 'current-config' }),
    run: async input => { calls.push(['run', input]); return { report: { data: { lastDate: '2026-12-04' } } }; },
    fetchImpl: async (path, options = {}) => {
      calls.push([options.method || 'GET', path]);
      return response({ scope, source: 'published', providers: [{ id: 'published', available: true }],
        ready: options.method ? snapshot : null,
        job: options.method ? { scope, source: 'published', jobId: 'local-job', state: 'succeeded', snapshotId: 'md_local' } : null });
    },
  });
  await controller.select('published');
  assert.equal(controller.getState().source, 'published');
  await controller.calculate();
  assert.deepEqual(calls.at(-1), ['run', { revision: 4, marketData: { snapshotId: 'md_local', source: 'published' } }]);
  assert.equal(calls.filter(([method]) => method === 'POST').length, 1);
  assert.equal(researchDataFacts(snapshot)[0][1], '采集中心已发布日线');
});

test('an incompatible local publication cannot start a calculation and keeps the reason visible', async () => {
  let saved = 0, ran = 0;
  const controller = createResearchMarketDataController({ scope: 'return-mapping', storage: { getItem: () => 'sina' },
    save: async () => { saved++; return { revision: 1, configHash: 'config' }; }, run: async () => ran++,
    fetchImpl: async () => response({ scope: 'return-mapping', source: 'published', ready: null, job: null,
      providers: [{ id: 'published', available: false, reason: '已发布50只，请求60只，缺59只' }] }),
  });
  await controller.select('published');
  await assert.rejects(controller.calculate(), /发布50只.*请求60只.*缺59只/);
  assert.equal(saved, 0); assert.equal(ran, 0);
});

test('new factor research prefers the existing local publication without changing other model preferences', () => {
  const storage = { getItem: () => null };
  assert.equal(createResearchMarketDataController({ scope: 'factor-activity', storage }).getState().source, 'published');
  assert.equal(createResearchMarketDataController({ scope: 'return-mapping', storage }).getState().source, 'sina');
});

test('the published data panel describes local verification and disables an incompatible input', () => {
  const node = () => ({ textContent: '', hidden: false, disabled: false, dataset: {},
    addEventListener() {}, setAttribute() {}, replaceChildren() {} });
  const controls = new Map(['[data-research-source]', '.research-market-data-controls', '[data-research-fetch]',
    '[data-research-reuse]', '[data-research-cutoff-label]', '.research-market-data-report',
    '.research-market-data-status', '.research-market-data-failures'].map(selector => [selector, node()]));
  controls.get('.research-market-data-failures').querySelector = () => node();
  const panel = { addEventListener() {}, querySelector: selector => controls.get(selector), querySelectorAll: () => [node(), node(), node()] };
  const root = { firstElementChild: panel, ownerDocument: { createElement: node } };
  const state = { source: 'published', phase: 'fetching', busy: true, providers: [], job: null, ready: null };
  const render = mountResearchMarketDataPanel(root, { controller: { getState: () => state }, isModelBusy: () => false,
    canCalculate: () => true, prepare: () => true, getLegacyData: () => null, getReportData: () => null });
  assert.equal(controls.get('[data-research-fetch]').textContent, '使用已发布日线计算');
  assert.match(controls.get('.research-market-data-status').textContent, /本地核验/);
  assert.doesNotMatch(controls.get('.research-market-data-status').textContent, /拉取/);
  Object.assign(state, { phase: 'idle', busy: false, providers: [{ id: 'published', available: false, reason: '缺少59只股票' }] });
  render();
  assert.equal(controls.get('[data-research-fetch]').disabled, true);
  assert.equal(controls.get('.research-market-data-status').textContent, '缺少59只股票');
});
