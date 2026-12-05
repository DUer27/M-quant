import { createHash } from 'node:crypto';
import { deepFreeze } from './spec.mjs';

// 来自已冻结的历史OHLCV因子公式；与Yiwan截面、JQ原始因子分别标识。
export const ASSEMBLED_CONTRACT_VERSION = 'assembled-daily-rank.v1';
export const ASSEMBLED_FACTOR_VARIANT = 'historical_ohlcv_rank_v1';
export const ASSEMBLED_FORMULA_SHA256 = '54ca6046567a40ad03179f030fb4fcfea17c1fada565af89917eb886d473f4b4';
export const ASSEMBLED_SKELETON = deepFreeze({ id: 'daily_cross_section_rank', version: '1.0.0', name: '日线截面排序骨架' });
export const ASSEMBLED_FACTORS = deepFreeze([
  { id: 'trend_alignment', name: '趋势排列', direction: 'higher_is_better', formula: 'clip01(0.3 * trend_dir_score + 0.25 * trend_position_score + 0.2 * trend_stack_score + 0.15 * trend_maturity + 0.1 * (1 - trend_extension_risk))' },
  { id: 'volume_price_confirmation', name: '量价确认', direction: 'higher_is_better', formula: 'clip01(0.24 * volume_support + 0.22 * price_action_quality + 0.2 * volume_price_sync + 0.18 * trend_alignment + 0.08 * amount_rank + 0.08 * candle_quality - 0.22 * volume_price_divergence_risk - 0.1 * blowoff_penalty)' },
  { id: 'crowding_risk', name: '拥挤风险', direction: 'lower_is_better', formula: 'clip01(0.34 * transaction_crowding_risk + 0.24 * price_heat_risk + 0.2 * candle_distribution_risk + 0.16 * volume_price_divergence_risk + 0.06 * (part[\'change_pct\'] >= 9.5).astype(float))' },
]);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() && !/^(待补充|待确定|待定义|TODO\b)/i.test(value.trim());
const fail = (field, message) => { throw Object.assign(Error(message), { code: 'ASSEMBLED_CONFIG_BLOCKED', status: 409, field }); };
const requireValue = (condition, field, message) => { if (!condition) fail(field, message); };
function keys(value, allowed, field) {
  requireValue(object(value), field, `${field}必须为对象`);
  for (const key of Object.keys(value)) requireValue(allowed.includes(key), `${field}.${key}`, `${field}包含首版不支持的字段：${key}`);
}
const canonical = value => Array.isArray(value) ? value.map(canonical) : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const assembledHash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const formulaText = value => typeof value === 'string' ? value.replace(/\s+/g, '') : '';
export const assembledDefinition = input => input?.strategyDefinition || input?.definition || input;

