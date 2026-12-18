// 用户明确移出策略池的研究模块；保留原研究定义和历史报告，不作为独立策略返回。
export const RESEARCH_ONLY_STRATEGY_IDS=Object.freeze([
  'akshare_index_enhancement_volume_confirmation_v0',
  'market_capital_regime_position',
  'huafu_emotion_weighted_kline',
  'daban_pytdx_v2_imported',
  'macd_momentum_imported',
  'qe_product_26941228-2636-459d-8194-ea87b505a3f8',
  'qe_product_796ceb78-a319-4d91-bd33-178d8de96c10',
]);
const researchOnly=new Set(RESEARCH_ONLY_STRATEGY_IDS);
export const isStrategyPoolEntry=row=>typeof row?.id==='string'&&row.id.length>0&&!researchOnly.has(row.id);
