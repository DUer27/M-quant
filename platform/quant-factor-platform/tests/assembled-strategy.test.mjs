import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { buildCompletedStrategyProducts } from '../quant-engineer-product.mjs';
import { createQuantEngineerDb } from '../quant-engineer-db.mjs';
import { createQuantEngineerPoolApi } from '../quant-engineer-pool-api.mjs';
import { createProjectStrategyCatalog } from '../backtest/strategy-catalog.mjs';
import { createProjectStrategyAdapter, describeProjectAdapter } from '../backtest/adapters/index.mjs';
import { compileAssembledStrategy, assessAssembledExecution } from '../backtest/assembled-contract.mjs';
import { makeAssembledResult, makeSignalFixture } from './fixtures/assembled-strategy-fixture.mjs';
import { makeProductResult } from './fixtures/quant-engineer-product-fixture.mjs';
import { createGeneratorFixture } from './fixtures/quant-engineer-generator-fixture.mjs';

const definition = () => buildCompletedStrategyProducts(makeAssembledResult()).accepted[0].definition;
const period = { start: '2026-11-02', end: '2026-11-27' };
function signals(product = definition()) {
  const fixture = makeSignalFixture(); let calls = 0;
  const adapter = createProjectStrategyAdapter(product.id, { strategyDefinition: product, period, dataAccess: { async getFactorsAsOf(query) { calls++; assert.deepEqual(query.requiredFactors, ['trend_alignment', 'volume_price_confirmation', 'crowding_risk']); return fixture.snapshot; } } });
  adapter.initialize({ dataSnapshotId: fixture.snapshot.dataSnapshotId });
  return { ...fixture, adapter, calls: () => calls };
}

test('首版登记配置可编译、冻结及稳定哈希；不修改素材或自动归一化权重', () => {
  const product = definition(), original = structuredClone(product), compiled = compileAssembledStrategy(product);
  assert.deepEqual(product, original); assert.equal(Object.isFrozen(product.execution), false);
  assert.equal(Object.isFrozen(compiled.execution.portfolio), true);
  assert.match(compiled.configHash, /^[a-f0-9]{64}$/);
  const reordered = Object.fromEntries(Object.entries(product).reverse());
  reordered.execution = Object.fromEntries(Object.entries(product.execution).reverse());
  assert.equal(compileAssembledStrategy(reordered).configHash, compiled.configHash);
  const changed = structuredClone(product); changed.assembly.factor_bindings[0].weight = 7; changed.factors[0].weight = 7;
  assert.equal(compileAssembledStrategy(changed).factors[0].weight, 7);
  assert.notEqual(compileAssembledStrategy(changed).configHash, compiled.configHash);
  assert.equal(assessAssembledExecution(product).canRunBacktest, false);
});

