import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { DEFAULT_BACKTEST_CONFIG, FIRST_STRATEGY_SPEC, METRIC_DEFINITIONS } from '../platform/quant-factor-platform/backtest/spec.mjs';
import { validateBacktestConfig, prepareBacktestConfig, createResultContract, shanghaiDate } from '../platform/quant-factor-platform/backtest/contracts.mjs';
import { createStrategyBacktestService } from '../platform/quant-factor-platform/backtest/service.mjs';

const options = { asOfDate: '2026-11-24' };

test('默认配置冻结了信号、成交、历史成分和费用口径', () => {
  const c = validateBacktestConfig({}, options);
  assert.equal(c.frequency, '1d');
  assert.equal(c.execution.signalTime, 'after_close');
  assert.equal(c.execution.fillTime, 'next_open');
  assert.equal(c.universe.membership, 'point_in_time');
  assert.equal(c.costs.stampDutyMode, 'effective_date');
  assert.equal(c.costs.legacyCostPolicy, 'replace_never_add');
  assert.equal(c.strategy.variant, FIRST_STRATEGY_SPEC.variant);
  assert.equal(c.statistics.riskFree.source, 'user_assumption');
  assert.throws(() => { c.costs.commissionRate = 0; }, TypeError);
  assert.equal(DEFAULT_BACKTEST_CONFIG.costs.commissionRate, 0.00025);
});

test('结束日期由交易日历解析，配置阶段不伪造上一交易日', () => {
  const result = createResultContract({}, options);
  assert.equal(result.config.period.end, null);
  assert.equal(result.actualRange, null);
  assert.equal(result.coverage.actualLastTradingDate, null);
  assert.throws(() => validateBacktestConfig({ period: { end: '2026-11-23' } }, options), /end 必须为 null/);
});

test('拒绝无效、倒置及未来日期', () => {
  for (const period of [
    { start: '2008-12-31' }, { start: '2026-02-30' },
    { start: '2026-11-25' }, { endPolicy: 'explicit', end: '2008-01-01' },
    { endPolicy: 'explicit', end: '2026-11-25' }, { endPolicy: 'explicit', end: null },
  ]) assert.throws(() => validateBacktestConfig({ period }, options));
  const c = validateBacktestConfig({ period: { endPolicy: 'explicit', end: '2026-09-11' } }, options);
  assert.equal(c.period.end, '2026-09-11');
});

test('不允许字符串费率、非有限数值和负费用混入配置', () => {
  for (const commissionRate of ['0.00025', NaN, Infinity, -0.01]) {
    assert.throws(() => validateBacktestConfig({ costs: { commissionRate } }, options));
  }
  assert.throws(() => validateBacktestConfig({ costs: { minimumCommission: -1 } }, options));
  assert.throws(() => validateBacktestConfig({ account: { initialCash: 0 } }, options));
});

test('拒绝无法满足仓位约束的组合', () => {
  assert.throws(() => validateBacktestConfig({ portfolio: { maxHoldings: 5 } }, options), /不能超过/);
  assert.throws(() => validateBacktestConfig({ portfolio: { selectionCount: 5, maxHoldings: 5 } }, options), /无法满足/);
  assert.throws(() => validateBacktestConfig({ portfolio: { targetExposure: 1.15 } }, options));
});

test('拒绝关闭交易约束、使用当日成交和以当前成分回灌历史', () => {
  for (const input of [
    { execution: { settlement: 'T+0' } }, { execution: { fillTime: 'same_close' } },
    { execution: { checkSuspension: false } }, { execution: { checkPriceLimits: false } },
    { execution: { checkLiquidity: false } }, { universe: { membership: 'current' } },
    { universe: { includeDelisted: false } }, { costs: { model: 'gross' } },
  ]) assert.throws(() => validateBacktestConfig(input, options));
});

test('拒绝尚未实现的分钟频率、策略和未知字段', () => {
  for (const input of [
    { frequency: '1m' }, { strategy: { id: 'unknown' } }, { strategy: { variant: 'raw_yiwan' } },
    { cost: 0 }, { costs: { stampDutyRate: 0 } }, { statistics: { riskFree: { mode: 'benchmark' } } },
    JSON.parse('{"__proto__":{"polluted":true}}'), null, [],
  ]) assert.throws(() => validateBacktestConfig(input, options));
  assert.equal({}.polluted, undefined);
});

