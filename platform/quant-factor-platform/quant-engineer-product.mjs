const text = value => typeof value === 'string' && value.trim() && !/^(待补充|待确定|待定义|TODO\b)/i.test(value.trim());
const fail = message => { throw Error(message); };

// 只核对组合成品结构，绝不执行模型生成的代码。
export function buildCompletedStrategyProducts(result = {}, history = {}) {
  const accepted = [], issues = [], seen = new Set();
  const rawProducts = result.strategy_products;
  if (rawProducts != null && !Array.isArray(rawProducts)) return { accepted, issues: [{ productKey: null, message: 'strategy_products 必须是组合成品数组' }] };
  const skeletons = Array.isArray(result.strategies) ? result.strategies : result.strategy ? [result.strategy] : [];
  const factors = Array.isArray(result.factors) ? result.factors : [];
  const resolve = (reference, local, stored, label) => {
    const current = local.filter(item => item?.id === reference);
    const candidates = current.length ? current : (stored || []).filter(item => item.id === reference).map(item => ({ ...item.definition, sourceRecordId: item.id }));
    if (candidates.length !== 1) fail(`${label} ${reference} 未找到唯一的已定义来源`);
    return candidates[0];
  };
  for (const product of rawProducts || []) {
    try {
      if (!product || typeof product !== 'object' || Array.isArray(product)) fail('组合成品必须是对象');
      if (!text(product.id) || seen.has(product.id)) fail('组合成品编号缺失或重复');
      seen.add(product.id);
      if (product.kind !== 'assembled_strategy' || product.assembly?.status !== 'completed') fail('仅接收已完成组合的策略成品，因子和策略骨架不能直接入池');
      for (const key of ['name', 'version', 'universe', 'ranking', 'rebalance', 'entry_rule', 'exit_rule']) if (!text(product[key])) fail(`组合成品缺少 ${key}`);
      if (!text(product.implementation?.code)) fail('组合成品缺少组合后的策略实现代码');
      const assembly = product.assembly;
      if (!text(assembly.skeleton?.id) || !text(assembly.skeleton?.version)) fail('组合成品必须记录来源骨架及版本');
      const skeleton = resolve(assembly.skeleton.id, skeletons, history.skeletons, '策略骨架');
      if (String(skeleton.version || skeleton.contract_version || '') !== assembly.skeleton.version) fail('骨架版本与引用不一致');
      if (!text(assembly.combination_method)) fail('组合成品缺少因子合成方法');
      const bindings = assembly.factor_bindings;
      if (!Array.isArray(bindings) || bindings.length < 2) fail('组合成品至少需要两个已绑定的不同因子');
      const factorIds = new Set();
      const boundFactors = bindings.map(binding => {
        if (!binding || !text(binding.factor_id) || factorIds.has(binding.factor_id)) fail('组合因子编号缺失或重复');
        if (typeof binding.weight !== 'number' || !Number.isFinite(binding.weight) || binding.weight === 0) fail('每个组合因子必须有明确的非零数值权重');
        factorIds.add(binding.factor_id);
        const factor = resolve(binding.factor_id, factors, history.factors, '因子');
        if (!text(factor.formula || factor.expression)) fail(`因子 ${binding.factor_id} 缺少计算定义`);
        return { ...factor, weight: binding.weight };
      });
      accepted.push({ productKey: product.id, name: product.name, version: product.version, definition: { ...product, skeletonDefinition: skeleton, factors: boundFactors } });
    } catch (error) { issues.push({ productKey: product?.id || null, message: error.message }); }
  }
  return { accepted, issues };
}
