import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { DEFAULT_CONFIG, validateConfig, createFactorActivityService } from '../factor-activity-service.mjs';

test('activity configuration preserves unspecified capital and refuses invalid risk or silent coercion', () => {
  assert.equal(validateConfig({}).simulation.initialCapital, null);
  assert.equal(validateConfig({}).horizon, undefined);
  for (const input of [
    { minPeriods: '40' }, { windows: [120, 60] }, { windows: [60, 60] },
    { simulation: { initialCapital: 0 } }, { simulation: { riskBudget: .2 } },
    { simulation: { riskReduceAt: .095, riskExitAt: .09 } },
    { policy: { stepDown: 0 } }, { unknown: 1 },
    { factors: [{ ...DEFAULT_CONFIG.factors[0], direction: 0 }] },
    { factors: DEFAULT_CONFIG.factors.map((f) => ({ ...f, enabled: false })) },
    { asOf: '2026-02-30' },
  ]) assert.throws(() => validateConfig(input));
  const c = validateConfig({ simulation: { initialCapital: 100000 } });
  assert.equal(c.simulation.initialCapital, 100000);
  assert.equal(c.simulation.riskBudget, .1);
  c.windows[0] = 999;
  assert.equal(DEFAULT_CONFIG.windows[0], 60);
});

async function fixture(t, { selectedData = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'factor-activity-api-'));
  mkdirSync(join(root, 'tools'));
  const runtime = join(root, 'outputs', 'live-market-data');
  mkdirSync(join(runtime, 'snapshots'), { recursive: true });
  const source = join(runtime, 'snapshots', 'daily.csv');
  writeFileSync(source, 'date,code,open,close\n2026-11-27,000001,10,11\n');
  writeFileSync(join(runtime, 'status.json'), JSON.stringify({ last_success: { snapshot: source, data_date: '2026-11-27', stocks: 1, rows: 1 } }));
  writeFileSync(join(runtime, 'calendar.json'), JSON.stringify({ dates: ['2026-11-27', '2026-11-30'] }));
  const engine = join(root, 'tools', 'factor_activity_engine.py');
  writeFileSync(engine, `import json,sys,time,pathlib
x=json.load(sys.stdin)
pathlib.Path(x['projectRoot'],'started').write_text('started')
pathlib.Path(x['projectRoot'],'last-input.json').write_text(json.dumps(x))
time.sleep(.12)
print(json.dumps({'status':'ok','asOf':'2026-11-27','data':{'assets':1,'source':x.get('marketData',{}).get('source','legacy')},'training':{},'factors':[],'decisions':[],'simulation':{'status':'needs_capital','groups':[]},'warnings':[]}))
`);
  const selectedSource = join(runtime, 'selected.csv');
  writeFileSync(selectedSource, 'selected source bytes');
  const manifest = { snapshotId: 'md_12345678-1234-4123-8123-123456789012', source: 'sina', scope: 'factor-activity', dataPath: 'daily.csv' };
  const researchData = selectedData ? {
    resolveInput(scope, ref) {
      if (!ref || ref.snapshotId !== manifest.snapshotId || ref.source !== manifest.source || scope !== manifest.scope) throw Object.assign(Error('所选行情快照无效，不能回退旧缓存'), { status: 400 });
      if (existsSync(join(root, 'pool-changed'))) throw Object.assign(Error('股票池已变化'), { status: 422 });
      return manifest;
    },
    signature() { return createHash('sha256').update(readFileSync(selectedSource)).digest('hex'); },
  } : undefined;
  const sendJson = (res, value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  const handler = createFactorActivityService({ projectRoot: root, pythonExecutable: process.env.PYTHON || 'python3', sendJson, researchData });
  const server = createServer(async (req, res) => { if (!await handler(req, res, new URL(req.url, 'http://localhost').pathname)) sendJson(res, {}, 404); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const endpoint = `http://127.0.0.1:${server.address().port}/factor-activity-api`;
  const call = async (path, method = 'GET', payload) => {
    const res = await fetch(endpoint + path, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' } }) });
    return { status: res.status, value: await res.json() };
  };
  return { root, runtime, source, engine, endpoint, call, manifest, selectedSource };
}

test('selected real-data snapshot reaches the activity engine and legacy updates do not relabel its report', async (t) => {
  const { call, root, source, manifest, selectedSource } = await fixture(t, { selectedData: true });
  const run = await call('/run', 'POST', { revision: 0, marketData: { snapshotId: manifest.snapshotId, source: 'sina' } });
  assert.equal(run.status, 200);
  assert.equal(run.value.report.data.source, 'sina');
  assert.deepEqual(run.value.report.marketData, manifest);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'last-input.json'))).marketData, manifest);
  appendFileSync(source, 'new unrelated legacy row');
  assert.equal((await call('/result')).value.stale, false);
  appendFileSync(selectedSource, 'tampered');
  assert.equal((await call('/result')).value.stale, true);
});

