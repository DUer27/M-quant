import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGeneratorFixture } from './fixtures/quant-engineer-generator-fixture.mjs';
import { pythonProduct, unequalCode, pythonInput, pythonSnapshot } from './fixtures/python-strategy-fixture.mjs';
import { makeProductResult } from './fixtures/quant-engineer-product-fixture.mjs';
import { assessStrategyProduct } from '../assets/quant-engineer-product-status.js';
import { publishedPythonStrategy } from '../backtest/python-contract.mjs';
import { runPythonBacktest } from '../backtest/python-engine.mjs';
import { createPythonSession } from '../backtest/python-runtime/session.mjs';
import { validatePythonSnapshot } from '../backtest/python-data.mjs';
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

test('默认生成的 Python 成品经实际规范化、保存、人工确认和发布，使用真实解释器和合成行情回测', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mquant-generation-chain-'));
  const database = createQuantEngineerDb({ platformRoot: root });
  t.after(() => { database.close(); rmSync(root, { recursive: true, force: true }); });
  const generator = createGeneratorFixture();
  const normalized = await generator.analyze(payload);
  assert.equal(generator.requests.length, 1);
  assert.match(generator.requests[0].body.messages[0].content, /strategy_products/);
  assert.match(generator.requests[0].body.messages[0].content, /mquant\.python-strategy\.v1/);
  assert.doesNotMatch(generator.requests[0].body.messages[0].content, /assembled-daily-rank|build_strategy_signals|awaiting_backtest_adapter/);
  assert.equal(JSON.parse(generator.requests[0].body.messages[1].content).options.productKind, 'python_strategy');
  assert.deepEqual(normalized.handoff.required_methods, ['handle_data']);
  assert.equal(normalized.strategy.implementation.function_name, 'handle_data');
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
  assert.equal(published.kind, 'python_strategy');
  assert.equal(assessStrategyProduct(product).complete, true);
  assert.equal(publishedPythonStrategy(published).sourceSha256, product.definition.sourceSha256);
  await publishApi({method:'GET'}, {}, '/quant-engineer-api/strategy-pool-contract');
  assert.equal(sent.data.inputKind, 'python_strategy');
  assert.ok(sent.data.inputKinds.includes('assembled_strategy'));
  // 只在测试中允许受信任的固定样例进入本机解释器。
  const report = await runPythonBacktest({
    definition: published, input: pythonInput, identity: {runId: 'generated-test'},
    runtimeFactory: options => createPythonSession({...options, mode:'trusted-process', allowTrustedProcess:true}),
    openDataset: async (_, config) => ({...await validatePythonSnapshot(pythonSnapshot(), config), snapshotId:'fixture', close() {}}),
  });
  assert.equal(report.fills.length, 2);
  const definitions = () => [{ id: 'existing_strategy', name: '已有策略' }, ...database.listPoolStrategies()];
  const backtestApi = createStrategyBacktestService({ projectRoot: root, getDefinitions: definitions, sendJson, readJsonBody });
  await backtestApi({ method: 'GET', headers: {} }, {}, '/strategy-backtest-api/strategies');
  assert.equal(sent.data.strategies.filter(strategy => strategy.id === published.id).length, 1);
  assert.equal(sent.data.strategies.find(strategy => strategy.id === published.id).canRunBacktest, true);
  await backtestApi({ method: 'GET', headers: {} }, {}, '/strategy-backtest-api/database');
  assert.equal(sent.data.strategyPool.find(strategy => strategy.id === published.id).runs, 0);
  await publishApi({ method: 'POST', headers: {} }, {}, `/quant-engineer-api/strategy-products/${product.id}/publish`);
  assert.equal(sent.status, 200);
  assert.equal(database.listPoolStrategies().length, 1);
});

test('模型误发旧成品时仅修复一次，Responses 与 Chat 采用相同的 Python 协议', async () => {
  const legacy = makeProductResult();
  const fixed = pythonProduct(unequalCode, legacy.strategy.id);
  const generator = createGeneratorFixture({protocol: 'responses', replies: [legacy, {strategy_products:[fixed]}]});
  const result = await generator.analyze(payload);
  assert.equal(generator.requests.length, 2);
  for (const req of generator.requests) {
    assert.match(req.body.input[0].content[0].text, /mquant\.python-strategy\.v1/);
    assert.doesNotMatch(req.body.input[0].content[0].text, /assembled-daily-rank/);
  }
  assert.deepEqual(result.strategy_products, [fixed]);
  assert.equal(result.handoff.status, 'python_runtime_required');
});

test('缺少 Python 入口、语法错误、未知字段及不支持的能力不会成为成品', async () => {
  const broken = [
    pythonProduct('def build_strategy_signals(context):\n    return {}', 'old'),
    pythonProduct('def handle_data(context, data):\n    return (', 'syntax'),
    pythonProduct('def handle_data(context, data):\n    pass', 'empty'),
    { ...pythonProduct(unequalCode, 'field'), assembly: {} },
    { ...pythonProduct(unequalCode, 'cap'), requirements:{ capabilities:['run_daily'] } },
  ];
  const generator = createGeneratorFixture({ reply: {...makeProductResult(), strategy_products:broken} });
  const result = await generator.analyze(payload);
  assert.equal(generator.requests.length, 2);
  assert.deepEqual(result.strategy_products, []);
  assert.equal(result.factors.length, 2);
  assert.equal(result.handoff.status, 'blocked');
  assert.equal(result.strategy.executable_status, 'blocked');
  for (const reason of ['handle_data', '语法错误', '缺少交易逻辑', 'assembly', 'run_daily']) {
    assert.ok(result.validation.some(line => line.includes(reason)), reason);
  }
});

test('多成品修复保留已通过的源码，语法检查不加载或执行它', async () => {
  const good = pythonProduct('raise RuntimeError("must not execute")\n' + unequalCode, 'original');
  const broken = pythonProduct('def handle_data(context):\n    return 1', 'bad');
  const reply = {strategy_products:[good, broken]};
  const generator = createGeneratorFixture({replies:[reply, {strategy_products:[broken]}]});
  const result = await generator.analyze(payload);
  assert.deepEqual(result.strategy_products, [good]);
  assert.equal(generator.requests.length, 2);
  assert.deepEqual(JSON.parse(generator.requests[1].body.messages[1].content).acceptedIds, ['original']);
  assert.ok(result.validation.some(line => line.includes('bad')));
});

test('只生成因子保留研究资料，忽略模型额外返回的成品', async () => {
  const generator = createGeneratorFixture();
  const result = await generator.analyze({...payload, options:{goal:'factor_only'}});
  assert.equal(generator.requests.length, 1);
  assert.equal(result.factors.length, 2);
  assert.deepEqual(result.strategy_products, []);
  assert.equal(result.handoff.status, 'factor_only');
});

test('仅提供策略源码包也能保存，不强制使用旧组合骨架或固定因子', async () => {
  const product = pythonProduct(unequalCode);
  const generator = createGeneratorFixture({reply:{strategy_products:[product]}});
  const result = await generator.analyze(payload);
  assert.equal(generator.requests.length, 1);
  assert.deepEqual(result.strategy_products, [product]);
  assert.equal(assessStrategyProduct({id:'new', definition:product}).complete, true);
  assert.equal(assessStrategyProduct({id:'bad', definition:{...product, contractVersion:'unsupported'}}).complete, false);
});
