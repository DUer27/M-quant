import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { createQuantEngineerDb } from '../quant-engineer-db.mjs';
import { createQuantEngineerPoolApi } from '../quant-engineer-pool-api.mjs';
import { createProjectStrategyCatalog } from '../backtest/strategy-catalog.mjs';
import { createResultsDatabase } from '../backtest/results-database.mjs';
import { createResultsApi } from '../backtest/results-api.mjs';
import { makeProductResult } from './fixtures/quant-engineer-product-fixture.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mquant-product-pool-'));
  const database = createQuantEngineerDb({ platformRoot: root });
  t.after(() => { database.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, database };
}

test('因子和骨架可形成标记基线候选，未经确认不入池且骨架不能直接发布', t => {
  const { database } = fixture(t), result = makeProductResult();
  delete result.strategy_products;
  const analysis = database.saveAnalysis({ result });
  assert.equal(analysis.strategies.length, 1);
  assert.equal(analysis.strategyProducts.length,1);
  assert.equal(analysis.strategyProducts[0].definition.assembly_mode,'server_repaired_model_combination');
  assert.equal(analysis.strategyProducts[0].definition.assembly.combination_method,'model_weighted_combination');
  assert.deepEqual(analysis.strategyProducts[0].definition.assembly.factor_bindings.map(b=>b.weight),[0.6,0.4]);
  assert.match(analysis.productIssues[0].message,/服务器加权组合基线/);
  assert.deepEqual(database.listPoolStrategies(), []);
  assert.throws(() => database.publishStrategyProduct(analysis.strategies[0].id), error => error.status === 404);
});

test('完成组合后独立保存成品；确认发布只入成品，冻结权重、因子和骨架版本', t => {
  const { database } = fixture(t), result = makeProductResult();
  const document = database.saveDocument({ originalName: 'test.txt', contentText: '仅接口测试' });
  const analysis = database.saveAnalysis({ result, documentIds: [document.id] });
  const product = analysis.strategyProducts[0];
  assert.equal(database.listPoolStrategies().length, 0);
  const published = database.publishStrategyProduct(product.id);
  assert.equal(published.created, true);
  assert.equal(published.strategy.kind, 'assembled_strategy');
  assert.notEqual(published.strategy.id, analysis.strategies[0].id);
  assert.deepEqual(published.strategy.factorBindings, result.strategy_products[0].assembly.factor_bindings);
  assert.deepEqual(published.strategy.skeleton, { id: 'test_skeleton', version: '1' });
  assert.equal(published.strategy.factors.length, 2);
  assert.equal(published.strategy.factors[0].weight, 0.6);
  assert.deepEqual(published.strategy.strategyDefinition.skeletonDefinition, result.strategies[0]);
  assert.equal(published.strategy.strategyDefinition.implementation.code, result.strategy_products[0].implementation.code);
  assert.deepEqual(published.strategy.documentIds, [document.id]);
  assert.equal(database.getStrategy(analysis.strategies[0].id).status, 'draft');
  assert.equal(published.strategy.canRunBacktest, false);
  for (const key of ['metrics', 'trades', 'dailyNav']) assert.equal(published.strategy[key], undefined);
});

