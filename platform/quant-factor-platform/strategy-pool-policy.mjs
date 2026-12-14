// 用户明确移出策略池的研究模块；保留原研究定义和历史报告，不作为独立策略返回。
export const RESEARCH_ONLY_STRATEGY_IDS=Object.freeze([
  'akshare_index_enhancement_volume_confirmation_v0',
  'market_capital_regime_position',
  'huafu_emotion_weighted_kline',
  'structured_reversal_csi500_v1',
]);
const researchOnly=new Set(RESEARCH_ONLY_STRATEGY_IDS);
export const isStrategyPoolId=id=>typeof id==='string'&&id.length>0&&!researchOnly.has(id);
export const isStrategyPoolEntry=row=>isStrategyPoolId(row?.id);
