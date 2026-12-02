import { CONTRACT_VERSION, METRIC_DEFINITIONS } from './spec.mjs';

export const METRIC_ENGINE_VERSION = '1.0.0';
const fail = (message) => Object.assign(new Error(message), { status: 400 });
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const sampleVariance = (values) => {
  if (values.length < 2) return null;
  const m = mean(values);
  return values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1);
};
const sampleStd = (values) => values.length < 2 ? null : Math.sqrt(sampleVariance(values));
const cents = (value) => Math.sign(value) * Math.round(Math.abs(value) * 100 + 1e-8);

function validDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail(`${label} 必须为 YYYY-MM-DD。`);
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw fail(`${label} 不是有效日期。`);
}

export function drawdownSummary(points, valueKey = 'nav') {
  let peak = points[0][valueKey];
  let peakIndex = 0;
  let maximum = 0;
  let interval = null;
  const values = [];
  for (let i = 0; i < points.length; i += 1) {
    const value = points[i][valueKey];
    if (value > peak) { peak = value; peakIndex = i; }
    const dd = Math.max(0, 1 - value / peak);
    values.push(dd);
    if (dd > maximum + 1e-14) {
      maximum = dd;
      interval = { start: points[peakIndex].date, end: points[i].date, recovery: null, peakValue: peak, troughValue: value };
    }
  }
  if (interval) interval.recovery = points.find((p) => p.date > interval.end && p[valueKey] >= interval.peakValue)?.date ?? null;
  return { value: maximum, interval, values };
}

function normalizePositions(input, firstDate, lastDate) {
  if (input === undefined || input === null) return null;
  if (!Array.isArray(input) || input.length > 100000) throw fail('closedPositions 必须为不超过100000条的数组，未提供时可省略。');
  const ids = new Set();
  return input.map((position, index) => {
    if (!position || typeof position !== 'object' || !finite(position.netPnl)) throw fail(`第${index + 1}条已平仓记录缺少有效的 netPnl。`);
    const id = String(position.id || `closed_${index + 1}`);
    if (ids.has(id)) throw fail(`已平仓记录ID重复：${id}`);
    ids.add(id);
    if (position.exitDate !== undefined) {
      validDate(position.exitDate, '平仓日期');
      if (position.exitDate < firstDate || position.exitDate > lastDate) throw fail('平仓日期必须在净值观察区间内。');
    }
    if (position.entryDate !== undefined) {
      validDate(position.entryDate, '建仓日期');
      if (position.exitDate && position.entryDate > position.exitDate) throw fail('建仓日期不能晚于平仓日期。');
    }
    return { id, security: String(position.security || ''), entryDate: position.entryDate || null,
      exitDate: position.exitDate || null, netPnl: cents(position.netPnl) / 100 };
  }).sort((a, b) => String(a.exitDate || '').localeCompare(String(b.exitDate || '')) || a.id.localeCompare(b.id));
}

function aggregatePeriods(series, benchmarkAvailable, length) {
  const groups = new Map();
  for (let i = 1; i < series.length; i += 1) {
    const current = series[i];
    const key = current.date.slice(0, length);
    if (!groups.has(key)) groups.set(key, { period: key, start: current.date, end: current.date, observations: 0, strategyFactor: 1, benchmarkFactor: 1 });
    const group = groups.get(key);
    group.end = current.date;
    group.observations += 1;
    group.strategyFactor *= 1 + current.dailyReturn;
    if (benchmarkAvailable) group.benchmarkFactor *= 1 + current.benchmarkReturn;
  }
  return [...groups.values()].map((g) => ({ period: g.period, start: g.start, end: g.end, observations: g.observations,
    strategyReturn: g.strategyFactor - 1, benchmarkReturn: benchmarkAvailable ? g.benchmarkFactor - 1 : null,
    excessReturn: benchmarkAvailable ? g.strategyFactor / g.benchmarkFactor - 1 : null }));
}

