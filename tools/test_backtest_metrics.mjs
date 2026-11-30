import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateBacktestMetrics, drawdownSummary } from '../platform/quant-factor-platform/backtest/metrics.mjs';
import { createChartSvg, metricsCsv, csvText } from '../platform/quant-factor-platform/assets/data-backtest-io.js';
import { METRIC_DEFINITIONS } from '../platform/quant-factor-platform/backtest/spec.mjs';

const close = (actual, expected, tolerance = 1e-10) => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
const fixture = () => ({
  name: '计算验证数据（仅测试）', frequency: '1d',
  daily: [
    { date: '2024-12-27', nav: 1, benchmarkNav: 1 },
    { date: '2024-12-30', nav: 1.1, benchmarkNav: 1.05 },
    { date: '2024-12-31', nav: .88, benchmarkNav: 1.05 },
    { date: '2025-01-02', nav: 1.1, benchmarkNav: 1.155 },
    { date: '2025-01-03', nav: .99, benchmarkNav: 1.09725 },
  ],
  closedPositions: [100, 200, -50, -100, 0].map((netPnl, i) => ({ id: String(i), netPnl })),
});

test('手工可核算的小样本给出全部21指标，绝对收益、交易和CAPM结果正确', () => {
  const r = calculateBacktestMetrics(fixture(), { annualizationDays: 4 });
  const m = r.metrics;
  assert.equal(Object.keys(m).length, 21);
  assert.ok(Object.values(r.metricAvailability).every((a) => a.status === 'available'));
  close(m.strategy_return, -.01);
  close(m.strategy_annual_return, -.01);
  close(m.benchmark_return, .09725);
  close(m.excess_return, .99 / 1.09725 - 1);
  close(m.beta, 2.7);
  close(m.alpha, -.22);
  close(m.strategy_volatility, 2 * Math.sqrt(.040625));
  close(m.benchmark_volatility, 2 * Math.sqrt(.0125 / 3));
  close(m.sharpe, .025 / Math.sqrt(.040625));
  close(m.sortino, .025 / Math.sqrt(.05 / 4));
  close(m.daily_win_rate, .5);
  close(m.trade_win_rate, .4);
  close(m.profit_loss_ratio, 2);
  assert.equal(m.winning_trades, 2);
  assert.equal(m.losing_trades, 2);
  close(m.max_drawdown, .2);
  assert.equal(m.max_drawdown_interval.start, '2024-12-30');
  assert.equal(m.max_drawdown_interval.end, '2024-12-31');
  assert.equal(m.max_drawdown_interval.recovery, '2025-01-02');
});

test('相对超额与主动差值是两种统计，年度月度收益可跨年复利还原总收益', () => {
  const r = calculateBacktestMetrics(fixture(), { annualizationDays: 4 });
  const relative = [.1 / 1.05 - .05 / 1.05, -.2, 1.25 / 1.1 - 1, .9 / .95 - 1];
  close(r.metrics.daily_excess_return, relative.reduce((a, b) => a + b) / 4);
  assert.notEqual(r.metrics.excess_sharpe, r.metrics.information_ratio);
  assert.equal(r.periods.yearly.length, 2);
  close(r.periods.yearly[0].strategyReturn, -.12);
  close(r.periods.yearly[1].strategyReturn, .125);
  close(r.periods.yearly.reduce((nav, p) => nav * (1 + p.strategyReturn), 1), .99);
  assert.equal(r.periods.monthly.length, 2);
});

test('缺基准仅禁用相应指标，绝对收益仍可计算且不删除观察日', () => {
  const input = fixture(); delete input.daily[2].benchmarkNav;
  const result = calculateBacktestMetrics(input);
  assert.equal(result.metrics.benchmark_return, null);
  assert.equal(result.metrics.beta, null);
  assert.equal(result.metrics.excess_sharpe, null);
  assert.equal(result.series.length, 5);
  close(result.metrics.strategy_return, -.01);
  assert.match(result.metricAvailability.alpha.reason, /基准/);
  assert.ok(result.series.every((p) => p.benchmarkNav === null));
});

test('无风险收益缺口禁用夏普和CAPM，不影响策略/基准净值', () => {
  const input = fixture(); input.daily[1].riskFreeReturn = .0001;
  const result = calculateBacktestMetrics(input);
  assert.equal(result.metrics.sharpe, null);
  assert.equal(result.metrics.sortino, null);
  assert.equal(result.metrics.beta, null);
  assert.ok(result.metrics.information_ratio !== null);
  close(result.metrics.strategy_return, -.01);
});

