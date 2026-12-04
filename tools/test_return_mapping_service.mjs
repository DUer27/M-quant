import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, validateConfig, projectCappedSimplex, optimizePortfolio, createReturnMappingService } from '../platform/quant-factor-platform/return-mapping-service.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

async function selectedFixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'mapping-source-test-'));
  mkdirSync(join(folder, 'tools'));
  const source = join(folder, 'selected.csv'); writeFileSync(source, 'source A');
  const legacyDir = join(folder, 'outputs/sources/akshare/raw/a_share_daily'); mkdirSync(legacyDir, { recursive: true });
  const legacy = join(legacyDir, '000001.csv'); writeFileSync(legacy, 'old cached data');
  const manifest = { snapshotId: 'md_12345678-1234-4123-8123-123456789012', scope: 'return-mapping', source: 'sina', dataPath: 'daily.csv' };
  const engine = join(folder, 'tools/factor_return_mapping.py');
  writeFileSync(engine, `import json,sys,time,pathlib
x=json.load(sys.stdin)
pathlib.Path(x['projectRoot'],'last-input.json').write_text(json.dumps(x))
pathlib.Path(x['projectRoot'],'started').write_text('started')
time.sleep(.12)
print(json.dumps({'status':'ok','data':{'codes':['000001'],'source':x.get('marketData',{}).get('source','legacy')},'predictions':[],'backtest':{'observations':[]}}))
`);
  const researchData = {
    resolveInput(scope, ref) {
      if (!ref || ref.snapshotId !== manifest.snapshotId || ref.source !== manifest.source || scope !== manifest.scope) throw Object.assign(Error('所选行情快照无效'), { status: 400 });
      if (existsSync(join(folder, 'pool-changed'))) throw Object.assign(Error('股票池已变化'), { status: 422 });
      return manifest;
    },
    signature() { return createHash('sha256').update(readFileSync(source)).digest('hex'); },
  };
  const sendJson = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  const handler = createReturnMappingService({ root: folder, projectRoot: folder, pythonExecutable: process.env.PYTHON || 'python3', sendJson, researchData });
  const server = createServer(async (req, res) => { if (!await handler(req, res, new URL(req.url, 'http://localhost').pathname)) sendJson(res, {}, 404); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(folder, { recursive: true, force: true }); });
  const call = async (path, method = 'GET', payload) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/return-mapping-api${path}`, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' } }) });
    return { status: response.status, value: await response.json() };
  };
  return { call, manifest, folder, source, legacy };
}

test('selected mapping snapshot is forwarded and keeps its provenance across expected returns and attribution', async t => {
  const { call, manifest, folder, source, legacy } = await selectedFixture(t);
  const result = await call('/fit', 'POST', { marketData: { snapshotId: manifest.snapshotId, source: 'sina' } });
  assert.equal(result.status, 200);
  assert.equal(result.value.data.source, 'sina');
  assert.deepEqual(result.value.marketData, manifest);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'last-input.json'))).marketData, manifest);
  appendFileSync(legacy, 'unrelated cache update');
  assert.equal((await call('/result')).value.stale, false);
  const expected = (await call(`/expected-returns?modelId=${result.value.modelId}`)).value;
  assert.deepEqual(expected.marketData, manifest);
  const attribution = (await call('/attribution', 'POST', { modelId: result.value.modelId })).value;
  assert.deepEqual(attribution.marketData, manifest);
  appendFileSync(source, 'tampered');
  assert.equal((await call(`/expected-returns?modelId=${result.value.modelId}`)).status, 409);
});

test('explicit invalid mapping snapshot never falls back or replaces a previous valid report', async t => {
  const { call, manifest } = await selectedFixture(t);
  const original = (await call('/fit', 'POST', {})).value.modelId;
  for (const marketData of [null, {}, { snapshotId: manifest.snapshotId, source: 'eastmoney' }]) {
    assert.equal((await call('/fit', 'POST', { marketData })).status, 400);
    assert.equal((await call('/result')).value.modelId, original);
  }
});

test('mapping snapshot tampered during fit cannot publish mixed-input model', async t => {
  const { call, manifest, source, folder } = await selectedFixture(t);
  const result = call('/fit', 'POST', { marketData: { snapshotId: manifest.snapshotId, source: 'sina' } });
  for (let i = 0; i < 100 && !existsSync(join(folder, 'started')); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(existsSync(join(folder, 'started')));
  appendFileSync(source, 'changed during fit');
  assert.equal((await result).status, 409);
  assert.equal((await call('/result')).value.status, 'needs_run');
});

test('mapping rechecks the current pool and saved config before publishing a selected-data fit', async t => {
  for (const kind of ['pool', 'config']) {
    const { call, manifest, folder } = await selectedFixture(t);
    const run = call('/fit', 'POST', { marketData: { snapshotId: manifest.snapshotId, source: 'sina' } });
    for (let i = 0; i < 100 && !existsSync(join(folder, 'started')); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(existsSync(join(folder, 'started')));
    if (kind === 'pool') writeFileSync(join(folder, 'pool-changed'), 'changed');
    else {
      const config = validateConfig({ horizon: 10, nwLags: 9 });
      mkdirSync(join(folder, 'data/return-mapping'), { recursive: true });
      writeFileSync(join(folder, 'data/return-mapping/config.json'), JSON.stringify({ config, revision: 1, configHash: 'changed' }));
    }
    assert.equal((await run).status, 409, kind);
    assert.equal((await call('/result')).value.status, 'needs_run');
  }
});

test('configuration refuses overlapping returns with insufficient HAC lags', () => {
  assert.throws(() => validateConfig({ horizon: 10, nwLags: 4 }), /至少/);
  assert.equal(validateConfig({ horizon: 10, nwLags: 9 }).nwLags, 9);
});
test('configuration rejects infeasible allocation and duplicate factors', () => {
  assert.throws(() => validateConfig({ portfolio: { topN: 5, maxWeight: 0.1 } }), /无法/);
  assert.throws(() => validateConfig({ factors: [DEFAULT_CONFIG.factors[0], DEFAULT_CONFIG.factors[0]] }), /重复/);
  assert.throws(() => validateConfig({ factors: DEFAULT_CONFIG.factors.map((f) => ({ ...f, enabled: false })) }), /至少/);
});
test('configuration refuses invalid dates and ambiguous directions', () => {
  assert.throws(() => validateConfig({ trainEnd: '2026-01-01', asOf: '2026-01-01' }), /必须早于/);
  assert.throws(() => validateConfig({ asOf: '2026-02-30' }), /日期/);
  assert.throws(() => validateConfig({ factors: [{ ...DEFAULT_CONFIG.factors[0], direction: 0 }] }), /方向/);
});
test('capped simplex projection preserves both the budget and concentration constraint', () => {
  const w = projectCappedSimplex([10, -2, 0.5, 0.2], 0.4);
  assert.ok(Math.abs(w.reduce((s, v) => s + v, 0) - 1) < 1e-10);
  assert.ok(w.every((v) => v >= 0 && v <= 0.4 + 1e-12));
  assert.ok(Math.abs(w[0] - 0.4) < 1e-10);
  assert.throws(() => projectCappedSimplex([0, 0], 0.4), /无法/);
});
function example() {
  return { modelId: 'test', configHash: 'frozen', config: { ...DEFAULT_CONFIG, portfolio: { ...DEFAULT_CONFIG.portfolio, topN: 2, maxWeight: 1, riskAversion: 1 } },
    predictions: [{ code: 'a', expectedReturn: 0.02 }, { code: 'b', expectedReturn: 0.01 }], risk: { codes: ['a', 'b'], covariance: [[0.04, 0], [0, 0.04]], horizon: 5 } };
}
test('optimizer matches the analytic two-asset solution and decomposes expected return', () => {
  const result = optimizePortfolio(example());
  const weights = new Map(result.weights.map((r) => [r.code, r.weight]));
  assert.ok(Math.abs(weights.get('a') - 0.625) < 1e-8);
  assert.ok(Math.abs(weights.get('b') - 0.375) < 1e-8);
  assert.ok(Math.abs(result.expectedReturn - result.weights.reduce((s, r) => s + r.contribution, 0)) < 1e-12);
});
test('optimizer respects a binding concentration cap', () => {
  const report = example(); report.config.portfolio.maxWeight = 0.55;
  const result = optimizePortfolio(report);
  assert.ok(Math.abs(result.weights[0].weight - 0.55) < 1e-8);
});
test('optimizer never silently replaces missing covariance with zero', () => {
  const report = example(); report.risk.covariance[0][1] = null;
  assert.throws(() => optimizePortfolio(report), /缺失/);
});

test('HTTP API serializes fits, preserves snapshots, and refuses stale parameters', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'return-mapping-test-'));
  const engine = join(folder, 'tools', 'factor_return_mapping.py');
  mkdirSync(join(folder, 'tools'));
  writeFileSync(engine, 'import sys,json,time\njson.load(sys.stdin)\ntime.sleep(.2)\nprint(json.dumps({"status":"ok","predictions":[],"backtest":{"observations":[]}}))\n');
  const sendJson = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  const handler = createReturnMappingService({ root: folder, projectRoot: folder, pythonExecutable: process.env.PYTHON || 'python3', sendJson });
  const server = createServer(async (req, res) => { if (!await handler(req, res, new URL(req.url, 'http://localhost').pathname)) sendJson(res, {}, 404); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/return-mapping-api`;
  const call = async (path, method = 'GET', value) => {
    const response = await fetch(`${endpoint}${path}`, { method, ...(value === undefined ? {} : { body: JSON.stringify(value), headers: { 'Content-Type': 'application/json' } }) });
    return { status: response.status, value: await response.json() };
  };
  try {
    const responses = await Promise.all([call('/fit', 'POST', {}), call('/fit', 'POST', {})]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
    const model = responses.find((r) => r.status === 200).value;
    const current = await call('/result'); assert.equal(current.value.stale, false);
    const before = await call('/config');
    const config = { ...before.value.config, local: { bandwidth: 0.9 } };
    assert.equal((await call('/config', 'PUT', { config, revision: 999 })).status, 409);
    assert.equal((await call('/config', 'PUT', { config, revision: before.value.revision })).status, 200);
    assert.equal((await call('/result')).value.stale, true);
    assert.equal((await call(`/expected-returns?modelId=${model.modelId}`)).status, 409);
    assert.equal((await call('/portfolio', 'POST', { modelId: model.modelId, configHash: model.configHash })).status, 409);
    appendFileSync(engine, '# changed implementation\n');
    assert.ok((await call('/result')).value.staleReasons.some((reason) => reason.includes('引擎')));
    assert.equal((await call('/attribution', 'POST', { modelId: model.modelId, configHash: 'other-model' })).status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve)); rmSync(folder, { recursive: true, force: true });
  }
});