test('explicit bad activity source cannot fall back or overwrite a valid historical report', async (t) => {
  const { call, manifest, root } = await fixture(t, { selectedData: true });
  const original = (await call('/run', 'POST', { revision: 0 })).value.report.runId;
  for (const marketData of [null, {}, { snapshotId: manifest.snapshotId, source: 'eastmoney' }]) {
    const result = await call('/run', 'POST', { revision: 0, marketData });
    assert.equal(result.status, 400);
    assert.match(result.value.error, /快照/);
    assert.equal((await call('/result')).value.report.runId, original);
  }
  assert.equal(JSON.parse(readFileSync(join(root, 'last-input.json'))).marketData, undefined);
});

test('selected activity snapshot modified during calculation is never published', async (t) => {
  const { call, manifest, root, selectedSource } = await fixture(t, { selectedData: true });
  const run = call('/run', 'POST', { revision: 0, marketData: { snapshotId: manifest.snapshotId, source: 'sina' } });
  for (let i = 0; i < 100 && !existsSync(join(root, 'started')); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(existsSync(join(root, 'started')));
  appendFileSync(selectedSource, 'changed while running');
  assert.equal((await run).status, 409);
  assert.equal((await call('/result')).value.report, null);
});

test('activity source is revalidated against current pool and config before publication', async t => {
  for (const kind of ['pool', 'config']) {
    const { call, manifest, root, runtime } = await fixture(t, { selectedData: true });
    const run = call('/run', 'POST', { revision: 0, marketData: { snapshotId: manifest.snapshotId, source: 'sina' } });
    for (let i = 0; i < 100 && !existsSync(join(root, 'started')); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(existsSync(join(root, 'started')));
    if (kind === 'pool') writeFileSync(join(root, 'pool-changed'), 'changed');
    else {
      const config = validateConfig({ simulation: { initialCapital: 200000 } });
      mkdirSync(join(runtime, 'factor-activity'), { recursive: true });
      writeFileSync(join(runtime, 'factor-activity/config.json'), JSON.stringify({ config, revision: 1 }));
    }
    assert.equal((await run).status, 409, kind);
    assert.equal((await call('/result')).value.report, null);
  }
});

test('activity exposes a controlled structured calculation failure without replacing the prior report', async t => {
  const { call, engine } = await fixture(t);
  const id = (await call('/run', 'POST', { revision: 0 })).value.report.runId;
  writeFileSync(engine, `import json\nprint(json.dumps({'status':'error','error':'真实成交额不足，不能评价流动性因子。'}))\nraise SystemExit(1)\n`);
  const result = await call('/run', 'POST', { revision: 0 });
  assert.equal(result.status, 422);
  assert.match(result.value.error, /真实成交额不足/);
  assert.equal((await call('/result')).value.report.runId, id);
});

test('activity HTTP workflow rejects stale editors and concurrent runs and preserves immutable snapshots', async (t) => {
  const { call, endpoint } = await fixture(t);
  assert.equal((await call('/result')).value.report, null);
  assert.equal((await call('/schema')).value.dataSummary.assets, 1);
  const before = (await call('/config')).value;
  assert.equal((await call('/config', 'PUT', { config: { simulation: { initialCapital: 100000 } }, revision: 999 })).status, 409);
  const saved = (await call('/config', 'PUT', { config: { simulation: { initialCapital: 100000 } }, revision: before.revision })).value;
  assert.equal(saved.revision, before.revision + 1);
  const runs = await Promise.all([call('/run', 'POST', { revision: saved.revision }), call('/run', 'POST', { revision: saved.revision })]);
  assert.deepEqual(runs.map((r) => r.status).sort(), [200, 409]);
  const report = runs.find((r) => r.status === 200).value.report;
  assert.match(report.runId, /^fa_/);
  const current = (await call('/result')).value;
  assert.equal(current.stale, false);
  const download = await fetch(endpoint + '/download');
  assert.equal(download.status, 200);
  assert.equal((await download.json()).runId, report.runId);
  await call('/config', 'PUT', { config: { simulation: { initialCapital: 200000 } }, revision: saved.revision });
  const stale = (await call('/result')).value;
  assert.equal(stale.stale, true);
  assert.equal(stale.report.config.simulation.initialCapital, 100000);
  assert.ok(stale.staleReasons.some((v) => v.includes('参数')));
  assert.equal((await call(`/download?runId=${report.runId}`)).status, 409);
  assert.equal((await call('/run', 'POST', { revision: saved.revision })).status, 409);
  assert.equal((await call('/result?runId=../bad')).status, 400);
});

test('source and engine edits invalidate an existing result even when prices have the same byte length', async (t) => {
  const { call, source, engine } = await fixture(t);
  assert.equal((await call('/run', 'POST', { revision: 0 })).status, 200);
  writeFileSync(source, readFileSync(source, 'utf8').replace('10,11', '10,12'));
  assert.ok((await call('/result')).value.staleReasons.some((v) => v.includes('行情')));
  appendFileSync(engine, '\n# modified\n');
  assert.ok((await call('/result')).value.staleReasons.some((v) => v.includes('引擎')));
});

test('parameter trial evidence is read-only and invalidates on source or baseline changes', async (t) => {
  const { call, runtime, source, engine } = await fixture(t);
  const missing = await call('/parameter-trials');
  assert.equal(missing.status, 200);
  assert.equal(missing.value.report, null);
  const base = (await call('/config')).value;
  const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  mkdirSync(join(runtime, 'factor-activity'), { recursive: true });
  writeFileSync(join(runtime, 'factor-activity', 'parameter-trials-latest.json'), JSON.stringify({
    schemaVersion: 'factor-activity-parameter-trials.v1', sourcePath: source,
    sourceHash: digest(source), calendarHash: digest(join(runtime, 'calendar.json')), engineHash: digest(engine),
    baseConfig: base.config, protocol: { candidateCount: 9 }, selection: { status: 'no_eligible_candidate' }, candidates: [],
  }));
  assert.equal((await call('/parameter-trials')).value.stale, false);
  appendFileSync(engine, '\n# training logic changed\n');
  assert.match((await call('/parameter-trials')).value.staleReasons.join(' '), /训练.*调权|主引擎/);
  writeFileSync(source, readFileSync(source, 'utf8').replace('10,11', '10,12'));
  assert.match((await call('/parameter-trials')).value.staleReasons.join(' '), /行情/);
  await call('/config', 'PUT', { revision: base.revision, config: { simulation: { initialCapital: 100000 } } });
  assert.match((await call('/parameter-trials')).value.staleReasons.join(' '), /参数/);
});

test('source changes during calculation never publish a mixed-version report', async (t) => {
  const { call, source, root } = await fixture(t);
  const run = call('/run', 'POST', { revision: 0 });
  for (let i = 0; i < 100 && !existsSync(join(root, 'started')); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(existsSync(join(root, 'started')));
  const save = await call('/config', 'PUT', { config: {}, revision: 0 });
  assert.equal(save.status, 409);
  appendFileSync(source, '2026-11-30,000001,11,12\n');
  assert.equal((await run).status, 409);
  assert.equal((await call('/result')).value.report, null);
});

test('bad engine output and failed child process preserve the last valid result', async (t) => {
  const { call, engine } = await fixture(t);
  const initial = await call('/run', 'POST', { revision: 0 });
  const id = initial.value.report.runId;
  writeFileSync(engine, "import sys\nprint('not json')\nsys.exit(2)\n");
  assert.equal((await call('/run', 'POST', { revision: 0 })).status, 500);
  assert.equal((await call('/result')).value.report.runId, id);
  writeFileSync(engine, "print('{\"status\":\"ok\",\"factors\":[],\"decisions\":[],\"simulation\":{}}')\nraise SystemExit(1)\n");
  assert.equal((await call('/run', 'POST', { revision: 0 })).status, 500);
  writeFileSync(engine, "print('{\"status\":\"ok\",\"factors\":[],\"decisions\":[],\"simulation\":{}}')\n");
  assert.equal((await call('/run', 'POST', { revision: 0 })).status, 500);
  assert.equal((await call('/result')).value.report.runId, id);
});

test('status snapshot cannot make the activity service read files outside project outputs', async (t) => {
  const { call, runtime, root } = await fixture(t);
  writeFileSync(join(root, 'private.csv'), 'not market data');
  writeFileSync(join(runtime, 'status.json'), JSON.stringify({ last_success: { snapshot: join(root, 'private.csv') } }));
  assert.equal((await call('/run', 'POST', { revision: 0 })).status, 400);
});