export function calculateBacktestMetrics(input, statistics = {}) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.daily)) throw fail('请提供 daily 日净值数组。');
  if (input.frequency !== undefined && input.frequency !== '1d') throw fail('当前指标输入只接受真实日频净值，不接受5日调仓收益冒充日收益。');
  if (input.daily.length > 50000) throw fail('单次最多计算50000条日净值。');
  const N = statistics.annualizationDays ?? 252;
  const annualRiskFree = statistics.riskFree?.annualRate ?? 0;
  if (!Number.isInteger(N) || N < 1 || N > 366 || !finite(annualRiskFree) || annualRiskFree <= -1 || annualRiskFree > 1) throw fail('年化日数或无风险利率参数无效。');
  if (statistics.riskFree?.mode && statistics.riskFree.mode !== 'constant_annual') throw fail('当前只支持明确配置的固定无风险年利率或逐日输入。');
  let initial = input.initial;
  let rows = input.daily;
  if (!initial) { [initial, ...rows] = input.daily; }
  if (!initial || rows.length < 1) throw fail('至少需要一个起始净值基点和一个日终净值观察。');
  validDate(initial.date, '起始基点日期');
  if (!finite(initial.nav) || initial.nav <= 0) throw fail('起始净值必须为正数。');
  const all = [initial, ...rows];
  let previousDate = null;
  all.forEach((point, index) => {
    if (!point || typeof point !== 'object') throw fail(`第${index + 1}个净值点格式错误。`);
    validDate(point.date, `第${index + 1}个净值日期`);
    if (previousDate && point.date <= previousDate) {
      if (!(index === 1 && point.date === previousDate && initial.time === 'before_open')) throw fail('日净值必须按日期严格升序且无重复；请先修复输入，不能静默合并。');
    }
    previousDate = point.date;
    if (!finite(point.nav) || point.nav < 0 || (point.nav === 0 && index < all.length - 1)) throw fail('净值必须为非负数；账户归零后不能继续计算后续收益。');
    if (point.benchmarkNav !== undefined && point.benchmarkNav !== null && (!finite(point.benchmarkNav) || point.benchmarkNav <= 0)) throw fail('基准净值必须为正数，不能将缺失日期填0。');
  });
  const benchmarkAvailable = all.every((p) => finite(p.benchmarkNav) && p.benchmarkNav > 0);
  const hasRiskFreeSeries = rows.some((p) => p.riskFreeReturn !== undefined && p.riskFreeReturn !== null);
  const riskFreeAvailable = !hasRiskFreeSeries || rows.every((p) => finite(p.riskFreeReturn) && p.riskFreeReturn > -1);
  const constantRiskFree = (1 + annualRiskFree) ** (1 / N) - 1;
  const positions = normalizePositions(input.closedPositions, rows[0].date, rows.at(-1).date);
  const series = all.map((point, index) => {
    const nav = point.nav / initial.nav;
    const benchmarkNav = benchmarkAvailable ? point.benchmarkNav / initial.benchmarkNav : null;
    const previous = index > 0 ? all[index - 1] : null;
    return { date: point.date, isInitial: index === 0, nav, dailyReturn: previous ? point.nav / previous.nav - 1 : null,
      benchmarkNav, benchmarkReturn: previous && benchmarkAvailable ? point.benchmarkNav / previous.benchmarkNav - 1 : null,
      riskFreeReturn: index === 0 || !riskFreeAvailable ? null : hasRiskFreeSeries ? point.riskFreeReturn : constantRiskFree,
      excessNav: benchmarkAvailable ? nav / benchmarkNav : null };
  });
  if (series.some((p) => !finite(p.nav) || (!p.isInitial && !finite(p.dailyReturn))
      || (benchmarkAvailable && (!finite(p.benchmarkNav) || !finite(p.excessNav) || (!p.isInitial && !finite(p.benchmarkReturn)))))) throw fail('净值比例溢出，请检查输入单位。');
  const dd = drawdownSummary(series);
  const excessDD = benchmarkAvailable ? drawdownSummary(series, 'excessNav') : null;
  series.forEach((point, i) => { point.drawdown = dd.values[i]; point.excessDrawdown = excessDD?.values[i] ?? null; });
  const rp = series.slice(1).map((p) => p.dailyReturn);
  const rb = benchmarkAvailable ? series.slice(1).map((p) => p.benchmarkReturn) : [];
  const riskFree = riskFreeAvailable ? series.slice(1).map((p) => p.riskFreeReturn) : [];
  const x = riskFreeAvailable ? rp.map((r, i) => r - riskFree[i]) : [];
  const bExcess = benchmarkAvailable && riskFreeAvailable ? rb.map((r, i) => r - riskFree[i]) : [];
  const active = benchmarkAvailable ? rp.map((r, i) => r - rb[i]) : [];
  const relative = benchmarkAvailable ? rp.map((r, i) => (1 + r) / (1 + rb[i]) - 1) : [];
  const metrics = Object.fromEntries(METRIC_DEFINITIONS.map(({ id }) => [id, null]));
  const availability = Object.fromEntries(METRIC_DEFINITIONS.map(({ id }) => [id, { status: 'unavailable', reason: '所需输入不足' }]));
  function set(id, value, reason = '分母为零、样本不足或计算结果超出数值范围') {
    if (value !== null && (typeof value === 'object' || finite(value))) {
      metrics[id] = value;
      availability[id] = { status: 'available', reason: null };
    } else availability[id] = { status: 'unavailable', reason };
  }
  const ratio = (numerator, denominator) => finite(denominator) && denominator > 1e-15 ? numerator / denominator : null;
  const end = series.at(-1);
  set('strategy_return', end.nav - 1);
  set('strategy_annual_return', end.nav === 0 ? -1 : end.nav ** (N / rp.length) - 1);
  set('max_drawdown', dd.value);
  set('max_drawdown_interval', dd.interval, '观察区间没有回撤');
  set('daily_win_rate', rp.filter((r) => r > 0).length / rp.length);
  set('strategy_volatility', rp.length > 1 ? sampleStd(rp) * Math.sqrt(N) : null);
  if (riskFreeAvailable) {
    set('sharpe', ratio(mean(x) * Math.sqrt(N), sampleStd(x)));
    set('sortino', ratio(mean(x) * Math.sqrt(N), Math.sqrt(mean(x.map((r) => Math.min(r, 0) ** 2)))));
  } else for (const id of ['sharpe', 'sortino']) set(id, null, '逐日无风险收益存在缺口，未用默认值覆盖');
  if (benchmarkAvailable) {
    set('benchmark_return', end.benchmarkNav - 1);
    set('excess_return', end.excessNav - 1);
    set('daily_excess_return', mean(relative));
    set('excess_max_drawdown', excessDD.value);
    set('excess_sharpe', ratio(mean(relative) * Math.sqrt(N), sampleStd(relative)));
    set('information_ratio', ratio(mean(active) * Math.sqrt(N), sampleStd(active)));
    set('benchmark_volatility', rb.length > 1 ? sampleStd(rb) * Math.sqrt(N) : null);
    if (riskFreeAvailable && rp.length > 1) {
      const mx = mean(x), mb = mean(bExcess);
      const covariance = rp.reduce((sum, _, i) => sum + (x[i] - mx) * (bExcess[i] - mb), 0) / (rp.length - 1);
      const beta = ratio(covariance, sampleVariance(bExcess));
      set('beta', beta);
      set('alpha', beta === null ? null : N * (mean(x) - beta * mean(bExcess)));
    } else for (const id of ['alpha', 'beta']) set(id, null, '逐日无风险收益存在缺口或回归样本不足');
  } else for (const id of ['benchmark_return', 'excess_return', 'alpha', 'beta', 'daily_excess_return', 'excess_max_drawdown', 'excess_sharpe', 'information_ratio', 'benchmark_volatility']) {
    set(id, null, '未提供覆盖起始基点和全部观察日的基准净值');
  }
  if (positions !== null) {
    const wins = positions.filter((p) => p.netPnl > 0);
    const losses = positions.filter((p) => p.netPnl < 0);
    set('winning_trades', wins.length);
    set('losing_trades', losses.length);
    set('trade_win_rate', positions.length ? wins.length / positions.length : null, '没有已平仓持仓周期');
    set('profit_loss_ratio', wins.length && losses.length ? mean(wins.map((p) => p.netPnl)) / Math.abs(mean(losses.map((p) => p.netPnl))) : null, '需要同时存在盈利和亏损的已平仓周期');
  } else for (const id of ['winning_trades', 'losing_trades', 'trade_win_rate', 'profit_loss_ratio']) set(id, null, '未提供完整的已平仓持仓周期及扣费后盈亏');
  const feeKeys = ['commission', 'stampDuty', 'transferFee', 'slippageImpact', 'accountingFees'];
  for (const key of ['dividendTax', 'totalCashCharges']) if (input.fees?.[key] !== undefined) feeKeys.push(key);
  const fees = Object.fromEntries(feeKeys.map((key) => [key, input.fees?.[key] ?? null]));
  if (Object.values(fees).some((v) => v !== null && (!finite(v) || v < 0))) throw fail('费用字段必须为非负数或null。');
  if ([fees.commission, fees.stampDuty, fees.transferFee, fees.accountingFees].every(finite)
      && Math.abs(fees.commission + fees.stampDuty + fees.transferFee - fees.accountingFees) > .02) throw fail('现金费用合计必须等于佣金、印花税与过户费之和；滑点不能重复计入。');
  if ([fees.accountingFees, fees.dividendTax, fees.totalCashCharges].every(finite)
      && Math.abs(fees.accountingFees + fees.dividendTax - fees.totalCashCharges) > .02) throw fail('现金扣费总额必须等于交易费用与红利税之和。');
  return {
    contractVersion: CONTRACT_VERSION, calculationVersion: METRIC_ENGINE_VERSION, status: 'metrics_calculated',
    name: String(input.name || '导入净值分析'), actualRange: { start: rows[0].date, end: rows.at(-1).date, baseDate: initial.date },
    observations: rp.length, metrics, metricAvailability: availability, series,
    periods: { yearly: aggregatePeriods(series, benchmarkAvailable, 4), monthly: aggregatePeriods(series, benchmarkAvailable, 7) },
    closedPositions: positions, fees,
    statistics: { annualizationDays: N, standardDeviationDof: 1, riskFree: { mode: hasRiskFreeSeries ? 'daily_input' : 'constant_annual', annualRate: hasRiskFreeSeries ? null : annualRiskFree }, excessMethod: 'relative_nav' },
    provenance: { source: String(input.provenance?.source || 'user_import'), sourceName: String(input.provenance?.sourceName || input.name || '用户导入'),
      feeStatus: ['recorded', 'unknown'].includes(input.provenance?.feeStatus) ? input.provenance.feeStatus : 'user_declared_net',
      feeTreatment: '使用输入净值，指标层不重复扣费', boundary: '净值复算不等于重新执行策略，导入数据真实性及日频完整性由提供者负责' },
  };
}
