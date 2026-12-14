import {defaultFractionalPolicy} from '../assets/fractional-shares.js';
import { createHash } from 'node:crypto';
import { CONTRACT_VERSION, DEFAULT_BACKTEST_CONFIG, METRIC_DEFINITIONS, DAILY_STRATEGY_SPECS, deepFreeze } from './spec.mjs';

const fail = (message) => Object.assign(new Error(message), { status: 400 });
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const clone = (value) => JSON.parse(JSON.stringify(value));

function mergeKnown(base, patch, location = 'config') {
  if (!plain(patch)) throw fail(`${location} 必须是对象。`);
  const result = clone(base);
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(base, key)) throw fail(`未知配置字段：${location}.${key}`);
    const label = `${location}.${key}`;
    if (plain(base[key])) result[key] = mergeKnown(base[key], patch[key], label);
    else {
      if (typeof patch[key] !== typeof base[key] && base[key] !== null) throw fail(`${label} 类型错误。`);
      result[key] = patch[key];
    }
  }
  return result;
}

function range(value, label, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw fail(`${label} 必须是 ${min} 至 ${max} 之间的${integer ? '整数' : '数值'}。`);
  }
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) throw fail(`${label} 只支持：${allowed.join('、')}。`);
}

function isoDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail(`${label} 必须是 YYYY-MM-DD 日期。`);
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw fail(`${label} 不是有效日期。`);
}

