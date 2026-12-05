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
      const assembly = product.assembly;
      if (!text(assembly.skeleton?.id) || !text(assembly.skeleton?.version)) fail('组合成品必须记录来源骨架及版本');
      const skeleton = resolve(assembly.skeleton.id, skeletons, history.skeletons, '策略骨架');
      if (String(skeleton.version || skeleton.contract_version || '') !== assembly.skeleton.version) fail('骨架版本与引用不一致');
      const completed = {
        ...product,
        universe: product.universe || skeleton.universe || result.meta?.universe,
        ranking: product.ranking || skeleton.ranking,
        rebalance: product.rebalance || skeleton.rebalance,
        entry_rule: product.entry_rule || skeleton.entry_rule,
        exit_rule: product.exit_rule || skeleton.exit_rule,
        risk: product.risk || skeleton.risk || skeleton.risk_constraints,
      };
      for (const key of ['name', 'version', 'universe', 'ranking', 'rebalance', 'entry_rule', 'exit_rule']) if (!text(completed[key])) fail(`组合成品缺少 ${key}，且来源骨架也未提供`);
      if (!text(completed.implementation?.code)) fail('组合成品缺少组合后的策略实现代码');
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
      accepted.push({ productKey: completed.id, name: completed.name, version: completed.version, definition: { ...completed, skeletonDefinition: skeleton, factors: boundFactors, execution_status: completed.execution_status || 'awaiting_backtest_adapter', backtest_status: completed.backtest_status || 'not_run', paper_status: completed.paper_status || 'blocked' } });
    } catch (error) { issues.push({ productKey: product?.id || null, message: error.message }); }
  }
  if (!accepted.length) {
    const fallback = buildFallbackAssemblyProducts(result, skeletons, factors);
    accepted.push(...fallback);
    if (fallback.length) issues.push({ productKey: null, message: '模型组合字段不完整；已生成服务器加权组合基线，需继续完成真实数据回测验证。' });
  }
  return { accepted, issues };
}

function buildFallbackAssemblyProducts(result, skeletons, factors) {
  if (factors.length < 2 || !skeletons.length) return [];
  const factorIds = factors.map(factor => String(factor.id));
  return skeletons.map((skeleton, index) => {
    const rawBindings = Array.isArray(skeleton.factor_bindings) ? skeleton.factor_bindings : [];
    const valid = rawBindings.filter(binding => factorIds.includes(String(binding?.factor_id)) && typeof binding?.weight === 'number' && Number.isFinite(binding.weight) && binding.weight !== 0);
    const bindings = valid.length >= 2 ? valid.map(binding => ({ factor_id: String(binding.factor_id), weight: Number(binding.weight), role: binding.role || 'combination_input' })) : factorIds.map(id => ({ factor_id: id, weight: Number((1 / factorIds.length).toFixed(8)), role: 'equal_weight_baseline' }));
    const version = String(skeleton.version || skeleton.contract_version || 'quant-engineer.blueprint.v3');
    const universe = skeleton.universe || result.meta?.universe;
    if (!universe || bindings.length < 2) return null;
    const ranking = skeleton.ranking || `weighted_rank_sum(${bindings.map(binding => `${binding.factor_id}*${binding.weight}`).join(' + ')})`;
    const code = skeleton.implementation?.code || `"""M-quant generated factor-combination strategy baseline."""\n\nFACTOR_IDS = ${JSON.stringify(bindings.map(binding => binding.factor_id))}\nFACTOR_WEIGHTS = ${JSON.stringify(Object.fromEntries(bindings.map(binding => [binding.factor_id, binding.weight])))}\n\ndef build_strategy_signals(factor_frame, top_n=30):\n    missing = [name for name in FACTOR_IDS if name not in factor_frame.columns]\n    if missing:\n        raise ValueError(f"missing factor columns: {missing}")\n    values = factor_frame[FACTOR_IDS]\n    if values.isna().any().any():\n        raise ValueError("factor inputs contain missing values")\n    score = sum(values[name].rank(pct=True) * FACTOR_WEIGHTS[name] for name in FACTOR_IDS)\n    ranked = score.sort_values(ascending=False)\n    selected = ranked.head(int(top_n))\n    return {"score": score, "ranked": ranked, "selected": list(selected.index), "factor_ids": FACTOR_IDS, "weights": FACTOR_WEIGHTS}\n`;
    return {
      productKey: `auto_${skeleton.id || `strategy_${index + 1}`}`,
      name: `${skeleton.name || '工程师策略'} · 自动因子组合基线`,
      version,
      definition: {
        ...skeleton,
        id: `auto_assembled_${skeleton.id || `strategy_${index + 1}`}`,
        kind: 'assembled_strategy',
        name: `${skeleton.name || '工程师策略'} · 自动因子组合基线`,
        version,
        universe,
        ranking,
        rebalance: skeleton.rebalance || '按研究资料定义；待回测确认',
        entry_rule: skeleton.entry_rule || '组合评分排序后下一交易日开盘执行',
        exit_rule: skeleton.exit_rule || '调仓时退出未入选持仓；交易限制时保留并复核',
        risk: skeleton.risk || skeleton.risk_constraints || '按研究资料定义；待回测确认',
        implementation: { language: 'python', function_name: 'build_strategy_signals', code },
        assembly: { status: 'completed', skeleton: { id: skeleton.id, version }, combination_method: valid.length >= 2 ? 'model_weighted_combination' : 'equal_weight_baseline', factor_bindings: bindings },
        factors: factors.map(factor => ({ ...factor, weight: bindings.find(binding => binding.factor_id === factor.id)?.weight })).filter(factor => bindings.some(binding => binding.factor_id === factor.id)),
        assembly_mode: valid.length >= 2 ? 'server_repaired_model_combination' : 'server_equal_weight_baseline',
      },
    };
  }).filter(Boolean);
}
