import { createHash } from 'node:crypto';
import { compileAssembledStrategy, assembledHash, ASSEMBLED_FORMULA_SHA256 } from './assembled-contract.mjs';
import { CORE_DEFAULT_CONFIG, prepareCoreConfig, validateCoreData } from './core-data.mjs';
import { deepFreeze } from './spec.mjs';

const fail = message => { throw Object.assign(Error(message), { code: 'ASSEMBLED_DATA_BLOCKED', status: 409 }); };
const equal = (a, b) => assembledHash(a) === assembledHash(b);

export function publishedAssembledStrategy(definition) {
  if (!definition || definition.source?.module !== 'quant-engineer' || definition.kind !== 'assembled_strategy' || !definition.poolEntry || definition.poolEntry.id !== definition.id || definition.poolEntry.sourceProductId !== definition.source.productId) fail('组合回测必须使用已确认入池的服务端成品');
  const { poolEntry, ...frozen } = definition;
  const hash = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
  if (hash !== poolEntry.definitionSha256) fail('已发布成品定义SHA-256不匹配，拒绝执行变更后的配置');
  const compiled = compileAssembledStrategy(definition);
  return { definition: deepFreeze(structuredClone(definition)), compiled, definitionSha256: hash };
}

export function assembledRuntimeSpec(definition) {
  const { compiled } = publishedAssembledStrategy(definition);
  return deepFreeze({ id: definition.id, name: definition.name, version: compiled.productVersion, variant: compiled.execution.factorVariant,
    factorWeights: Object.fromEntries(compiled.factors.map(factor => [factor.sourceFactor, factor.weight])),
    allocation: compiled.execution.portfolio.allocation,
    boundary: '工程师组合策略；使用固定原公式的历史OHLCV重建因子，按已确认成品的结构化规则执行；仅代表本次冻结输入和请求区间的模拟结果' });
}

export function assembledDefaultConfig(definition, range = CORE_DEFAULT_CONFIG.period) {
  const { compiled } = publishedAssembledStrategy(definition), config = structuredClone(CORE_DEFAULT_CONFIG);
  config.strategy = { id: definition.id, version: compiled.productVersion, variant: compiled.execution.factorVariant };
  config.period = { start: range.start, end: range.end, endPolicy: 'explicit' };
  config.universe = { ...config.universe, ...compiled.execution.universe };
  const { allocation, ...portfolio } = compiled.execution.portfolio;
  config.portfolio = { ...portfolio };
  return config;
}

export function prepareAssembledConfig(input, definition) {
  const { compiled } = publishedAssembledStrategy(definition), base = assembledDefaultConfig(definition), spec = assembledRuntimeSpec(definition);
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('组合回测参数必须为对象');
  // 用户只能调整运行区间、资金和成本等运行设置；修改策略规则须保存并确认新成品版本。
  for (const field of ['strategy', 'universe', 'portfolio', 'execution']) {
    if (input[field] !== undefined) {
      if (!input[field] || typeof input[field] !== 'object' || Array.isArray(input[field])) fail(field + '必须为对象');
      for (const [key, value] of Object.entries(input[field])) if (!Object.hasOwn(base[field], key) || !equal(value, base[field][key])) fail(`已确认组合的${field}.${key}不能在回测表单覆盖，请生成并确认新成品`);
    }
  }
  const patch = { ...input, strategy: base.strategy, universe: base.universe, portfolio: base.portfolio,
    period: { ...base.period, ...input.period }, execution: { ...base.execution, ...input.execution } };
  const prepared = prepareCoreConfig(patch, { strategySpec: spec, allowCashRemainder: true });
  return deepFreeze({ ...prepared, configHash: assembledHash({ executionConfigHash: compiled.configHash, config: prepared.config }), executionConfigHash: compiled.configHash });
}

export function validateAssembledData(snapshot, config, definition) {
  const { compiled, definitionSha256 } = publishedAssembledStrategy(definition), strategySpec = assembledRuntimeSpec(definition);
  if (snapshot.formula?.formulaSha256 !== ASSEMBLED_FORMULA_SHA256) fail('历史快照公式SHA-256与组合登记原公式不一致');
  if (typeof snapshot.availabilityModel !== 'string' || !snapshot.availabilityModel.trim()) fail('历史快照缺少数据可见时间模型');
  const data = validateCoreData(snapshot, config, { strategySpec });
  // 原因子表达式需要126条当时可见日线。预热检查独立于只含区间行情的账户校验。
  const indexed = new Map(Object.entries(snapshot.stocks).map(([code, stock]) => [code, new Map(stock.bars.map(row => [row.date, row]))]));
  const requiredHistory = new Map();
  for (const day of data.dates) {
    const end = snapshot.calendar.indexOf(day), warmup = snapshot.calendar.slice(end - 125, end + 1);
    if (warmup.length !== 126) fail(day + '原公式预热期不足126个交易日');
    for(const row of snapshot.factors[day].rows)for(const field of compiled.requiredFactors)if(typeof row.values[field]!=='number'||!Number.isFinite(row.values[field])||row.values[field]<0||row.values[field]>1)fail(`${day} ${row.code}因子${field}超出登记范围`);
    for (const code of data.universes[day].codes) {
      if(!requiredHistory.has(code))requiredHistory.set(code,new Set());
      for(const date of warmup)requiredHistory.get(code).add(date);
    }
  }
  // 多个调仓/估值日重叠的预热窗口取并集；每条原始记录只需核验一次。
  for(const [code,dates]of requiredHistory){
      const source = indexed.get(code), stock = snapshot.stocks[code];
      for (const date of dates) {
        const bar = source.get(date);
        if (!bar || bar.code !== stock.security || bar.adjustflag !== '3' || !['0', '1'].includes(bar.tradestatus) || !['0', '1'].includes(bar.isST)) fail(`${code}预热期${date}行情或交易状态缺失`);
        for (const field of ['open', 'high', 'low', 'close', 'preclose', 'volume', 'amount']) {
          const value = bar[field];
          const stoppedEmpty = bar.tradestatus === '0' && ['volume', 'amount'].includes(field) && value === '';
          if (!stoppedEmpty && (value === '' || value == null || !['string','number'].includes(typeof value) || !Number.isFinite(Number(value)) || Number(value) < 0 || (!['volume', 'amount'].includes(field) && Number(value) === 0))) fail(`${code}预热期${date}缺少有效${field}`);
        }
        if(Number(bar.high)<Math.max(Number(bar.open),Number(bar.close),Number(bar.low))||Number(bar.low)>Math.min(Number(bar.open),Number(bar.close),Number(bar.high)))fail(`${code}预热期${date}OHLC关系异常`);
      }
  }
  return { ...data, audit: { ...data.audit, status: 'passed_for_assembled_snapshot', strategyId: definition.id,
    sourceProductId: definition.source.productId, publishedDefinitionSha256: definitionSha256, executionConfigHash: compiled.configHash,
    factorNames: compiled.requiredFactors, warmup: { observations: 126, status: 'verified_for_every_eligible_stock' },
    limitations: [...data.audit.limitations, '输入为供应商历史重建数据，未证明逐条原始发布档案；因子按冻结原公式读取，不执行模型代码'] } };
}