export function compileAssembledStrategy(input) {
  const product = assembledDefinition(input);
  requireValue(object(product), 'definition', '缺少组合成品定义');
  requireValue(product.kind === 'assembled_strategy' && product.assembly?.status === 'completed', 'assembly', '需要已完成装配的组合策略');
  for (const field of ['id', 'name', 'version', 'universe', 'ranking', 'rebalance', 'entry_rule', 'exit_rule']) requireValue(text(product[field]), field, `组合成品缺少${field}`);
  requireValue(text(product.implementation?.code), 'implementation.code', '组合成品缺少实现代码');
  const assembly = product.assembly, execution = product.execution;
  requireValue(assembly.skeleton?.id === ASSEMBLED_SKELETON.id && assembly.skeleton?.version === ASSEMBLED_SKELETON.version, 'assembly.skeleton', '首版只支持daily_cross_section_rank骨架1.0.0');
  requireValue(product.skeletonDefinition?.id === assembly.skeleton.id && String(product.skeletonDefinition?.version) === assembly.skeleton.version, 'skeletonDefinition', '缺少与引用一致的冻结骨架定义');
  requireValue(assembly.combination_method === 'weighted_sum', 'assembly.combination_method', '首版只支持weighted_sum因子组合');
  keys(execution, ['contractVersion', 'frequency', 'factorVariant', 'factorFormulaSha256', 'universe', 'factorInputs', 'normalization', 'filters', 'portfolio', 'entry', 'exit', 'timing', 'missingDataPolicy', 'tieBreak'], 'execution');
  requireValue(execution.contractVersion === ASSEMBLED_CONTRACT_VERSION, 'execution.contractVersion', '缺少或不支持组合策略执行契约版本');
  requireValue(execution.frequency === '1d', 'execution.frequency', '首版执行频率仅支持1d');
  requireValue(execution.factorVariant === ASSEMBLED_FACTOR_VARIANT && execution.factorFormulaSha256 === ASSEMBLED_FORMULA_SHA256, 'execution.factorVariant', '因子口径或公式SHA-256与首版登记版本不符');
  keys(execution.universe, ['id', 'membership', 'excludeST', 'minListedTradingDays'], 'execution.universe');
  requireValue(execution.universe.id === 'csi300' && execution.universe.membership === 'point_in_time' && execution.universe.excludeST === true && execution.universe.minListedTradingDays === 60, 'execution.universe', '首版支持沪深300逐日历史成分、排除ST、上市满60交易日；其他股票池需单独接入');
  requireValue(execution.normalization === 'average_percentile_rank', 'execution.normalization', '必须明确使用过滤后候选池的截面平均百分位秩');
  requireValue(execution.missingDataPolicy === 'block_run' && execution.tieBreak === 'security_ascending', 'execution.missingDataPolicy', '必须明确缺失阻断及证券代码升序同分规则');
  requireValue(Array.isArray(assembly.factor_bindings) && assembly.factor_bindings.length >= 2 && assembly.factor_bindings.length <= ASSEMBLED_FACTORS.length, 'assembly.factor_bindings', '首版组合需绑定2—3个不同的已登记因子');
  requireValue(Array.isArray(execution.factorInputs) && execution.factorInputs.length === assembly.factor_bindings.length, 'execution.factorInputs', '执行因子映射必须与组合绑定一一对应');
  requireValue(Array.isArray(product.factors), 'factors', '缺少冻结的因子定义');
  const seenIds = new Set(), seenSources = new Set();
  const factors = assembly.factor_bindings.map((binding, index) => {
    keys(binding, ['factor_id', 'weight'], `assembly.factor_bindings.${index}`);
    requireValue(text(binding.factor_id) && !seenIds.has(binding.factor_id), 'assembly.factor_bindings', '因子引用缺失或重复');
    requireValue(typeof binding.weight === 'number' && Number.isFinite(binding.weight) && binding.weight !== 0, 'assembly.factor_bindings', '权重必须是明确的有限非零数值，按原值执行');
    seenIds.add(binding.factor_id);
    const mappings = execution.factorInputs.filter(row => row?.factorId === binding.factor_id);
    requireValue(mappings.length === 1, 'execution.factorInputs', `因子${binding.factor_id}缺少唯一执行映射`);
    const mapping = mappings[0]; keys(mapping, ['factorId', 'sourceFactor', 'direction'], 'execution.factorInputs');
    const source = ASSEMBLED_FACTORS.find(row => row.id === mapping.sourceFactor);
    requireValue(source && !seenSources.has(source.id), 'execution.factorInputs', '因子来源未登记或重复映射同一个因子');
    seenSources.add(source.id);
    requireValue(['higher_is_better', 'lower_is_better'].includes(mapping.direction), 'execution.factorInputs.direction', '必须明确因子方向');
    const definitions = product.factors.filter(row => row?.id === binding.factor_id || row?.sourceRecordId === binding.factor_id);
    requireValue(definitions.length === 1 && formulaText(definitions[0].formula || definitions[0].expression) === formulaText(source.formula), 'factors', `因子${binding.factor_id}必须显式引用已登记原公式，不能仅凭名称替换公式`);
    if (definitions[0].weight !== undefined) requireValue(definitions[0].weight === binding.weight, 'factors.weight', '冻结因子权重与组合权重不一致');
    return { factorId: binding.factor_id, sourceFactor: source.id, direction: mapping.direction, weight: binding.weight, formula: source.formula };
  });
  requireValue(Array.isArray(execution.filters) && execution.filters.length <= 20, 'execution.filters', '必须明确提供过滤规则数组，允许显式空数组');
  for (const filter of execution.filters) {
    keys(filter, ['factorId', 'operator', 'value'], 'execution.filters');
    requireValue(seenIds.has(filter.factorId) && ['gte', 'lte'].includes(filter.operator) && typeof filter.value === 'number' && Number.isFinite(filter.value) && filter.value >= 0 && filter.value <= 1, 'execution.filters', '过滤规则必须引用已绑定因子，使用gte/lte和0—1阈值');
  }
  const portfolio = execution.portfolio;
  keys(portfolio, ['selectionCount', 'maxHoldings', 'targetExposure', 'maxSingleWeight', 'rebalanceEveryTradingDays', 'allocation'], 'execution.portfolio');
  for (const field of ['selectionCount', 'maxHoldings', 'rebalanceEveryTradingDays']) requireValue(Number.isInteger(portfolio[field]) && portfolio[field] >= 1 && portfolio[field] <= (field === 'rebalanceEveryTradingDays' ? 252 : 100), `execution.portfolio.${field}`, `${field}必须是支持范围内的正整数`);
  requireValue(portfolio.selectionCount <= portfolio.maxHoldings, 'execution.portfolio.selectionCount', '入选数量不能超过最大持仓数');
  for (const field of ['targetExposure', 'maxSingleWeight']) requireValue(typeof portfolio[field] === 'number' && Number.isFinite(portfolio[field]) && portfolio[field] > 0 && portfolio[field] <= 1, `execution.portfolio.${field}`, `${field}必须在0—1之间且大于0`);
  requireValue(portfolio.allocation === 'equal_weight_with_cap_and_cash_remainder', 'execution.portfolio.allocation', '首版仅支持等权、单股上限及剩余现金');
  keys(execution.entry, ['type'], 'execution.entry'); keys(execution.exit, ['type'], 'execution.exit');
  requireValue(execution.entry.type === 'top_n' && execution.exit.type === 'not_selected_on_rebalance', 'execution.entry', '首版买入为TopN，退出为调仓时未入选；其他止盈止损需单独适配');
  keys(execution.timing, ['signalTime', 'fillTime', 'settlement'], 'execution.timing');
  requireValue(execution.timing.signalTime === 'after_close' && execution.timing.fillTime === 'next_open' && execution.timing.settlement === 'T+1', 'execution.timing', '首版时序固定为收盘后信号、之后交易日开盘执行及T+1');
  const frozenExecution = structuredClone(execution);
  const configHash = assembledHash({ productId: product.id, productVersion: product.version, skeleton: assembly.skeleton, factors, execution: frozenExecution });
  return deepFreeze({ contractVersion: ASSEMBLED_CONTRACT_VERSION, productId: product.id, productVersion: product.version, skeleton: { ...ASSEMBLED_SKELETON }, factors, requiredFactors: factors.map(row => row.sourceFactor), execution: frozenExecution, configHash });
}