const invalidCases = [
  ['缺少执行配置', p => { delete p.execution; }],
  ['未知执行字段', p => { p.execution.uncheckedRule = true; }],
  ['未知契约版本', p => { p.execution.contractVersion = 'v999'; }],
  ['未登记骨架', p => { p.assembly.skeleton.id = 'unknown'; }],
  ['骨架版本错配', p => { p.skeletonDefinition.version = '2'; }],
  ['缺少冻结骨架', p => { delete p.skeletonDefinition; }],
  ['分钟骨架', p => { p.execution.frequency = '10m'; }],
  ['其他公式来源', p => { p.execution.factorVariant = 'yiwan'; }],
  ['公式SHA不符', p => { p.execution.factorFormulaSha256 = 'a'.repeat(64); }],
  ['最新成分回灌', p => { p.execution.universe.membership = 'current'; }],
  ['不支持股票池', p => { p.execution.universe.id = 'all_a'; }],
  ['上市日过滤被替换', p => { p.execution.universe.minListedTradingDays = 252; }],
  ['未定义标准化', p => { delete p.execution.normalization; }],
  ['隐含缺失补零', p => { p.execution.missingDataPolicy = 'fill_zero'; }],
  ['不支持组合方法', p => { p.assembly.combination_method = 'custom_code'; }],
  ['零权重', p => { p.assembly.factor_bindings[0].weight = 0; }],
  ['无限权重', p => { p.assembly.factor_bindings[0].weight = Infinity; }],
  ['重复因子映射', p => { p.execution.factorInputs[1].sourceFactor = 'trend_alignment'; }],
  ['未来收益因子', p => { p.execution.factorInputs[1].sourceFactor = 'future_return'; }],
  ['因子方向缺失', p => { delete p.execution.factorInputs[0].direction; }],
  ['同名不同原公式', p => { p.factors[0].formula = 'close / open'; }],
  ['缺少因子定义', p => { p.factors.pop(); }],
  ['过滤引用未绑定因子', p => { p.execution.filters[0].factorId = 'unknown'; }],
  ['未声明过滤策略', p => { delete p.execution.filters; }],
  ['仓位规则缺失', p => { delete p.execution.portfolio.maxSingleWeight; }],
  ['超额仓位', p => { p.execution.portfolio.targetExposure = 1.1; }],
  ['选股突破持仓上限', p => { p.execution.portfolio.selectionCount = 3; }],
  ['未支持退出规则', p => { p.execution.exit.type = 'trailing_stop'; }],
  ['当日成交', p => { p.execution.timing.fillTime = 'same_close'; }],
  ['缺少T+1规则', p => { delete p.execution.timing.settlement; }],
];
for (const [name, mutate] of invalidCases) test('配置阻断：' + name, () => {
  const product = definition(); mutate(product);
  assert.throws(() => compileAssembledStrategy(product), error => error.code === 'ASSEMBLED_CONFIG_BLOCKED');
  const result = assessAssembledExecution(product);
  assert.equal(result.configReady, false); assert.equal(result.localAdapterReady, false); assert.equal(result.canRunBacktest, false); assert.ok(result.issues[0].message);
});

test('适配器实际过滤、平均秩、反向计分、TopN及退出意图；不产生订单或收益', async () => {
  const f = signals(), original = structuredClone(f.snapshot), result = await f.adapter.onBar(f.context);
  assert.deepEqual(result.rankedCandidates.map(row => row.code), ['000001', '000002', '000003']);
  for (const [index, expected] of [.8, .7, .4].entries()) assert.ok(Math.abs(result.rankedCandidates[index].score - expected) < 1e-12);
  assert.deepEqual(result.rebalanceSignals.selectedCodes, ['000001', '000002']);
  assert.deepEqual(result.rebalanceSignals.exitCodes, ['000004', '000005']);
  assert.equal(result.rebalanceSignals.portfolioParameters.targetExposure, .8);
  assert.equal(result.rankedCandidates[0].contributions[2].direction, 'lower_is_better');
  assert.ok(Math.abs(result.rankedCandidates[0].contributions[2].directedRank - 1/3) < 1e-12);
  for (const field of ['targetWeights', 'orders', 'fills', 'dailyNav']) assert.equal(result[field], null);
  assert.deepEqual(f.snapshot, original); assert.ok(Object.isFrozen(result.rankedCandidates));
});

test('权重变化实际改变入选股票；原始有符号权重和显式方向分别生效', async () => {
  const product = definition(); product.assembly.factor_bindings[0].weight = .1; product.factors[0].weight = .1;
  product.assembly.factor_bindings[1].weight = .8; product.factors[1].weight = .8;
  const f = signals(product), changed = await f.adapter.onBar(f.context);
  assert.deepEqual(changed.rebalanceSignals.selectedCodes, ['000002', '000003']);
  const original = signals(); assert.notEqual(changed.configHash, (await original.adapter.onBar(original.context)).configHash);
  product.assembly.factor_bindings[0].weight = -.9; product.factors[0].weight = -.9;
  const negative = signals(product); assert.equal((await negative.adapter.onBar(negative.context)).rankedCandidates[0].code, '000003');
});

test('两个已登记因子也可装配，未绑定研究因子不参与计算或补值', async () => {
  const product = definition(); product.assembly.factor_bindings.pop(); product.execution.factorInputs.pop(); product.execution.filters = [];
  const f = makeSignalFixture(); for (const row of f.snapshot.rows) row.values.crowding_risk = null;
  const adapter = createProjectStrategyAdapter(product.id, { strategyDefinition: product, period, dataAccess: { async getFactorsAsOf(query) { assert.deepEqual(query.requiredFactors, ['trend_alignment', 'volume_price_confirmation']); return f.snapshot; } } });
  adapter.initialize({ dataSnapshotId: f.snapshot.dataSnapshotId });
  assert.equal((await adapter.onBar(f.context)).status, 'signals_ready');
});

