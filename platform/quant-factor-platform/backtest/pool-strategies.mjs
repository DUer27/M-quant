import {OHLCV_STRATEGIES} from './ohlcv-strategies.mjs';
// 策略池原有路线的执行登记。数据缺口与研究准入状态分开，不用其他策略代跑。
const root = 'outputs/sources/joinquant/scripts/';
const lcr = 'csi500_low_crowding_reversal_index_enhancement_';
export const POOL_STRATEGIES = Object.freeze([
  { id:lcr+'v0', name:'中证500低拥挤反转指数增强候选策略 v0', mode:'lcr_v0', universe:'csi500', topN:100, bufferN:100, source:root+'m_quant_csi500_low_crowding_reversal_index_enhancement.py', factors:{jq_lcr_active_reversal:.30,jq_lcr_low_crowding_resilience:.22,jq_lcr_residual_low_volatility:.18,jq_lcr_volume_stability:.15,jq_lcr_gap_risk_control:.10,jq_lcr_short_reversal:.05}, boundary:'固定原权重Top100研究回放；不使用未来收益标签选择权重或当日股票，不代表因子门禁或模拟盘准入通过' },
  { id:lcr+'v1', name:'中证500低拥挤反转指数增强候选策略 v1', mode:'lcr_v1', universe:'csi500', topN:15, bufferN:80, source:root+'build_csi500_lcr_v1_candidate.py', factors:{jq_lcr_volume_liquidity_balance:.35,jq_lcr_volume_stability:.25,jq_lcr_volume_stability_cap_neutral:.25,jq_lcr_volume_stability_residual:.15}, boundary:'固定v1研究规则：25%流动性过滤、开放分层、市值桶配额及Buffer80；原候选规则的历史回放，不作为独立样本外证明' },
  { id:lcr+'v2', name:'中证500低拥挤反转指数增强试验版 v2（固定名单版）', mode:'lcr_fixed_dynamic', universe:'fixed_research', topN:15, bufferN:80, source:'outputs/position-stress/scripts/position_stress_lab.py', factors:{mean_reversion_score:1}, boundary:'固定最新名单的执行试验，具有事后选样偏差；不作为历史中证500动态选股业绩' },
  { id:lcr+'v2_1', name:'中证500低拥挤反转指数增强试验版 v2.1（动态池修正版）', mode:'lcr_pool_dynamic', universe:'csi500', topN:15, bufferN:80, source:'outputs/position-stress/scripts/position_stress_lab.py', factors:{low_crowding_reversal_score:1}, boundary:'复用原add_strategy_scores公式与动态持仓规则，仅向后沿用已观测的中证500历史切片；缺起始历史成分时阻断，不使用全A代理池，不冒充JoinQuant原生因子回测' },
  ...OHLCV_STRATEGIES,
  {id:'jq_quality_profit_liquidity_v1',name:'JQ质量利润流动性策略 v1',mode:'original_rank',universe:'csi300',benchmarkId:'000300.XSHG',topN:30,bufferN:30,minCrossSection:80,
    source:root+'m_quant_jq_quality_profit_liquidity_strategy_backtest.py',factors:{profit_growth_jq:.40,quality_growth_jq:.35,liquidity_quality_jq:.25},
    requiredEvidence:['pointInTimeFinancials'],missingInputCode:'POINT_IN_TIME_FINANCIALS_REQUIRED',
    boundary:'复用原三个因子及截面平均百分位评分、Top30，每5日调仓；财务必须为当时已公告版本及原指标口径。账户费用替换研究中的固定费率，不叠加旧成本。'},
  {id:'capital_follow_v0',name:'资金跟随策略 v0',mode:'original_rank',universe:'csi300',benchmarkId:'000300.XSHG',topN:30,bufferN:30,minCrossSection:80,
    source:root+'m_quant_capital_follow_strategy_backtest.py',factors:{capital_follow_signal:.40,active_large_order_accumulation:.25,main_force_alignment:.20,capital_overheat_risk:-.25},
    entryRules:{capital_follow_signal:{min:.58},active_large_order_accumulation:{min:.55},main_force_alignment:{min:.50},capital_overheat_risk:{max:.78}},
    requiredEvidence:['historicalCapitalFlow'],missingInputCode:'HISTORICAL_CAPITAL_FLOW_REQUIRED',
    boundary:'原资金跟随准入阈值、过滤后截面平均百分位评分及Top30，每5日调仓；资金流分类、单位与可见时点须证明，日线不能代替资金流。账户费用替换研究固定费率。'},
  {id:'money_flow_kline_confirmation_v0',name:'主力资金广度K线确认策略 v0',mode:'original_rank',universe:'csi300',benchmarkId:'000300.XSHG',topN:30,bufferN:30,minCrossSection:80,
    source:root+'m_quant_money_flow_kline_confirmation_strategy_backtest_20260709.py',factors:{main_force_alignment:.25,capital_source_count:.20,capital_follow_signal:.20,institutional_contra_divergence:.15,kline_event_score:.10,active_large_order_accumulation:.10,capital_overheat_risk:-.20},
    entryRules:{main_force_alignment:{min:.55},capital_source_count:{min:2},capital_follow_signal:{min:.55},capital_overheat_risk:{max:.72},kline_event_score:{min:0}},
    requiredEvidence:['historicalCapitalFlow'],missingInputCode:'HISTORICAL_CAPITAL_FLOW_REQUIRED',
    boundary:'原主力资金广度与K线准入、过滤后截面平均百分位评分及Top30，每5日调仓；不读取未来收益标签，资金流必须有真实来源与口径证明。账户费用替换研究固定费率。'},
  { id:'akshare_regime_switch_contraction_mean_reversion_v1', name:'AkShare本地高低波动切换策略 v1', mode:'ohlcv_rank', universe:'csi300',
    variant:'regime_csi300_expanding_qcut_no_future_v1', benchmarkId:'000300.XSHG', topN:20,bufferN:20,maxSingleWeight:.05,
    source:'outputs/sources/akshare/scripts/build_akshare_regime_switch_strategy.py', factors:{regime_component_score:1},
    boundary:'原两组件和分层路由，明确修复原全样本qcut未来泄漏为截至当日的扩展分位。此口径有独立variant，不复现事后研究收益；每日历史沪深300，中流动性，最多Top20及单股5%，每5日调仓，次日开盘执行。' },
]);
export const poolStrategy = id => POOL_STRATEGIES.find(item=>item.id===id);
export const POOL_VARIANT = 'pool_original_rules_account_v1';
export const POOL_DEFERRED = Object.freeze({
  akshare_index_enhancement_volume_confirmation_v0:{stage:'definition_incomplete',code:'STRATEGY_RULES_REQUIRED',reason:'此记录为严格因子复测路线，当前没有通过后保留的score_col和完整组合规则，尚不能构造独立交易策略。'},
  market_capital_regime_position:{stage:'module_only',code:'BASE_STRATEGY_REQUIRED',reason:'此记录为仓位乘数模块，需要指定叠加的基础策略；原脚本还包含115%仓位，现有现金账户不支持该杠杆。'},
  huafu_emotion_weighted_kline:{stage:'definition_incomplete',code:'STRATEGY_RULES_REQUIRED',reason:'此记录只定义了部分单根K线观察逻辑，调仓周期及完整研报规则未定；完整240日版本已有独立的K线辅助确认策略。'},
});
