import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGeneratorFixture } from './fixtures/quant-engineer-generator-fixture.mjs';
import { createQuantEngineerDb } from '../quant-engineer-db.mjs';
import { createQuantEngineerPoolApi } from '../quant-engineer-pool-api.mjs';
import { createStrategyBacktestService } from '../backtest/service.mjs';

const payload = { material: '仅用于模拟响应的代码交接测试，不代表实际模型生成或投资策略。', options: { goal: 'factor_then_strategy', horizon: '日频' } };

test('实际生成函数未配置时返回503，不调用外部模型', async () => {
  const generator = createGeneratorFixture({ configured: false });
  await assert.rejects(generator.analyze(payload), error => error.status === 503);
  assert.equal(generator.requests.length, 0);
});

test('真实生成函数的网络故障返回502，不误报重复分析', async () => {
  const generator = createGeneratorFixture({ transportError: Error('fixture_network_unavailable') });
  await assert.rejects(generator.analyze(payload), error => error.status === 502 && error.code !== 'DUPLICATE_ANALYSIS' && error.message === 'fixture_network_unavailable');
  assert.equal(generator.requests.length, 1);
});

test('模型HTTP错误保持错误状态，已识别的重复结果返回标记而不重复请求', async () => {
  const unavailable = createGeneratorFixture({ providerStatus: 503 });
  await assert.rejects(unavailable.analyze(payload), error => error.status === 502 && error.message === 'fixture_provider_failure');
  const duplicate = createGeneratorFixture({ duplicate: true });
  const result = await duplicate.analyze(payload);
  assert.equal(result.duplicate, true);
  assert.equal(duplicate.requests.length, 1);
});

test('模拟模型响应经实际规范化后，代码、权重和骨架版本可完整保存并发布到既有回测策略池', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mquant-generation-chain-'));
  const database = createQuantEngineerDb({ platformRoot: root });
  t.after(() => { database.close(); rmSync(root, { recursive: true, force: true }); });
  const generator = createGeneratorFixture();
  const normalized = await generator.analyze(payload);
  assert.equal(generator.requests.length, 1);
  assert.match(generator.requests[0].body.messages[0].content, /strategy_products/);
  assert.deepEqual(normalized.strategy_products, generator.controls.reply.strategy_products);
  const analysis = database.saveAnalysis({ material: payload.material, result: normalized });
  assert.deepEqual(analysis.productIssues, []);
  assert.equal(analysis.strategyProducts.length, 1);
  const product = analysis.strategyProducts[0];
  assert.equal(product.definition.implementation.code, generator.controls.reply.strategy_products[0].implementation.code);
  assert.equal(database.listPoolStrategies().length, 0);
  let sent;
  const sendJson = (_res, data, status = 200) => { sent = { data, status }; };
  const readJsonBody = async () => ({ confirmed: true });
  const publishApi = createQuantEngineerPoolApi({ database, sendJson, readJsonBody });
  await publishApi({ method: 'POST', headers: {} }, {}, `/quant-engineer-api/strategy-products/${product.id}/publish`);
  assert.equal(sent.status, 201);
  const published = sent.data.strategy;
  assert.equal(published.strategyDefinition.implementation.code, product.definition.implementation.code);
  assert.deepEqual(published.factorBindings, product.definition.assembly.factor_bindings);
  const definitions = () => [{ id: 'existing_strategy', name: '已有策略' }, ...database.listPoolStrategies()];
  const backtestApi = createStrategyBacktestService({ projectRoot: root, getDefinitions: definitions, sendJson, readJsonBody });
  await backtestApi({ method: 'GET', headers: {} }, {}, '/strategy-backtest-api/strategies');
  assert.equal(sent.data.strategies.filter(strategy => strategy.id === published.id).length, 1);
  assert.equal(sent.data.strategies.find(strategy => strategy.id === published.id).canRunBacktest, false);
  await backtestApi({ method: 'GET', headers: {} }, {}, '/strategy-backtest-api/database');
  assert.equal(sent.data.strategyPool.find(strategy => strategy.id === published.id).runs, 0);
  await publishApi({ method: 'POST', headers: {} }, {}, `/quant-engineer-api/strategy-products/${product.id}/publish`);
  assert.equal(sent.status, 200);
  assert.equal(database.listPoolStrategies().length, 1);
});