test('同分代码升序、非调仓日不读数据、空候选产生全部退出意图', async () => {
  const f = signals(); f.context.tradingDayIndex = 1;
  assert.equal((await f.adapter.onBar(f.context)).status, 'not_due'); assert.equal(f.calls(), 0);
  f.context.tradingDayIndex = 5;
  for (const row of f.snapshot.rows) row.values = { trend_alignment: .5, volume_price_confirmation: .5, crowding_risk: .5 };
  f.snapshot.rows.reverse();
  assert.deepEqual((await f.adapter.onBar(f.context)).rebalanceSignals.selectedCodes, ['000001', '000002']);
  for (const row of f.snapshot.rows) row.values.crowding_risk = .9;
  const empty = await f.adapter.onBar(f.context);
  assert.deepEqual(empty.rebalanceSignals.selectedCodes, []); assert.deepEqual(empty.rebalanceSignals.exitCodes, f.context.heldCodes);
});

test('拒绝池外、重复、缺失、过期、未来、公式版本错配和缺值快照', async () => {
  const mutations = [s => { s.rows.pop(); }, s => { s.rows.push(s.rows[0]); }, s => { s.rows[0].code = '999999'; }, s => { s.sourceVersion = 'wrong'; }, s => { s.dataSnapshotId = 'different'; }, s => { s.rows[0].availableAt = '2026-11-03T18:30:00+08:00'; }, s => { s.rows[0].dataAsOf = '2026-10-30T15:00:00+08:00'; }, s => { s.rows[0].values.trend_alignment = null; }, s => { s.rows[0].values.crowding_risk = NaN; }, s => { s.rows[0].values.crowding_risk = 2; }];
  for (const mutate of mutations) { const f = signals(); mutate(f.snapshot); await assert.rejects(f.adapter.onBar(f.context)); }
});

test('拒绝盘中信号、同日执行、错股票池、错区间、未初始化及切换快照', async () => {
  for (const mutate of [c => { c.phase = 'intraday'; }, c => { c.asOf = '2026-11-02T14:00:00+08:00'; }, c => { c.sessionClose = '2026-11-02T10:00:00+08:00'; c.asOf = '2026-11-02T10:01:00+08:00'; }, c => { c.nextSessionOpen = c.asOf; }, c => { c.universe.id = 'all_a'; }, c => { c.universe.dataSnapshotId = 'wrong'; }, c => { c.tradingDayIndex = -.1; }, c => { c.universe.excludeST = false; }, c => { c.heldCodes = '000001'; }]) {
    const f = signals(); mutate(f.context); await assert.rejects(f.adapter.onBar(f.context));
  }
  const p = definition(), dataAccess = { getFactorsAsOf() {} };
  assert.throws(() => createProjectStrategyAdapter(p.id, { strategyDefinition: p, dataAccess, period: { start: '2026-11-31', end: '2026-12-01' } }));
  assert.throws(() => createProjectStrategyAdapter('other_id', { strategyDefinition: p, dataAccess, period }));
  assert.throws(() => createProjectStrategyAdapter(p.id, { strategyDefinition: p, dataAccess, period, config: { portfolio: { selectionCount: 99 } } }));
  const adapter = createProjectStrategyAdapter(p.id, { strategyDefinition: p, dataAccess, period });
  await assert.rejects(adapter.onBar(makeSignalFixture().context));
  adapter.initialize({ dataSnapshotId: 'a' }); assert.throws(() => adapter.initialize({ dataSnapshotId: 'b' }));
});