export function shanghaiDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function validateBacktestConfig(input = {}, { asOfDate = shanghaiDate(), strategySpec: trustedStrategy, allowCashRemainder = false } = {}) {
  const c = mergeKnown(DEFAULT_BACKTEST_CONFIG, input);
  if (input.corporateActions?.fractionalSharePolicy === undefined) c.corporateActions.fractionalSharePolicy = defaultFractionalPolicy(c.period);
  isoDate(asOfDate, '校验日期');
  oneOf(c.contractVersion, [CONTRACT_VERSION], '契约版本');
  oneOf(c.market, ['CN_A'], '市场');
  oneOf(c.frequency, ['1d'], '第一版频率');
  const strategySpec = DAILY_STRATEGY_SPECS.find(strategy => strategy.id === c.strategy.id) || (trustedStrategy?.id === c.strategy.id ? trustedStrategy : null);
  if (!strategySpec) throw fail('已接通日线策略中没有该策略。');
  oneOf(c.strategy.version, [strategySpec.version || 'v1'], '策略版本');
  if (input.strategy?.variant === undefined) c.strategy.variant = strategySpec.variant;
  oneOf(c.strategy.variant, [strategySpec.variant], '策略重建口径');
  isoDate(c.period.start, '开始日期');
  if (c.period.start < '2009-01-01' || c.period.start > asOfDate) throw fail('开始日期必须在 2009-01-01 至校验当日之间。');
  oneOf(c.period.endPolicy, ['previous_trading_day', 'explicit'], '结束日期规则');
  if (c.period.endPolicy === 'previous_trading_day') {
    if (c.period.end !== null) throw fail('上一交易日模式的 end 必须为 null，由交易日历和真实数据覆盖解析。');
  } else {
    isoDate(c.period.end, '结束日期');
    if (c.period.end < c.period.start || c.period.end > asOfDate) throw fail('结束日期必须不早于开始日期，且不能晚于校验当日。');
  }
  oneOf(c.universe.id, ['csi300', 'csi500', 'all_a'], '股票池');
  oneOf(c.universe.membership, ['point_in_time'], '成分股口径');
  for (const [value, label] of [[c.universe.includeDelisted, '纳入历史退市样本'], [c.universe.excludeST, '按当时状态排除ST']]) {
    if (value !== true) throw fail(`${label} 必须开启。`);
  }
  range(c.universe.minListedTradingDays, '最少上市交易日', 0, 1000, true);
  oneOf(c.benchmark.id, ['000300.XSHG', '000905.XSHG', '000852.XSHG', '000001.XSHG'], '基准指数');
  oneOf(c.benchmark.returnType, ['price'], '第一版基准收益类型');
  range(c.account.initialCash, '初始资金', 1, 1e12);
  oneOf(c.account.currency, ['CNY'], '账户币种');
  if (c.account.externalCashFlows !== false) throw fail('第一版不支持回测期间追加或提取资金。');
  oneOf(c.corporateActions.taxModel, ['fixed_rate_assumption'], '红利税模型');
  range(c.corporateActions.cashTaxRate, '模拟红利税率', 0, 1);
  oneOf(c.corporateActions.fractionalSharePolicy, ['block','floor_with_audit'], '零碎送转股处理');
  oneOf(c.corporateActions.unknownActionPolicy, ['block'], '未知公司行动处理');
  range(c.portfolio.selectionCount, '选股数量', 1, 6000, true);
  range(c.portfolio.maxHoldings, '最大持仓数量', 1, 6000, true);
  range(c.portfolio.targetExposure, '目标仓位', 0, 1);
  range(c.portfolio.maxSingleWeight, '单股权重上限', 0.0001, 1);
  range(c.portfolio.rebalanceEveryTradingDays, '调仓间隔', 1, 252, true);
  if (c.portfolio.selectionCount > c.portfolio.maxHoldings) throw fail('选股数量不能超过最大持仓数量。');
  if (!allowCashRemainder && Math.min(c.portfolio.selectionCount, c.portfolio.maxHoldings) * c.portfolio.maxSingleWeight + 1e-12 < c.portfolio.targetExposure) {
    throw fail('选股数量与单股权重上限无法满足目标仓位。');
  }
  for (const key of ['signalTime', 'fillTime', 'settlement', 'priceBasis', 'partialFillPolicy', 'endPositionPolicy']) {
    oneOf(c.execution[key], [DEFAULT_BACKTEST_CONFIG.execution[key]], `执行规则 ${key}`);
  }
  for (const key of ['checkSuspension', 'checkPriceLimits', 'checkLiquidity']) {
    if (c.execution[key] !== true) throw fail(`执行约束 ${key} 必须开启。`);
  }
  for (const key of ['model', 'stampDutyMode', 'transferFeeMode', 'legacyCostPolicy']) {
    oneOf(c.costs[key], [DEFAULT_BACKTEST_CONFIG.costs[key]], `费用规则 ${key}`);
  }
  range(c.costs.commissionRate, '佣金率', 0, 0.05);
  range(c.costs.minimumCommission, '最低佣金', 0, 10000);
  range(c.costs.slippageBps, '滑点基点', 0, 1000);
  range(c.statistics.annualizationDays, '年化交易日数', 1, 366, true);
  oneOf(c.statistics.standardDeviationDof, [1], '标准差自由度');
  oneOf(c.statistics.riskFree.mode, ['constant_annual'], '第一版无风险收益模式');
  range(c.statistics.riskFree.annualRate, '无风险年利率', -0.99, 1);
  oneOf(c.statistics.riskFree.source, ['user_assumption'], '无风险利率来源');
  for (const key of ['excessMethod', 'dailyWinBasis', 'tradeWinBasis']) {
    oneOf(c.statistics[key], [DEFAULT_BACKTEST_CONFIG.statistics[key]], `统计规则 ${key}`);
  }
  return deepFreeze(c);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (plain(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function prepareBacktestConfig(input = {}, options = {}) {
  const config = validateBacktestConfig(input, options);
  const configHash = createHash('sha256').update(canonicalJson(config)).digest('hex');
  return deepFreeze({ contractVersion: CONTRACT_VERSION, configHash, config });
}

export function createResultContract(input = {}, options = {}) {
  const prepared = prepareBacktestConfig(input, options);
  return {
    ...prepared,
    runId: null,
    status: 'not_run',
    requestedRange: clone(prepared.config.period),
    actualRange: null,
    metrics: Object.fromEntries(METRIC_DEFINITIONS.map(({ id }) => [id, null])),
    metricAvailability: Object.fromEntries(METRIC_DEFINITIONS.map(({ id }) => [id, { status: 'not_computed', reason: '尚未运行真实交易回测' }])),
    curves: { daily: [], benchmark: [], excess: [], drawdown: [] },
    orders: [], fills: [], closedPositions: [],
    fees: { commission: null, stampDuty: null, transferFee: null, slippageImpact: null, accountingFees: null },
    provenance: {
      dataSnapshotId: null, strategyImplementationHash: null, engineVersion: null,
      metricVersion: CONTRACT_VERSION, moduleVersions: {}, sourceFiles: [], generatedAt: null,
    },
    coverage: { status: 'not_checked', missing: [], actualLastTradingDate: null },
  };
}