test('等价配置具有相同哈希，费用和利率变化均产生新哈希', () => {
  const a = prepareBacktestConfig({}, options);
  const b = prepareBacktestConfig({ costs: { minimumCommission: 5, commissionRate: 0.00025 } }, options);
  assert.equal(a.configHash, b.configHash);
  assert.match(a.configHash, /^[a-f0-9]{64}$/);
  assert.notEqual(a.configHash, prepareBacktestConfig({ costs: { minimumCommission: 6 } }, options).configHash);
  assert.notEqual(a.configHash, prepareBacktestConfig({ statistics: { riskFree: { annualRate: 0.02 } } }, options).configHash);
});

test('21项指标及来源固定，无运行结果时全部为空而非虚构为零', () => {
  const result = createResultContract({}, options);
  assert.equal(METRIC_DEFINITIONS.length, 21);
  assert.equal(new Set(METRIC_DEFINITIONS.map((m) => m.id)).size, 21);
  assert.equal(Object.keys(result.metrics).length, 21);
  assert.ok(Object.values(result.metrics).every((v) => v === null));
  assert.ok(Object.values(result.metricAvailability).every((v) => v.status === 'not_computed'));
  assert.equal(result.status, 'not_run');
  assert.equal(result.runId, null);
  assert.equal(result.fees.accountingFees, null);
  assert.deepEqual(result.fills, []);
});

test('收益差与相对净值收益各有定义，基准不充当无风险收益', () => {
  const definitions = new Map(METRIC_DEFINITIONS.map((m) => [m.id, m]));
  assert.notEqual(definitions.get('excess_sharpe').formula, definitions.get('information_ratio').formula);
  assert.ok(definitions.get('sharpe').inputs.includes('risk_free_returns'));
  assert.ok(!definitions.get('sharpe').inputs.includes('benchmark_returns'));
  assert.ok(definitions.get('beta').inputs.includes('risk_free_returns'));
});

test('日期校验采用北京时间', () => {
  assert.equal(shanghaiDate(new Date('2026-11-23T16:30:00Z')), '2026-11-24');
});

test('HTTP接口返回规范和配置哈希，错误配置为400且不提供回测运行入口', async () => {
  const sendJson = (res, value, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value));
  };
  const readJsonBody = async (req) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  };
  const handler = createStrategyBacktestService({ sendJson, readJsonBody });
  const server = createServer(async (req, res) => {
    const handled = await handler(req, res, new URL(req.url, 'http://localhost').pathname);
    if (!handled) sendJson(res, { error: '未处理' }, 404);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const spec = await (await fetch(`${url}/strategy-backtest-api/spec`)).json();
    assert.equal(spec.metrics.length, 21);
    assert.equal(spec.completedStage, 1);
    assert.equal(spec.canRunBacktest, false);
    const good = await fetch(`${url}/strategy-backtest-api/validate-config`, { method: 'POST', body: '{}' });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).valid, true);
    const bad = await fetch(`${url}/strategy-backtest-api/validate-config`, { method: 'POST', body: '{"costs":{"minimumCommission":-1}}' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).valid, false);
    const malformed = await fetch(`${url}/strategy-backtest-api/validate-config`, { method: 'POST', body: '{invalid' });
    assert.equal(malformed.status, 400);
    const contract = await (await fetch(`${url}/strategy-backtest-api/result-contract`)).json();
    assert.equal(contract.status, 'not_run');
    assert.equal((await fetch(`${url}/strategy-backtest-api/run`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${url}/api/other`)).status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('主服务已接入独立API前缀，不使用旧的示意净值接口', () => {
  const server = readFileSync(new URL('../platform/quant-factor-platform/server.mjs', import.meta.url), 'utf8');
  assert.ok(server.includes("pathname.startsWith('/strategy-backtest-api/')"));
  assert.ok(server.includes('await handleStrategyBacktestApi(req, res, pathname)'));
});