test('隔离数据库保存、发布、重开和目录保留同一执行配置，历史成品保持待适配', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mquant-assembled-')); let database = createQuantEngineerDb({ platformRoot: root });
  t.after(() => { database.close(); rmSync(root, { recursive: true, force: true }); });
  const analysis = database.saveAnalysis({ result: makeAssembledResult() }), product = analysis.strategyProducts[0];
  assert.equal(product.executionReadiness.configReady, true);
  const published = database.publishStrategyProduct(product.id);
  assert.equal(published.strategy.executionReadiness.localAdapterReady, true);
  assert.equal(published.strategy.canRunBacktest, false);
  const f = makeSignalFixture(), adapter = createProjectStrategyAdapter(published.strategy.id, { strategyDefinition: published.strategy, period, dataAccess: { async getFactorsAsOf() { return f.snapshot; } } });
  adapter.initialize({ dataSnapshotId: f.snapshot.dataSnapshotId });
  assert.deepEqual((await adapter.onBar(f.context)).rebalanceSignals.selectedCodes, ['000001', '000002']);
  database.close(); database = createQuantEngineerDb({ platformRoot: root });
  const restored = database.getStrategyProduct(product.id);
  assert.equal(restored.executionReadiness.configHash, product.executionReadiness.configHash);
  assert.equal(database.publishStrategyProduct(product.id).created, false);
  const catalog = createProjectStrategyCatalog({ projectRoot: root, getDefinitions: () => database.listPoolStrategies() });
  const row = catalog.list().strategies.find(row => row.id === published.strategy.id);
  assert.equal(row.adaptation.localAdapterReady, true); assert.equal(row.canRunBacktest, false); assert.ok(row.requirements.includes('assembled_history_snapshot'));
  assert.equal(row.requirements.includes('strategy_adapter'), false);
  const legacy = database.saveAnalysis({ result: makeProductResult() }).strategyProducts[0];
  assert.equal(legacy.executionReadiness.configReady, false); assert.equal(database.getStrategyProduct(legacy.id).definition.execution, undefined);
  assert.equal(describeProjectAdapter(published.strategy.id, { strategyDefinition: published.strategy }).requiresFinancials, false);
});

test('真实HTTP只读检查暴露支持范围、具体缺项和有效配置，原确认入池接口保持隔离', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mquant-assembled-http-')), database = createQuantEngineerDb({ platformRoot: root });
  const valid = database.saveAnalysis({ result: makeAssembledResult() }).strategyProducts[0], legacy = database.saveAnalysis({ result: makeProductResult() }).strategyProducts[0];
  const sendJson = (res, data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  const handler = createQuantEngineerPoolApi({ database, sendJson, readJsonBody: async () => ({ confirmed: true }) });
  const server = createServer(async (req, res) => { if (!await handler(req, res, new URL(req.url, 'http://localhost').pathname)) sendJson(res, { error: 'not found' }, 404); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); database.close(); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/quant-engineer-api`;
  const contract = await (await fetch(base + '/execution-contract')).json(); assert.equal(contract.factors.length, 3); assert.equal(contract.canRunBacktest, false);
  const checked = await (await fetch(base + `/strategy-products/${valid.id}/execution`)).json(); assert.equal(checked.configReady, true); assert.equal(checked.canRunBacktest, false);
  const blocked = await (await fetch(base + `/strategy-products/${legacy.id}/execution`)).json(); assert.equal(blocked.configReady, false); assert.ok(blocked.issues[0].field);
  assert.equal((await fetch(base + '/strategy-products/missing/execution')).status, 404);
  assert.equal((await fetch(base + `/strategy-products/${valid.id}/execution`, { method: 'POST' })).status, 404);
  assert.equal(database.listPoolStrategies().length, 0);
});

test('真实生成函数携带首版契约并完整保存模型返回执行配置，模拟响应不冒称真实生成', async () => {
  const generator = createGeneratorFixture({ reply: makeAssembledResult() });
  const result = await generator.analyze({ material: '隔离测试材料', options: { goal: 'factor_then_strategy', productKind: 'assembled_strategy' } });
  assert.match(generator.requests[0].body.messages[0].content, /assembled-daily-rank.v1/);
  assert.deepEqual(result.strategy_products[0].execution, makeAssembledResult().strategy_products[0].execution);
  const prepared = buildCompletedStrategyProducts(result);
  assert.equal(prepared.issues.length, 0); assert.equal(assessAssembledExecution(prepared.accepted[0].definition).configReady, true);
});