test('无效原成品保留错误证据，另存已知因子骨架的基线候选且不会自动入池', t => {
  const { database } = fixture(t);
  const mutations = [
    product => { product.assembly.status = 'draft'; },
    product => { product.kind = 'strategy_skeleton'; },
    product => { product.assembly.skeleton.id = 'unknown'; },
    product => { product.assembly.skeleton.version = '2'; },
    product => { product.assembly.factor_bindings.pop(); },
    product => { product.assembly.factor_bindings[1].factor_id = 'f1'; },
    product => { product.assembly.factor_bindings[1].factor_id = 'unknown'; },
    product => { product.assembly.factor_bindings[0].weight = '0.6'; },
    product => { product.assembly.factor_bindings[0].weight = 0; },
    product => { delete product.implementation; },
    product => { delete product.exit_rule; },
  ];
  for (const mutate of mutations) {
    const result = makeProductResult(); mutate(result.strategy_products[0]);
    const analysis = database.saveAnalysis({ result });
    assert.equal(analysis.strategyProducts.length, 1);
    assert.equal(analysis.productIssues.length, 2);
    assert.equal(analysis.result.strategy_products.length, 1);
    const candidate=analysis.strategyProducts[0];
    assert.equal(candidate.productKey,'auto_test_skeleton');
    assert.equal(candidate.definition.assembly_mode,'server_repaired_model_combination');
    assert.deepEqual(candidate.definition.assembly.skeleton,{id:'test_skeleton',version:'1'});
    assert.deepEqual(candidate.definition.assembly.factor_bindings.map(b=>b.factor_id),['f1','f2']);
    assert.ok(candidate.definition.assembly.factor_bindings.every(b=>typeof b.weight==='number'&&b.weight!==0));
    assert.match(analysis.productIssues[1].message,/需继续完成真实数据回测验证/);
  }
  assert.equal(database.listPoolStrategies().length, 0);
});

test('不足两个真实因子时无法生成基线，错误成品继续阻断且不入池',t=>{
  const {database}=fixture(t),result=makeProductResult();result.factors.pop();
  const analysis=database.saveAnalysis({result});
  assert.equal(analysis.strategyProducts.length,0);assert.equal(analysis.productIssues.length,1);
  assert.deepEqual(database.listPoolStrategies(),[]);
});

test('同一骨架产生不同组合成品；只发布指定组合且重复确认幂等', t => {
  const { database } = fixture(t), result = makeProductResult();
  const second = structuredClone(result.strategy_products[0]); second.id = 'second'; second.name = '另一组合'; second.assembly.factor_bindings[0].weight = 0.3;
  result.strategy_products.push(second);
  const analysis = database.saveAnalysis({ result });
  const target = analysis.strategyProducts.find(row => row.productKey === 'second');
  const first = database.publishStrategyProduct(target.id), repeated = database.publishStrategyProduct(target.id);
  assert.equal(first.created, true); assert.equal(repeated.created, false);
  assert.deepEqual(repeated.strategy, first.strategy);
  assert.equal(database.listPoolStrategies().length, 1);
  assert.equal(database.listPoolStrategies()[0].name, '另一组合');
  assert.equal(database.getStrategyProduct(target.id).poolEntry.id, first.strategy.id);
});

test('骨架仍可独立管理，删除工作区骨架不改写已冻结的组合成品', t => {
  const { database } = fixture(t), analysis = database.saveAnalysis({ result: makeProductResult() });
  const product = analysis.strategyProducts[0];
  database.deleteStrategy(analysis.strategies[0].id);
  assert.equal(database.getStrategy(analysis.strategies[0].id), null);
  const published = database.publishStrategyProduct(product.id);
  assert.equal(published.strategy.strategyDefinition.skeletonDefinition.id, 'test_skeleton');
});

test('旧数据库增量迁移与重开保留原骨架、组合成品和入池记录', () => {
  const root = mkdtempSync(join(tmpdir(), 'mquant-product-reopen-'));
  let database = createQuantEngineerDb({ platformRoot: root });
  try {
    const result = makeProductResult(); delete result.strategy_products;
    const legacyAnalysis = database.saveAnalysis({ result }); database.close();
    const legacy = new DatabaseSync(join(root, 'data/quant-engineer/quant-engineer.sqlite'));
    legacy.exec('DROP TABLE strategy_pool_entries; DROP TABLE strategy_products'); legacy.close();
    database = createQuantEngineerDb({ platformRoot: root });
    assert.equal(database.getAnalysis(legacyAnalysis.id).strategies.length, 1);
    const product = database.saveAnalysis({ result: makeProductResult() }).strategyProducts[0];
    const published = database.publishStrategyProduct(product.id); database.close();
    database = createQuantEngineerDb({ platformRoot: root });
    assert.deepEqual(database.listPoolStrategies(), [published.strategy]);
    assert.equal(database.publishStrategyProduct(product.id).created, false);
  } finally { database.close(); rmSync(root, { recursive: true, force: true }); }
});

