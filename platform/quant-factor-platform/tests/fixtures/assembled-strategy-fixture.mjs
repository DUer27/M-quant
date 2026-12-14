import { ASSEMBLED_CONTRACT_VERSION, ASSEMBLED_FACTOR_VARIANT, ASSEMBLED_FORMULA_SHA256, ASSEMBLED_SKELETON, ASSEMBLED_FACTORS } from '../../backtest/assembled-contract.mjs';

// 隔离验收样例。没有真实模型生成或投资绩效含义。
export function makeAssembledResult() {
  const factors = ASSEMBLED_FACTORS.map(factor => ({ id: factor.id, name: factor.name, formula: factor.formula,
    implementation: {language: 'python', function_name: `compute_${factor.id}`, code: `def compute_${factor.id}(data, as_of):\n    return data["${factor.id}"]`},
  }));
  const skeleton = { ...ASSEMBLED_SKELETON, universe: '沪深300逐日历史成分', ranking: '候选内截面平均百分位秩加权', rebalance: '每5交易日', risk: '等权、单股上限与剩余现金' };
  const product = {
    id: 'assembled_audit_v1', kind: 'assembled_strategy', name: '首版组合信号验收样例（非模型生成）', version: '1',
    signal_contract: { inputs: factors.map(factor=>factor.id), outputs: ['signal_date','execution_not_before','selected_codes','target_weights','orders_or_intents','risk_flags'], timing: { signalTime:'after_close',fillTime:'next_open' } },
    universe: '沪深300逐日历史成分；排除ST；上市满60交易日', ranking: '0.7*rank(trend_alignment)+0.2*rank(volume_price_confirmation)+0.1*(1-rank(crowding_risk))',
    rebalance: '每5交易日收盘后生成信号，之后交易日开盘执行', entry_rule: '拥挤风险不高于0.8的候选按组合分数取前2只，同分按代码升序', exit_rule: '调仓时退出未入选标的', risk: '最多2只、总仓位0.8、单股上限0.4，余下现金',
    assembly: { status: 'completed', skeleton: { id: skeleton.id, version: skeleton.version }, combination_method: 'weighted_sum', factor_bindings: [{ factor_id: 'trend_alignment', weight: 0.7 }, { factor_id: 'volume_price_confirmation', weight: 0.2 }, { factor_id: 'crowding_risk', weight: 0.1 }] },
    execution: {
      contractVersion: ASSEMBLED_CONTRACT_VERSION, frequency: '1d', factorVariant: ASSEMBLED_FACTOR_VARIANT, factorFormulaSha256: ASSEMBLED_FORMULA_SHA256,
      universe: { id: 'csi300', membership: 'point_in_time', excludeST: true, minListedTradingDays: 60 },
      factorInputs: factors.map(factor => ({ factorId: factor.id, sourceFactor: factor.id, direction: factor.id === 'crowding_risk' ? 'lower_is_better' : 'higher_is_better' })),
      normalization: 'average_percentile_rank', filters: [{ factorId: 'crowding_risk', operator: 'lte', value: 0.8 }],
      portfolio: { selectionCount: 2, maxHoldings: 2, targetExposure: 0.8, maxSingleWeight: 0.4, rebalanceEveryTradingDays: 5, allocation: 'equal_weight_with_cap_and_cash_remainder' },
      entry: { type: 'top_n' }, exit: { type: 'not_selected_on_rebalance' }, timing: { signalTime: 'after_close', fillTime: 'next_open', settlement: 'T+1' }, missingDataPolicy: 'block_run', tieBreak: 'security_ascending',
    },
    implementation: { language: 'python', function_name: 'build_strategy_signals', code: `def build_strategy_signals(context):
    frame = context["factor_frame"]
    """仅演算已登记日线因子；调用方负责时点和历史快照检查。"""
    fields = ["trend_alignment", "volume_price_confirmation", "crowding_risk"]
    if frame[fields].isna().any().any():
        raise ValueError("missing factor")
    candidates = frame.loc[frame["crowding_risk"] <= 0.8].copy()
    ranks = candidates[fields].rank(method="average", pct=True)
    candidates["score"] = 0.7*ranks[fields[0]] + 0.2*ranks[fields[1]] + 0.1*(1-ranks[fields[2]])
    return candidates.sort_values(["score", "code"], ascending=[False, True]).head(2)[["code", "score"]]
` },
  };
  return { meta: { mode: 'isolated_signal_audit', chars: 1, sourceCount: 1 }, factors, strategy: skeleton, strategies: [skeleton], strategy_products: [product], validation: ['仅验证第1—3步，不含真实模型调用、账户撮合和绩效'] };
}

export function makeSignalFixture() {
  const sessionDate = '2026-11-02', asOf = sessionDate + 'T18:30:00+08:00';
  const context = { sessionDate, asOf, sessionClose: sessionDate + 'T15:00:00+08:00', nextSessionOpen: '2026-11-03T09:30:00+08:00', phase: 'after_close', tradingDayIndex: 0, heldCodes: ['000004', '000005'], universe: { id: 'csi300', membership: 'point_in_time', excludeST: true, minListedTradingDays: 60, sessionDate, dataSnapshotId: 'synthetic-signal-fixture', availableAt: sessionDate + 'T15:00:00+08:00', codes: ['000001', '000002', '000003', '000004'] } };
  const rows = [[.9, .1, .3], [.5, .9, .3], [.1, .5, .3], [.4, .4, .9]].map((values, index) => ({ code: context.universe.codes[index], dataAsOf: context.sessionClose, availableAt: asOf, values: Object.fromEntries(['trend_alignment', 'volume_price_confirmation', 'crowding_risk'].map((field, i) => [field, values[i]])) }));
  const snapshot = { dataSnapshotId: context.universe.dataSnapshotId, variant: ASSEMBLED_FACTOR_VARIANT, sourceVersion: ASSEMBLED_FORMULA_SHA256, sessionDate, universeId: 'csi300', asOf, rows };
  return { context, snapshot };
}
