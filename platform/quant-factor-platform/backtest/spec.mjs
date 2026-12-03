export function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

export const CONTRACT_VERSION = '1.0.0';

export const DEFAULT_BACKTEST_CONFIG = deepFreeze({
  contractVersion: CONTRACT_VERSION,
  market: 'CN_A',
  frequency: '1d',
  strategy: { id: 'core_volume_price_trend_v1', version: 'v1', variant: 'historical_ohlcv_rank_v1' },
  period: { start: '2009-01-01', end: null, endPolicy: 'previous_trading_day' },
  universe: {
    id: 'csi300', membership: 'point_in_time', includeDelisted: true,
    excludeST: true, minListedTradingDays: 60,
  },
  benchmark: { id: '000300.XSHG', returnType: 'price' },
  account: { initialCash: 1_000_000, currency: 'CNY', externalCashFlows: false },
  corporateActions: {
    taxModel: 'fixed_rate_assumption', cashTaxRate: 0,
    fractionalSharePolicy: 'block', unknownActionPolicy: 'block',
  },
  portfolio: {
    selectionCount: 30, maxHoldings: 30, targetExposure: 1,
    maxSingleWeight: 0.1, rebalanceEveryTradingDays: 5,
  },
  execution: {
    signalTime: 'after_close', fillTime: 'next_open', settlement: 'T+1',
    priceBasis: 'unadjusted', checkSuspension: true, checkPriceLimits: true,
    checkLiquidity: true, partialFillPolicy: 'keep_unfilled',
    endPositionPolicy: 'mark_to_market',
  },
  costs: {
    model: 'explicit', commissionRate: 0.00025, minimumCommission: 5,
    stampDutyMode: 'effective_date', transferFeeMode: 'effective_date',
    slippageBps: 5, legacyCostPolicy: 'replace_never_add',
  },
  statistics: {
    annualizationDays: 252, standardDeviationDof: 1,
    riskFree: { mode: 'constant_annual', annualRate: 0, source: 'user_assumption' },
    excessMethod: 'relative_nav', dailyWinBasis: 'positive_strategy_return',
    tradeWinBasis: 'closed_position_net_pnl',
  },
});

export const FIRST_STRATEGY_SPEC = deepFreeze({
  id: 'core_volume_price_trend_v1', variant: 'historical_ohlcv_rank_v1',
  name: '核心量价趋势策略 v1 · 历史OHLCV重建版',
  source: 'platform/quant-factor-platform/server.mjs:buildJoinQuantStrategyHistoricalScript',
  entryThresholds: {
    trend_alignment_min: 0.60, volume_price_confirmation_min: 0.60,
    crowding_risk_max: 0.55, volume_price_divergence_risk_max: 0.45,
    trend_extension_risk_max: 0.75,
  },
  factorWeights: {
    volume_price_confirmation: 0.35, trend_alignment: 0.30, technical_composite: 0.15,
    kline_event_score: 0.10, crowding_risk: -0.20,
    volume_price_divergence_risk: -0.15, trend_extension_risk: -0.10,
  },
  ranking: '按原有方向计算当日截面平均秩/样本数，乘绝对权重后求和；仅在候选池内排序',
  missingFactorPolicy: 'block_run', tieBreak: 'security_ascending',
  allocation: 'equal_weight_with_cap_and_cash_remainder',
  sellRule: '调仓时退出未入选标的；交易限制导致未成交的持仓继续保留并逐日复核',
  dataBoundary: '历史OHLCV重建版独立标识，不与Yiwan原始截面或其他代理压测混用业绩',
});