test('接口不开放骨架发布；拒绝未确认、跨站和覆盖成品内容的提交', async t => {
  const { database } = fixture(t), analysis = database.saveAnalysis({ result: makeProductResult() });
  const product = analysis.strategyProducts[0]; let body, sent;
  const handle = createQuantEngineerPoolApi({ database, sendJson: (_res, data, status = 200) => { sent = { data, status }; }, readJsonBody: async () => body });
  const req = { method: 'POST', headers: { host: 'localhost:5555' } };
  assert.equal(await handle(req, {}, `/quant-engineer-api/strategies/${analysis.strategies[0].id}/publish`), false);
  for (body of [null, [], {}, { confirmed: false }, { confirmed: 'true' }, { confirmed: true, weights: { f1: 1 } }]) {
    await handle(req, {}, `/quant-engineer-api/strategy-products/${product.id}/publish`); assert.equal(sent.status, 400);
  }
  body = { confirmed: true };
  await handle({ ...req, headers: { ...req.headers, origin: 'https://untrusted.invalid' } }, {}, `/quant-engineer-api/strategy-products/${product.id}/publish`); assert.equal(sent.status, 403);
  await handle(req, {}, `/quant-engineer-api/strategy-products/${analysis.strategies[0].id}/publish`); assert.equal(sent.status, 404);
  await handle(req, {}, `/quant-engineer-api/strategy-products/${product.id}/publish`); assert.equal(sent.status, 201);
});

test('真实HTTP并发确认后，研究列表、回测目录与结果对比池只出现同一组合成品', async t => {
  const { root, database } = fixture(t), analysis = database.saveAnalysis({ result: makeProductResult() }), product = analysis.strategyProducts[0];
  const getDefinitions = () => [{ id: 'existing', name: '已有策略' }, ...database.listPoolStrategies()];
  const catalog = createProjectStrategyCatalog({ projectRoot: root, getDefinitions }), results = createResultsDatabase({ projectRoot: root });
  const sendJson = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  const readJsonBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); };
  const publish = createQuantEngineerPoolApi({ database, sendJson, readJsonBody });
  const resultApi = createResultsApi({ database: results, sendJson, readJsonBody, getStrategies: () => catalog.list().strategies });
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (await publish(req, res, pathname) || await resultApi(req, res, pathname)) return;
    if (pathname === '/strategy-api/definitions') return sendJson(res, getDefinitions());
    if (pathname === '/strategy-backtest-api/strategies') return sendJson(res, catalog.list());
    sendJson(res, { error: 'not found' }, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`, get = async route => (await fetch(base + route)).json();
    const post = () => fetch(`${base}/quant-engineer-api/strategy-products/${product.id}/publish`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true }) });
    const responses = await Promise.all([post(), post()]); assert.deepEqual(responses.map(response => response.status).sort(), [200, 201]);
    const published = await responses[0].json(), poolId = published.strategy.id;
    assert.equal((await get('/strategy-api/definitions')).filter(row => row.id === poolId).length, 1);
    const strategies = (await get('/strategy-backtest-api/strategies')).strategies;
    assert.equal(strategies.some(row => row.id === analysis.strategies[0].id), false);
    assert.equal(strategies.find(row => row.id === poolId).canRunBacktest, false);
    assert.equal((await get('/strategy-backtest-api/database')).strategyPool.find(row => row.id === poolId).runs, 0);
  } finally { await new Promise(resolve => server.close(resolve)); results.close(); }
});