test('无风险年利率按复利转换且不替代基准', () => {
  const a = calculateBacktestMetrics(fixture(), { annualizationDays: 4 });
  const b = calculateBacktestMetrics(fixture(), { annualizationDays: 4, riskFree: { annualRate: .04 } });
  close(b.series[1].riskFreeReturn, 1.04 ** .25 - 1);
  assert.notEqual(a.metrics.sharpe, b.metrics.sharpe);
  assert.equal(a.metrics.excess_return, b.metrics.excess_return);
});

test('未提供平仓记录、明确空数组和保本周期分别处理', () => {
  const input = fixture(); delete input.closedPositions;
  assert.equal(calculateBacktestMetrics(input).metrics.winning_trades, null);
  input.closedPositions = [];
  const empty = calculateBacktestMetrics(input);
  assert.equal(empty.metrics.winning_trades, 0);
  assert.equal(empty.metrics.trade_win_rate, null);
  input.closedPositions = [{ netPnl: .004 }];
  const flat = calculateBacktestMetrics(input);
  assert.equal(flat.metrics.winning_trades, 0);
  assert.equal(flat.metrics.trade_win_rate, 0);
  assert.equal(flat.metrics.profit_loss_ratio, null);
});

test('归零、零波动、单日样本及无回撤不输出无穷大', () => {
  const r = calculateBacktestMetrics({ daily: [{ date: '2025-01-01', nav: 1 }, { date: '2025-01-02', nav: 0 }] });
  assert.equal(r.metrics.strategy_return, -1);
  assert.equal(r.metrics.strategy_annual_return, -1);
  assert.equal(r.metrics.max_drawdown, 1);
  assert.equal(r.metrics.sharpe, null);
  const flat = calculateBacktestMetrics({ daily: ['2025-01-01', '2025-01-02', '2025-01-03'].map((date) => ({ date, nav: 1, benchmarkNav: 1 })) });
  assert.equal(flat.metrics.strategy_volatility, 0);
  assert.equal(flat.metrics.beta, null);
  assert.equal(flat.metrics.max_drawdown_interval, null);
  assert.equal(flat.metrics.sharpe, null);
  assert.ok(!JSON.stringify(flat).includes('Infinity'));
});

test('日期重复、失序、负净值、归零后继续、错误频率拒绝', () => {
  const cases = [
    { daily: [{ date: '2025-01-02', nav: 1 }, { date: '2025-01-02', nav: 1.1 }] },
    { daily: [{ date: '2025-01-03', nav: 1 }, { date: '2025-01-02', nav: 1.1 }] },
    { daily: [{ date: '2025-02-30', nav: 1 }, { date: '2025-03-01', nav: 1.1 }] },
    { daily: [{ date: '2025-01-01', nav: 1 }, { date: '2025-01-02', nav: -1 }] },
    { daily: [{ date: '2025-01-01', nav: 1 }, { date: '2025-01-02', nav: 0 }, { date: '2025-01-03', nav: 1 }] },
    { frequency: '5d', daily: fixture().daily },
  ];
  for (const input of cases) assert.throws(() => calculateBacktestMetrics(input));
});

test('日初基点可与首日观察同日，普通重复不允许', () => {
  const r = calculateBacktestMetrics({ initial: { date: '2025-01-02', time: 'before_open', nav: 1 }, daily: [{ date: '2025-01-02', nav: .999 }] });
  assert.equal(r.observations, 1);
  close(r.metrics.strategy_return, -.001);
});

test('现金费用合计不包含滑点且不重复扣净值', () => {
  const input = fixture(); input.fees = { commission: 10, stampDuty: 20, transferFee: 2, slippageImpact: 50, accountingFees: 32 };
  close(calculateBacktestMetrics(input).metrics.strategy_return, -.01);
  input.fees.accountingFees = 82;
  assert.throws(() => calculateBacktestMetrics(input), /滑点/);
});

test('导出使用实际指标和曲线，SVG转义外部名称，CSV防止公式执行', () => {
  const result = calculateBacktestMetrics({ ...fixture(), name: '<script>bad</script>' });
  const svg = createChartSvg(result);
  assert.ok(svg.includes('<polyline'));
  assert.ok(!svg.includes('<script>'));
  assert.ok(svg.includes('&lt;script&gt;'));
  assert.ok(createChartSvg(result, 'drawdown').includes('回撤'));
  const csv = metricsCsv(result, METRIC_DEFINITIONS);
  assert.equal(csv.split('\r\n').length, 23);
  assert.ok(csvText([['=bad', -1]]).includes("'=bad,-1"));
});

test('最大回撤同幅度取首次，保留未恢复状态', () => {
  const dd = drawdownSummary([1, .8, 1, .8].map((nav, i) => ({ date: `2025-01-0${i + 1}`, nav })));
  assert.equal(dd.interval.end, '2025-01-02');
  assert.equal(dd.interval.recovery, '2025-01-03');
});
