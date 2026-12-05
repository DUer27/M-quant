import { compileAssembledStrategy, ASSEMBLED_FACTOR_VARIANT, ASSEMBLED_FORMULA_SHA256 } from '../assembled-contract.mjs';
import { deepFreeze } from '../spec.mjs';
import { timestamp, visibleAt, codesOf } from './data-access.mjs';

const fail = message => { throw Object.assign(Error(message), { code: 'ASSEMBLED_ADAPTER_BLOCKED', status: 409 }); };
const dayAt = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
const validDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;

function averageRanks(rows, field) {
  const sorted = rows.map(row => ({ code: row.code, value: row.values[field] })).sort((a, b) => a.value - b.value || a.code.localeCompare(b.code));
  const ranks = new Map();
  for (let i = 0; i < sorted.length;) {
    let end = i + 1;
    while (end < sorted.length && sorted[end].value === sorted[i].value) end++;
    const rank = (i + 1 + end) / (2 * sorted.length);
    for (let index = i; index < end; index++) ranks.set(sorted[index].code, rank);
    i = end;
  }
  return ranks;
}

export function createAssembledRankAdapter({ strategyId, strategyDefinition, dataAccess, period, ...unsupported } = {}) {
  if (Object.keys(unsupported).length) fail('组合策略执行参数只接受冻结成品、数据接口及请求区间，不能覆盖成品配置');
  const compiled = compileAssembledStrategy(strategyDefinition);
  const identity = strategyDefinition?.id || compiled.productId;
  if (strategyId !== identity) fail('策略ID必须对应本次冻结成品或已发布策略');
  if (typeof dataAccess?.getFactorsAsOf !== 'function') fail('必须提供历史因子快照接口');
  if (!period || Object.keys(period).some(key => !['start', 'end'].includes(key)) || !validDay(period.start) || !validDay(period.end) || period.start > period.end) fail('必须明确提供有效的信号演算起止区间');
  const range = { ...period }, settings = compiled.execution, factorsById = new Map(compiled.factors.map(row => [row.factorId, row]));
  const portfolio = { ...settings.portfolio }; delete portfolio.allocation;
  let snapshotId = null;
  const description = deepFreeze({ id: strategyId, version: compiled.productVersion, variant: ASSEMBLED_FACTOR_VARIANT, family: 'generated_strategy', status: 'signal_adapter_ready', methods: ['describe', 'initialize', 'onBar'], requiredFactors: compiled.requiredFactors, configHash: compiled.configHash, execution: settings.timing, outputs: ['rankedCandidates', 'rebalanceSignals'], canRunBacktest: false });
  return {
    describe: () => description,
    initialize(context) {
      if (typeof context?.dataSnapshotId !== 'string' || !context.dataSnapshotId) fail('初始化必须固定数据快照ID');
      if (snapshotId && snapshotId !== context.dataSnapshotId) fail('已初始化的组合策略不得切换数据快照');
      snapshotId = context.dataSnapshotId;
      return { status: 'initialized', dataSnapshotId: snapshotId, configHash: compiled.configHash };
    },
    async onBar(context) {
      if (!snapshotId) fail('请先初始化组合策略适配器');
      const asOf = timestamp(context?.asOf, '信号时间'), close = timestamp(context?.sessionClose, '收盘时间'), nextOpen = timestamp(context?.nextSessionOpen, '下一交易日开盘时间');
      if (context.phase !== 'after_close' || dayAt(asOf) !== context.sessionDate || dayAt(close) !== context.sessionDate || close !== timestamp(context.sessionDate + 'T15:00:00+08:00') || asOf < close) fail('只能在本交易日15:00收盘后生成日线信号');
      if (nextOpen <= asOf || dayAt(nextOpen) <= context.sessionDate) fail('执行时点必须在之后的交易日');
      if (context.sessionDate < range.start || context.sessionDate > range.end) fail('信号日期不在请求区间内');
      if (!Number.isInteger(context.tradingDayIndex) || context.tradingDayIndex < 0) fail('必须提供真实交易日历内的交易日序号');
      const universe = context.universe;
      if (!universe || universe.id !== settings.universe.id || universe.membership !== 'point_in_time' || universe.excludeST !== true || universe.minListedTradingDays !== 60 || universe.dataSnapshotId !== snapshotId || universe.sessionDate !== context.sessionDate) fail('历史股票池、过滤口径、日期或数据快照不符');
      visibleAt(universe.availableAt, context.asOf, '历史成分');
      const members = codesOf(universe.codes), memberSet = new Set(members);
      if (context.heldCodes !== undefined && !Array.isArray(context.heldCodes)) fail('已有持仓必须是证券代码数组');
      const held = context.heldCodes?.length ? codesOf(context.heldCodes) : [];
      const base = { strategyId, adapterVersion: '1.0.0', variant: ASSEMBLED_FACTOR_VARIANT, productId: compiled.productId, productVersion: compiled.productVersion, configHash: compiled.configHash, dataSnapshotId: snapshotId, asOf: context.asOf, executionNotBefore: context.nextSessionOpen, requiresExecutionEngine: true, targetWeights: null, orders: null, fills: null, dailyNav: null };
      if (context.tradingDayIndex % settings.portfolio.rebalanceEveryTradingDays !== 0) return deepFreeze({ ...base, status: 'not_due', rankedCandidates: [], rebalanceSignals: null });
      const snapshot = await dataAccess.getFactorsAsOf({ strategyId, variant: ASSEMBLED_FACTOR_VARIANT, requiredFactors: [...compiled.requiredFactors], asOf: context.asOf, sessionDate: context.sessionDate, universeId: universe.id, codes: [...members], dataSnapshotId: snapshotId });
      if (!snapshot || snapshot.dataSnapshotId !== snapshotId || snapshot.variant !== ASSEMBLED_FACTOR_VARIANT || snapshot.sourceVersion !== ASSEMBLED_FORMULA_SHA256 || snapshot.sessionDate !== context.sessionDate || snapshot.universeId !== universe.id || !Array.isArray(snapshot.rows)) fail('因子快照日期、股票池、口径、公式SHA-256或快照ID不符');
      visibleAt(snapshot.asOf, context.asOf, '因子快照');
      if (timestamp(snapshot.asOf) < close || dayAt(timestamp(snapshot.asOf)) !== context.sessionDate) fail('因子快照未覆盖本交易日收盘');
      const seen = new Set();
      for (const row of snapshot.rows) {
        if (!row || !memberSet.has(row.code) || seen.has(row.code)) fail('因子快照包含池外代码或重复记录');
        seen.add(row.code);
        visibleAt(row.dataAsOf, context.asOf, '因子数据'); visibleAt(row.availableAt, context.asOf, '因子版本'); visibleAt(row.availableAt, snapshot.asOf, '因子记录相对快照');
        if (dayAt(timestamp(row.dataAsOf)) !== context.sessionDate || timestamp(row.dataAsOf) < close || timestamp(row.availableAt) < timestamp(row.dataAsOf)) fail('因子数据过期、未覆盖收盘或可见时间无效');
        for (const field of compiled.requiredFactors) if (typeof row.values?.[field] !== 'number' || !Number.isFinite(row.values[field]) || row.values[field] < 0 || row.values[field] > 1) fail(`因子${field}缺失或超出登记范围，禁止补零`);
      }
      if (seen.size !== members.length) fail('历史股票池存在缺失因子记录');
      const eligible = snapshot.rows.filter(row => settings.filters.every(filter => {
        const value = row.values[factorsById.get(filter.factorId).sourceFactor];
        return filter.operator === 'gte' ? value >= filter.value : value <= filter.value;
      }));
      const ranks = new Map(compiled.requiredFactors.map(field => [field, averageRanks(eligible, field)]));
      const rankedCandidates = eligible.map(row => {
        const contributions = compiled.factors.map(factor => {
          const rank = ranks.get(factor.sourceFactor).get(row.code), directedRank = factor.direction === 'higher_is_better' ? rank : 1 - rank;
          return { factorId: factor.factorId, sourceFactor: factor.sourceFactor, direction: factor.direction, value: row.values[factor.sourceFactor], rank, directedRank, weight: factor.weight, contribution: factor.weight * directedRank };
        });
        const score = contributions.reduce((sum, factor) => sum + factor.contribution, 0);
        if (!Number.isFinite(score)) fail('组合得分溢出，不能输出无效信号');
        return { code: row.code, score, contributions };
      }).sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
      const selectedCodes = rankedCandidates.slice(0, portfolio.selectionCount).map(row => row.code);
      return deepFreeze({ ...base, status: 'signals_ready', factorVersion: snapshot.sourceVersion, rankedCandidates, rebalanceSignals: { selectedCodes, exitCodes: held.filter(code => !selectedCodes.includes(code)).sort(), allocationPolicy: settings.portfolio.allocation, portfolioParameters: portfolio, note: '仅输出选股与退出意图；交易状态、T+1、持仓上限、仓位、费用和实际成交须由后续账户引擎核验执行。' } });
    },
  };
}
