// 仅供接口结构验收，不执行代码，不构成真实因子、行情或回测绩效。
export function makeProductResult(name = '接口测试组合成品') {
  const skeleton = { id: 'test_skeleton', version: '1', name: '测试骨架', universe: '测试池', ranking: '组合分数', rebalance: '周频', risk: '仅测试', factor_inputs:['f1','f2'],factor_bindings:[{factor_id:'f1',weight:0.6},{factor_id:'f2',weight:0.4}],factor_combination:'weighted_sum' };
  const product = {
    id: 'test_product', kind: 'assembled_strategy', name, version: '1',
    universe: '测试池', ranking: '0.6 * f1 + 0.4 * f2', factor_combination: { method: 'weighted_sum', formula: '0.6*f1+0.4*f2' }, rebalance: '周频',
    entry_rule: '测试入场', exit_rule: '测试退出', risk: '仅测试', factor_combination: { method: 'weighted_sum', formula: '0.6*f1+0.4*f2' },
    signal_contract: { inputs: ['f1','f2'], outputs: ['signal_date','execution_not_before','selected_codes','target_weights','orders_or_intents','risk_flags'], timing: { signalTime: 'after_close', fillTime: 'next_open' } },
    assembly: { status: 'completed', skeleton: { id: skeleton.id, version: skeleton.version }, combination_method: 'weighted_sum', factor_bindings: [{ factor_id: 'f1', weight: 0.6 }, { factor_id: 'f2', weight: 0.4 }] },
    implementation: { language: 'python', function_name: 'build_strategy_signals', code: 'def build_strategy_signals(context):\n    factor_frame = context["factor_frame"]\n    return {"signal_date": context["signal_date"], "execution_not_before": context["execution_not_before"], "selected_codes": list(factor_frame.index), "target_weights": {str(code): 0.5 for code in factor_frame.index}, "factor_scores": {str(code): 0.6 * factor_frame.loc[code, "f1"] + 0.4 * factor_frame.loc[code, "f2"] for code in factor_frame.index}, "orders_or_intents": [], "risk_flags": []}' },
  };
  return { meta: { chars: 10, sourceCount: 1, mode: 'test_only' }, insights: [], validation: [],
    factors: [{ id: 'f1', name: '测试因子甲', formula: 'test_x', implementation: { function_name: 'compute_f1', code: 'def compute_f1(data, as_of):\n    return data["test_x"]' } }, { id: 'f2', name: '测试因子乙', formula: 'test_y', implementation: { function_name: 'compute_f2', code: 'def compute_f2(data, as_of):\n    return data["test_y"]' } }],
    strategy: skeleton, strategies: [skeleton], strategy_products: [product] };
}