export const KLINE_STRATEGY_SPEC = deepFreeze({
  id: 'kline_assisted_confirmation', version: 'v1', variant: 'historical_ohlcv_kline_240_v1',
  name: 'K线辅助确认策略 · 历史OHLCV重建版',
  source: 'outputs/sources/joinquant/scripts/m_quant_emotion_weighted_kline_strategy_backtest.py',
  sourceScriptSha256: '3cc0adfc81c1853239f22262750a729427b00aeeb605fc5e916fb373bee5b8b2',
  entryThresholds: { weighted_kline_score_min: 0.62, trend_context_min: 0.45, distribution_risk_max: 0.62 },
  factorWeights: { weighted_kline_score: 0.48, emotion_coefficient_240d: 0.24, trend_context: 0.18, distribution_risk: -0.18 },
  ranking: '原K线脚本：过滤后平均百分位秩加权求和；风险项直接减去0.18倍秩，同分按证券代码排序',
  missingFactorPolicy: 'block_run', tieBreak: 'security_ascending',
  allocation: 'equal_weight_with_cap_and_cash_remainder',
  sellRule: FIRST_STRATEGY_SPEC.sellRule,
  dataBoundary: '保留原K线240日窗口和120日最少观测规则；BaoStock历史OHLCV独立重建，非JoinQuant原始结果；账户调仓默认5日，可在配置中调整',
});
export const DAILY_STRATEGY_SPECS = deepFreeze([FIRST_STRATEGY_SPEC, KLINE_STRATEGY_SPEC]);
export const dailyStrategySpec = id => DAILY_STRATEGY_SPECS.find(strategy => strategy.id === id);

// P、B 为含起始点 1 的策略/基准净值；n 为实际日收益观测数，N 为年化日数。
// x=r_p-r_f；a=(1+r_p)/(1+r_b)-1；d=r_p-r_b。
export const METRIC_DEFINITIONS = deepFreeze([
  { id: 'strategy_return', label: '策略收益', unit: 'percent', inputs: ['daily_nav'], formula: 'P_end - 1' },
  { id: 'strategy_annual_return', label: '策略年化收益', unit: 'percent', inputs: ['daily_nav'], formula: 'P_end^(N/n) - 1；P_end=0 时为 -1' },
  { id: 'excess_return', label: '超额收益', unit: 'percent', inputs: ['daily_nav', 'benchmark_nav'], formula: 'P_end / B_end - 1' },
  { id: 'benchmark_return', label: '基准收益', unit: 'percent', inputs: ['benchmark_nav'], formula: 'B_end - 1' },
  { id: 'alpha', label: '阿尔法', unit: 'percent', inputs: ['daily_returns', 'benchmark_returns', 'risk_free_returns'], formula: 'N × [mean(r_p-r_f) - beta × mean(r_b-r_f)]' },
  { id: 'beta', label: '贝塔', unit: 'ratio', inputs: ['daily_returns', 'benchmark_returns', 'risk_free_returns'], formula: 'cov(r_p-r_f, r_b-r_f) / var(r_b-r_f)' },
  { id: 'sharpe', label: '夏普比率', unit: 'ratio', inputs: ['daily_returns', 'risk_free_returns'], formula: 'sqrt(N) × mean(x) / std(x, ddof=1)' },
  { id: 'trade_win_rate', label: '胜率', unit: 'percent', inputs: ['closed_positions'], formula: '盈利的已平仓持仓周期数 / 全部已平仓持仓周期数；保本计入分母' },
  { id: 'profit_loss_ratio', label: '盈亏比', unit: 'ratio', inputs: ['closed_positions'], formula: 'mean(盈利周期净盈亏金额) / abs(mean(亏损周期净盈亏金额))' },
  { id: 'max_drawdown', label: '最大回撤', unit: 'percent', inputs: ['daily_nav'], formula: 'max_t[1 - P_t / max_{s<=t}(P_s)]；显示正数幅度' },
  { id: 'sortino', label: '索提诺比率', unit: 'ratio', inputs: ['daily_returns', 'risk_free_returns'], formula: 'sqrt(N) × mean(x) / sqrt(mean(min(x,0)^2))；分母使用全部观测' },
  { id: 'daily_excess_return', label: '日均超额收益', unit: 'percent', inputs: ['daily_returns', 'benchmark_returns'], formula: 'mean(a)' },
  { id: 'excess_max_drawdown', label: '超额收益最大回撤', unit: 'percent', inputs: ['daily_nav', 'benchmark_nav'], formula: '令 E=P/B；max_t[1 - E_t / max_{s<=t}(E_s)]' },
  { id: 'excess_sharpe', label: '超额收益夏普比率', unit: 'ratio', inputs: ['daily_returns', 'benchmark_returns'], formula: 'sqrt(N) × mean(a) / std(a, ddof=1)；相对净值的门槛为 0' },
  { id: 'daily_win_rate', label: '日胜率', unit: 'percent', inputs: ['daily_returns'], formula: '策略日收益大于 0 的交易日数 / 全部交易日数；空仓零收益日计入分母' },
  { id: 'winning_trades', label: '盈利次数', unit: 'count', inputs: ['closed_positions'], formula: '净盈亏金额大于 0 的已平仓持仓周期数' },
  { id: 'losing_trades', label: '亏损次数', unit: 'count', inputs: ['closed_positions'], formula: '净盈亏金额小于 0 的已平仓持仓周期数' },
  { id: 'information_ratio', label: '信息比率', unit: 'ratio', inputs: ['daily_returns', 'benchmark_returns'], formula: 'sqrt(N) × mean(d) / std(d, ddof=1)' },
  { id: 'strategy_volatility', label: '策略波动率', unit: 'percent', inputs: ['daily_returns'], formula: 'sqrt(N) × std(r_p, ddof=1)' },
  { id: 'benchmark_volatility', label: '基准波动率', unit: 'percent', inputs: ['benchmark_returns'], formula: 'sqrt(N) × std(r_b, ddof=1)' },
  { id: 'max_drawdown_interval', label: '最大回撤区间', unit: 'date_interval', inputs: ['daily_nav'], formula: '最大回撤对应的峰值日期至谷值日期；相同最大幅度取首次，恢复日另记' },
]);

