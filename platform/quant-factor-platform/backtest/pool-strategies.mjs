import {OHLCV_STRATEGIES} from './ohlcv-strategies.mjs';
// 策略池原有路线的执行登记。数据缺口与研究准入状态分开，不用其他策略代跑。
const root = 'outputs/sources/joinquant/scripts/';
const lcr = 'csi500_low_crowding_reversal_index_enhancement_';
export const POOL_STRATEGIES = Object.freeze([
  { id:lcr+'v0', name:'中证500低拥挤反转指数增强候选策略 v0', mode:'lcr_v0', universe:'csi500', topN:100, bufferN:100, source:root+'m_quant_csi500_low_crowding_reversal_index_enhancement.py', factors:{jq_lcr_active_reversal:.30,jq_lcr_low_crowding_resilience:.22,jq_lcr_residual_low_volatility:.18,jq_lcr_volume_stability:.15,jq_lcr_gap_risk_control:.10,jq_lcr_short_reversal:.05}, boundary:'固定原权重Top100研究回放；不使用未来收益标签选择权重或当日股票，不代表因子门禁或模拟盘准入通过' },
  { id:lcr+'v1', name:'中证500低拥挤反转指数增强候选策略 v1', mode:'lcr_v1', universe:'csi500', topN:15, bufferN:80, source:root+'build_csi500_lcr_v1_candidate.py', factors:{jq_lcr_volume_liquidity_balance:.35,jq_lcr_volume_stability:.25,jq_lcr_volume_stability_cap_neutral:.25,jq_lcr_volume_stability_residual:.15}, boundary:'固定v1研究规则：25%流动性过滤、开放分层、市值桶配额及Buffer80；原候选规则的历史回放，不作为独立样本外证明' },
  { id:lcr+'v2', name:'中证500低拥挤反转指数增强试验版 v2（固定名单版）', mode:'lcr_fixed_dynamic', universe:'fixed_research', topN:15, bufferN:80, source:'outputs/position-stress/scripts/position_stress_lab.py', factors:{mean_reversion_score:1}, boundary:'固定最新名单的执行试验，具有事后选样偏差；不作为历史中证500动态选股业绩' },
  { id:lcr+'v2_1', name:'中证500低拥挤反转指数增强试验版 v2.1（动态池修正版）', mode:'lcr_pool_dynamic', universe:'csi500', topN:15, bufferN:80, source:'outputs/position-stress/scripts/position_stress_lab.py', factors:{low_crowding_reversal_score:1}, boundary:'沿用本地OHLCV代理公式与动态持仓规则；不冒充JoinQuant原生因子回测；历史成分按真实切片可见时点提供' },
  ...OHLCV_STRATEGIES,
]);
export const poolStrategy = id => POOL_STRATEGIES.find(item=>item.id===id);
export const POOL_VARIANT = 'pool_original_rules_account_v1';
export const POOL_DEFERRED = Object.freeze({
  capital_follow_v0:{stage:'skipped_missing_data',code:'HISTORICAL_CAPITAL_FLOW_REQUIRED',reason:'按本次要求暂跳过：未找到可供逐日执行的历史个股资金流明细。旧结果包不作为历史资金输入。'},
  money_flow_kline_confirmation_v0:{stage:'skipped_missing_data',code:'HISTORICAL_CAPITAL_FLOW_REQUIRED',reason:'按本次要求暂跳过：缺少历史个股资金流明细及其可得时点。'},
  jq_quality_profit_liquidity_v1:{stage:'skipped_missing_data',code:'POINT_IN_TIME_FINANCIALS_REQUIRED',reason:'按本次要求暂跳过：缺少按公告时点可见的历史财报提供者。'},
  structured_reversal_csi500_v1:{stage:'awaiting_data',code:'HISTORICAL_10M_REQUIRED',reason:'未找到真实10分钟因子切片，不能用日线或低拥挤反转因子替代。'},
  akshare_index_enhancement_volume_confirmation_v0:{stage:'definition_incomplete',code:'STRATEGY_RULES_REQUIRED',reason:'此记录为严格因子复测路线，当前没有通过后保留的score_col和完整组合规则，尚不能构造独立交易策略。'},
  market_capital_regime_position:{stage:'module_only',code:'BASE_STRATEGY_REQUIRED',reason:'此记录为仓位乘数模块，需要指定叠加的基础策略；原脚本还包含115%仓位，现有现金账户不支持该杠杆。'},
  huafu_emotion_weighted_kline:{stage:'definition_incomplete',code:'STRATEGY_RULES_REQUIRED',reason:'此记录只定义了部分单根K线观察逻辑，调仓周期及完整研报规则未定；完整240日版本已有独立的K线辅助确认策略。'},
  akshare_regime_switch_contraction_mean_reversion_v1:{stage:'awaiting_data',code:'REGIME_COMPONENT_INPUTS_REQUIRED',reason:'原路线目前保存的是组件交易结果和最新信号；缺少本次区间可逐日重算的完整组件因子、历史股票池和市场状态输入，不能将旧收益曲线作为新交易回测。'},
});
