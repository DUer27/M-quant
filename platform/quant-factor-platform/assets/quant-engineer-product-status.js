const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const defined = value => typeof value === 'string' && value.trim() && !/^(待补充|待确定|待定义|待解析|TODO\b)/i.test(value.trim());

// 仅识别定义结构是否完整，不执行生成代码，也不宣称已通过交易回测。
export function assessStrategyProduct(product) {
  const row = object(product), definition = object(row?.definition), issues = [];
  const missing = (field, message) => issues.push({ field, message });
  if (!defined(row?.id)) missing('id', '缺少记录编号，无法定位原始记录');
  if (!definition) {
    missing('definition', '缺少策略定义，需要从已保存的分析结果中补齐');
    return { complete: false, label: '记录待补齐', issues };
  }
  if (definition.kind === 'python_strategy') {
    if (definition.contractVersion !== 'mquant.python-strategy.v1') missing('contractVersion', 'Python 策略协议版本不支持');
    for (const field of ['id', 'name', 'version']) if (!defined(definition[field])) missing(field, 'Python 策略缺少 ' + field);
    if (definition.implementation?.language !== 'python' || !defined(definition.implementation?.code)) missing('implementation', '缺少完整 Python 源码');
    if (row.executionReadiness?.stage === 'python_bundle_invalid') missing('implementation', row.executionReadiness.label);
    return { complete: !issues.length, label: issues.length ? 'Python 策略待补齐' : 'Python 日线策略', issues };
  }
  const assembly = object(definition.assembly);
  if (definition.kind !== 'assembled_strategy') missing('kind', '尚未声明为完整组合策略，当前保留为骨架或草案');
  if (!assembly) {
    missing('assembly', '缺少组合定义：需明确来源骨架及版本、因子合成方法、因子绑定和权重');
  } else {
    if (assembly.status !== 'completed') missing('assembly.status', '因子与骨架尚未完成装配');
    if (!defined(assembly.skeleton?.id)) missing('assembly.skeleton.id', '缺少来源骨架编号');
    if (!defined(assembly.skeleton?.version)) missing('assembly.skeleton.version', '缺少来源骨架版本');
    if (!defined(assembly.combination_method)) missing('assembly.combination_method', '缺少因子合成方法');
    const bindings = assembly.factor_bindings;
    if (!Array.isArray(bindings) || bindings.length < 2) {
      missing('assembly.factor_bindings', '缺少至少两个不同因子的绑定及明确权重');
    } else {
      const ids = new Set();
      for (const [index, binding] of bindings.entries()) {
        if (!defined(binding?.factor_id) || ids.has(binding.factor_id)) missing(`assembly.factor_bindings.${index}.factor_id`, `第${index + 1}个绑定缺少有效因子编号，或与其他因子重复`);
        else ids.add(binding.factor_id);
        if (typeof binding?.weight !== 'number' || !Number.isFinite(binding.weight) || binding.weight === 0) missing(`assembly.factor_bindings.${index}.weight`, `第${index + 1}个因子缺少明确的非零数值权重`);
      }
    }
  }
  const fields = { name: '策略名称', version: '成品版本', universe: '股票池', ranking: '排序逻辑', rebalance: '调仓规则', entry_rule: '入场规则', exit_rule: '退出规则' };
  for (const [field, label] of Object.entries(fields)) if (!defined(definition[field])) missing(field, `${label}尚未定义完整`);
  if (!defined(definition.implementation?.code)) missing('implementation.code', '缺少组合后的策略实现代码');
  return {
    complete: issues.length === 0,
    label: issues.length === 0 ? '组合已完成' : !assembly ? '骨架或草案 · 待补齐' : '组合定义待补齐',
    issues,
  };
}
