import {pythonBundle} from './backtest/python-contract.mjs';
import { spawnSync } from 'node:child_process';
const text = value => typeof value === 'string' && value.trim() && !/^(待补充|待确定|待定义|TODO\b)/i.test(value.trim());
const fail = message => { throw Error(message); };
const compilePython = code => {
  if (typeof code !== 'string' || !code.trim() || /\.\.\.|待实现|TODO|pass\s*(#.*)?$/im.test(code)) return false;
  const result = spawnSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-X', 'utf8', '-c', 'import ast,sys; src=sys.stdin.read(); ast.parse(src); compile(src, "<generated>", "exec")'], { input: code, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  return result.status === 0;
};
const runnableStrategyCode = code => typeof code === 'string' && compilePython(code) && /def\s+build_strategy_signals\s*\(\s*context/.test(code);
const runnableFactorCode = factor => {
  const code = factor?.implementation?.code || factor?.code || '';
  const fn = factor?.implementation?.function_name || '';
  return typeof code === 'string' && compilePython(code) && /def\s+compute_[A-Za-z_]\w*\s*\(\s*data\s*,\s*as_of\s*[,)]/.test(code) && (String(fn).startsWith('compute_') || /def\s+compute_[A-Za-z_]\w*\s*\(/.test(code));
};
const runnableSignalContract = contract => {
  const outputs = Array.isArray(contract?.outputs) ? contract.outputs : [];
  return contract && typeof contract === 'object' && ['signal_date','execution_not_before','selected_codes','target_weights','orders_or_intents','risk_flags'].every(key => outputs.includes(key));
};
const validCombination = (product, assembly) => {
  const combination = product?.factor_combination;
  return (typeof combination === 'string' && combination.trim() && !/^待/.test(combination))
    || (combination && typeof combination === 'object' && text(combination.method) && text(combination.formula))
    || text(assembly?.combination_method);
};

// 只核对组合成品结构，绝不执行模型生成的代码。
export function buildCompletedStrategyProducts(result = {}, history = {}) {
  const accepted = [], issues = [], seen = new Set(), combinationSeen = new Set();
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
      if(product.kind==='python_strategy'){
        const definition=pythonBundle(product);
        accepted.push({productKey:definition.id,name:definition.name,version:definition.version,definition});
        continue;
      }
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
      if (!runnableStrategyCode(completed.implementation.code)) fail('组合成品代码缺少可运行的 build_strategy_signals 交易信号入口');
      if (!validCombination(completed, assembly)) fail('组合成品缺少因子组合公式');
      if (!runnableSignalContract(completed.signal_contract)) fail('组合成品交易信号合同缺少完整输出字段');
      if (!completed.signal_contract || typeof completed.signal_contract !== 'object') fail('组合成品缺少交易信号合同，不能证明可产生交易信号');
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
        if (!runnableFactorCode(factor)) fail(`因子 ${binding.factor_id} 缺少可运行的 compute_factor 代码`);
        return { ...factor, weight: binding.weight };
      });
      const strategyCode = String(completed.implementation.code);
      if (bindings.some(binding => !strategyCode.includes(String(binding.factor_id)))) fail('策略代码未引用全部已绑定因子');
      const combinationKey = JSON.stringify({ bindings: bindings.map(binding => ({ factor_id: binding.factor_id, weight: binding.weight, role: binding.role })).sort((a, b) => String(a.factor_id).localeCompare(String(b.factor_id))), ranking: completed.ranking, entry_rule: completed.entry_rule, exit_rule: completed.exit_rule, rebalance: completed.rebalance });
      if (combinationSeen.has(combinationKey)) fail('重复的因子、权重和交易规则组合，不创建重复完整策略');
      combinationSeen.add(combinationKey);
      const contractInputs = Array.isArray(completed.signal_contract.inputs) ? completed.signal_contract.inputs.map(String) : [];
      if (bindings.some(binding => !contractInputs.includes(String(binding.factor_id)))) fail('交易信号合同未声明全部已绑定因子');
      accepted.push({ productKey: completed.id, name: completed.name, version: completed.version, definition: { ...completed, skeletonDefinition: skeleton, factors: boundFactors, execution_status: 'awaiting_backtest_adapter', backtest_status: 'not_run', paper_status: 'blocked', code_status: 'generated', strategy_contract_version: 'mquant-engineer-strategy-v0.2.0' } });
    } catch (error) { issues.push({ productKey: product?.id || null, message: error.message }); }
  }
  if (!accepted.length && Array.isArray(rawProducts) && rawProducts.length) issues.push({ productKey: null, message: '严格策略模式：组合候选缺少交易信号合同、真实权重或完整策略代码，未生成等权兜底策略。' });
  return { accepted, issues };
}