export const MODULE_INTERFACES = deepFreeze([
  { id: 'data', implementationStage: 3, methods: ['describeCoverage', 'resolveCalendar', 'loadBars', 'loadUniverse', 'loadTradingStatus', 'loadCorporateActions', 'createSnapshot'], outputs: ['dataSnapshotId', 'actualRange', 'coverage', 'sourceVersions'] },
  { id: 'strategy', implementationStage: 4, methods: ['initialize', 'onBar'], outputs: ['signals', 'targetWeights'], restrictions: ['只能读取 asOf 时点及之前的数据'] },
  { id: 'execution', implementationStage: 4, methods: ['submitOrders', 'processBar', 'valuePortfolio'], outputs: ['orders', 'fills', 'dailyNav', 'closedPositions', 'feeBreakdown'] },
  { id: 'metrics', implementationStage: 5, methods: ['calculate'], outputs: ['metrics', 'metricAvailability', 'calculationVersion'] },
  { id: 'results', implementationStage: 6, methods: ['save', 'get', 'compare', 'export'], outputs: ['runId', 'provenance', 'artifacts'] },
]);

export const FRAMEWORK_PLAN = deepFreeze([
  { id: 'ui', title: '界面与导航', status: 'implemented' },
  { id: 'metrics', title: '21项指标内部计算模块，待接入本次回测结果', status: 'implemented' },
  { id: 'charts', title: '图表与导出组件，待本次回测完成后启用', status: 'pending_execution' },
  { id: 'execution', title: '项目策略选择及数据检查已接通；交易引擎、后台任务和运行入口待接通', status: 'pending' },
  { id: 'history', title: '历史补齐、数据库与每日更新', status: 'deferred' },
]);

export const IMPLEMENTATION_PHASES = deepFreeze([
  { stage: 1, title: '范围、口径和模块边界', status: 'complete' },
  { stage: 2, title: '数据源验证', status: 'pending' },
  { stage: 3, title: '本地存储与可信小区间', status: 'pending' },
  { stage: 4, title: '日线交易引擎与后台任务', status: 'pending' },
  { stage: 5, title: '21项指标实现与核对', status: 'pending' },
  { stage: 6, title: '策略回测页面与第一版交付', status: 'pending' },
  { stage: 7, title: '2009年以来长历史补齐与审计', status: 'pending' },
  { stage: 8, title: '每日更新与性能优化', status: 'pending' },
  { stage: 9, title: '插件机制与交付验证', status: 'pending' },
]);