export function assessAssembledExecution(input) {
  try {
    const compiled = compileAssembledStrategy(input);
    return { configReady: true, localAdapterReady: true, stage: 'signal_adapter_ready', label: '执行配置已通过；待历史数据准入', configHash: compiled.configHash, requiredFactors: compiled.requiredFactors, effectiveConfig: compiled.execution, factors: compiled.factors, canRunBacktest: false, issues: [] };
  } catch (error) {
    return { configReady: false, localAdapterReady: false, stage: 'execution_config_blocked', label: '执行配置待补齐', canRunBacktest: false, issues: [{ field: error.field || 'execution', message: error.message }] };
  }
}

export const ASSEMBLED_EXECUTION_CONTRACT = deepFreeze({
  version: ASSEMBLED_CONTRACT_VERSION, skeleton: ASSEMBLED_SKELETON, factors: ASSEMBLED_FACTORS,
  factorVariant: ASSEMBLED_FACTOR_VARIANT, factorFormulaSha256: ASSEMBLED_FORMULA_SHA256,
  universe: { id: 'csi300', membership: 'point_in_time', excludeST: true, minListedTradingDays: 60 },
  scoring: '先过滤，再对候选池计算平均秩/样本数；higher_is_better取rank，lower_is_better取1-rank，乘绑定的原始有符号权重求和；不自动归一化权重',
  supported: { normalization: 'average_percentile_rank', combination: 'weighted_sum', filterOperators: ['gte', 'lte'], entry: 'top_n', exit: 'not_selected_on_rebalance', missingDataPolicy: 'block_run', tieBreak: 'security_ascending' },
  scope: '此接口检查组合执行配置与信号适配状态；历史数据准入、账户执行及模型生成状态以对应接口和本次运行记录为准',
  canRunBacktest: false,
});

export const ASSEMBLED_EXECUTION_PROMPT = `\n组合成品首版执行协议：${JSON.stringify(ASSEMBLED_EXECUTION_CONTRACT)}。仅当原材料支持登记因子原公式及这一骨架时，为strategy_products[*]提供execution对象：{contractVersion:"${ASSEMBLED_CONTRACT_VERSION}",frequency:"1d",factorVariant:"${ASSEMBLED_FACTOR_VARIANT}",factorFormulaSha256:"${ASSEMBLED_FORMULA_SHA256}",universe:{id:"csi300",membership:"point_in_time",excludeST:true,minListedTradingDays:60},factorInputs:[{factorId:"对应绑定的因子ID",sourceFactor:"已登记因子ID",direction:"higher_is_better或lower_is_better"}],normalization:"average_percentile_rank",filters:[{factorId:"已绑定因子ID",operator:"gte或lte",value:0.6}],portfolio:{selectionCount:10,maxHoldings:10,targetExposure:1,maxSingleWeight:0.1,rebalanceEveryTradingDays:5,allocation:"equal_weight_with_cap_and_cash_remainder"},entry:{type:"top_n"},exit:{type:"not_selected_on_rebalance"},timing:{signalTime:"after_close",fillTime:"next_open",settlement:"T+1"},missingDataPolicy:"block_run",tieBreak:"security_ascending"}。示例仓位和阈值只是结构说明，必须依据材料或用户明确要求填写，不得自动套用。assembly.skeleton必须引用strategies中id=daily_cross_section_rank、version=1.0.0的骨架；映射因子的formula必须与登记原公式一致。文本、代码和结构化规则应一致。其他研究机制完整保留；若原文公式、股票池或规则不匹配，保留研究成品并在validation明确未适配，禁止偷换成登记因子或默认骨架。`;
