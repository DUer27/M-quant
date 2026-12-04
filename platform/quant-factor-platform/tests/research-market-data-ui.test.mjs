import assert from 'node:assert/strict';
import test from 'node:test';
import { createFactorActivityController, renderFactorActivityReport } from '../assets/factor-activity-lab.js';
import { createResearchMarketDataController, researchDataFacts, researchReportData } from '../assets/research-market-data.js';

const scope = 'factor-activity';
const fresh = { scope, source: 'tencent', sourceLabel: '腾讯', snapshotId: 'md_fresh', lastDate: '2026-12-01', coverage: { completed: 50, requested: 50, failed: 0 } };
const old = { ...fresh, snapshotId: 'md_old', lastDate: '2026-11-28' };
const job = (state, extra = {}) => ({ scope, source: 'tencent', jobId: 'fresh-job', state, progress: { requested: 50, completed: 12, failed: 0, failures: [] }, ...extra });
const status = (value = null, ready = old) => ({ scope, source: 'tencent', providers: [{ id: 'tencent', label: '腾讯', available: true }], ready, job: value });
const response = (value, ok = true) => ({ ok, status: ok ? 200 : 409, json: async () => value });

function fixture({ start = status(job('running')), polls = [status(job('succeeded', { snapshotId: 'md_fresh' }), fresh)], saveError } = {}) {
  const calls = [], changes = [];
  const controller = createResearchMarketDataController({
    scope,
    fetchImpl: async (path, options) => {
      const endpoint = new URL(path, 'http://localhost');
      const source = endpoint.searchParams.get('source');
      if (options?.method === 'POST') {
        calls.push(['refresh', JSON.parse(options.body)]);
        return response(start);
      }
      calls.push(['status', endpoint.searchParams.get('scope'), source]);
      if (source === 'tencent' && !calls.some(([name]) => name === 'refresh')) return response(status());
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
  assert.equal(controller.getState().source, 'sina');
  assert.deepEqual(calls, []);
  await controller.select('tencent');
  assert.deepEqual(calls, [['status', 'factor-activity', 'tencent']]);
  assert.deepEqual(await controller.calculate(), { result: 'calculated' });
  assert.deepEqual(calls.slice(1), [
    ['save'],
    ['refresh', { scope: 'factor-activity', source: 'tencent', revision: 7, configHash: 'saved-config' }],
    ['status', 'factor-activity', 'tencent'],
    ['status', 'factor-activity', 'tencent'],
    ['run', { revision: 7, marketData: { snapshotId: 'md_fresh', source: 'tencent' } }],
  ]);
  assert.ok(changes.some(value => value.phase === 'fetching' && value.job?.progress?.completed === 12));
  assert.ok(changes.some(value => value.phase === 'calculating' && value.ready?.lastDate === '2026-12-01'));
  assert.equal(controller.getState().busy, false);
});

test('a successful job belonging to another refresh cannot trigger the model', async () => {
  const { controller, calls } = fixture({ polls: [status(job('succeeded', { jobId: 'another-job', snapshotId: 'md_fresh' }), fresh)] });
  await controller.select('tencent');
  await assert.rejects(controller.calculate(), /任务.*标识|任务.*变化/);
  assert.equal(calls.some(([name]) => name === 'run'), false);
  assert.equal(controller.getState().busy, false);
});

test('a failed refresh keeps the old snapshot available for a later explicit calculation', async () => {
  const failed = status(job('failed', { error: '腾讯日线缺少真实成交额' }));
  const { controller, calls } = fixture({ polls: [failed, failed] });
  await controller.select('tencent');
  await assert.rejects(controller.calculate(), /真实成交额/);
  assert.equal(calls.some(([name]) => name === 'run'), false);
  assert.equal(controller.getState().busy, false);
  assert.equal(controller.getState().ready.snapshotId, 'md_old');
  await controller.calculate({ cached: true });
  assert.deepEqual(calls.at(-1), ['run', { revision: 7, marketData: { snapshotId: 'md_old', source: 'tencent' } }]);
  assert.equal(calls.filter(([name]) => name === 'refresh').length, 1);
});

test('a save error releases the controls and neither refreshes nor runs', async () => {
  const { controller, calls } = fixture({ saveError: '参数版本冲突' });
  await controller.select('tencent');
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
  await fa.select('eastmoney');
  assert.equal(make('factor-activity').getState().source, 'eastmoney');
  assert.equal(rm.getState().source, 'sina');
  await rm.select('legacy');
  await rm.calculate();
  assert.deepEqual(calls, [['GET', 'eastmoney'], ['run', 'return-mapping', { revision: 4 }]]);
  assert.equal(make('return-mapping').getState().source, 'legacy');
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
  assert.match(html, /腾讯/);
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
    来源: '腾讯', 行情截止: '2026-10-30', 股票覆盖: '96 / 100 只', 存档快照末日: '2026-12-01',
  });
});
