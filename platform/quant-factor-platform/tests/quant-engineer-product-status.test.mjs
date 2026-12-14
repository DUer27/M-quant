import test from 'node:test';
import assert from 'node:assert/strict';
import { assessStrategyProduct } from '../assets/quant-engineer-product-status.js';
import { makeProductResult } from './fixtures/quant-engineer-product-fixture.mjs';

const complete = () => ({ id: 'product_test', name: '测试组合', definition: structuredClone(makeProductResult().strategy_products[0]) });

test('完整组合定义通过结构检查，不将结构检查当作交易回测', () => {
  assert.deepEqual(assessStrategyProduct(complete()), { complete: true, label: '组合已完成', issues: [] });
});

test('线上同形的已发布骨架保留缺项说明，缺少assembly不会抛出异常', () => {
  const product = {
    id: 'product_direct_legacy', status: 'published', poolEntry: { id: 'old_pool_entry' },
    definition: { name: '行业中性与滚动因子敞口控制的指数增强骨架', implementation: { code: 'def solve_exposure_skeleton():\n    pass\n' } },
  };
  const assessment = assessStrategyProduct(product);
  assert.equal(assessment.complete, false);
  assert.ok(assessment.issues.some(issue => issue.field === 'assembly'));
  assert.ok(assessment.issues.some(issue => issue.field === 'kind'));
  assert.equal(product.status, 'published');
  assert.equal(product.poolEntry.id, 'old_pool_entry');
  assert.equal(product.definition.assembly, undefined);
});

test('完成标签不能掩盖缺少骨架、绑定和实现代码', () => {
  const product = complete();
  delete product.definition.assembly.skeleton;
  delete product.definition.assembly.factor_bindings;
  delete product.definition.implementation;
  const assessment = assessStrategyProduct(product);
  assert.equal(assessment.complete, false);
  for (const field of ['assembly.skeleton.id', 'assembly.skeleton.version', 'assembly.factor_bindings', 'implementation.code']) {
    assert.ok(assessment.issues.some(issue => issue.field === field), field);
  }
});

test('空记录和异常字段逐条判定不完整，不影响其他完整记录', () => {
  for (const product of [null, undefined, [], 1, { id: 'missing' }, { id: 'bad', definition: [] }]) {
    assert.equal(assessStrategyProduct(product).complete, false);
  }
  const records = [null, { id: 'missing' }, complete()];
  assert.equal(records.filter(row => assessStrategyProduct(row).complete).length, 1);
});

test('因子编号重复、权重缺失或无效时给出对应缺项', () => {
  for (const weight of [undefined, null, '0.5', 0, NaN, Infinity]) {
    const product = complete();
    product.definition.assembly.factor_bindings[0].weight = weight;
    assert.ok(assessStrategyProduct(product).issues.some(issue => issue.field === 'assembly.factor_bindings.0.weight'));
  }
  const product = complete();
  product.definition.assembly.factor_bindings[1].factor_id = product.definition.assembly.factor_bindings[0].factor_id;
  assert.ok(assessStrategyProduct(product).issues.some(issue => issue.field === 'assembly.factor_bindings.1.factor_id'));
});

test('待确定的规则保留为待补齐，不根据非空文本误判为完成', () => {
  const product = complete();
  product.definition.rebalance = '待确定调仓周期';
  product.definition.ranking = '待补充排序逻辑';
  assert.deepEqual(assessStrategyProduct(product).issues.map(issue => issue.field), ['ranking', 'rebalance']);
});

test('新旧成品可同时展示，Python 记录不读取组合骨架，入池按钮需要用户操作', async t => {
  const { pythonProduct, unequalCode } = await import('./fixtures/python-strategy-fixture.mjs');
  const python = {id:'python_record', name:'Python <验证>', definition:pythonProduct(unequalCode)};
  const products = [python, complete()];
  const selectors = new Map(['#quant-engineer-view', '#quant-engineer-products', '#quant-engineer-complete-strategy-library',
    '#quant-engineer-add-to-pool', '#quant-engineer-pool-status'].map(id => [id, {}]));
  const listeners = new Map(), calls = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { delete globalThis.window; delete globalThis.document; globalThis.fetch = originalFetch; });
  globalThis.window = {addEventListener: (event, cb) => listeners.set(event, cb)};
  globalThis.document = {querySelector: sel => selectors.get(sel), addEventListener() {}};
  globalThis.fetch = async (path, options) => {
    calls.push(options.method || 'GET');
    return {ok:true, json: async () => path.endsWith('strategy-products') ? products : {strategyProducts:[python]}};
  };
  await import('../assets/quant-engineer-product-pool.js');
  await listeners.get('quant-engineer:analysis-saved')({detail:{analysisId:'test_analysis'}});
  for (const id of ['#quant-engineer-products', '#quant-engineer-complete-strategy-library']) {
    const html = selectors.get(id).innerHTML;
    assert.match(html, /handle_data/);
    assert.match(html, /Python &lt;验证&gt;/);
    assert.match(html, /data-product-publish="python_record"/);
    assert.match(html, /data-product-publish="product_test"/);
  }
  assert.equal(selectors.get('#quant-engineer-add-to-pool').disabled, false);
  assert.ok(calls.every(method => method === 'GET'));
});
