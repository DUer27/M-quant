import {KLINE_STRATEGY_SPEC,deepFreeze} from '../spec.mjs';
import {createCorePriceAdapter,CORE_PRICE_ADAPTER} from './core-volume-price.mjs';
import {averageRanks} from '../kline-factors.mjs';
export const KLINE_ADAPTER=deepFreeze({...CORE_PRICE_ADAPTER,id:KLINE_STRATEGY_SPEC.id,variant:KLINE_STRATEGY_SPEC.variant,
  requiredFactors:['kline_event_score','weighted_kline_score','emotion_coefficient_240d','trend_context','distribution_risk'],source:KLINE_STRATEGY_SPEC.source,
  note:'复用项目K线原脚本的240日窗口、入场门槛和候选内排名；仅输出信号，账户由共用引擎执行。'});
export function rankKlineCandidates(rows){
  const eligible=rows.filter(({values:v})=>v.weighted_kline_score>=.62&&v.trend_context>=.45&&v.distribution_risk<=.62);
  const weights=KLINE_STRATEGY_SPEC.factorWeights,ranks=Object.fromEntries(Object.keys(weights).map(key=>[key,averageRanks(eligible,key)]));
  return eligible.map(row=>({code:row.code,score:Object.entries(weights).reduce((sum,[key,weight])=>sum+weight*ranks[key].get(row.code),0)})).sort((a,b)=>b.score-a.score||a.code.localeCompare(b.code));
}
export function createKlineConfirmationAdapter(options={}){
  return createCorePriceAdapter({...options,config:{...options.config,strategy:{id:KLINE_STRATEGY_SPEC.id,version:'v1',variant:KLINE_STRATEGY_SPEC.variant,...options.config?.strategy}},strategySpec:KLINE_STRATEGY_SPEC,adapterSpec:KLINE_ADAPTER,selectCandidates:rankKlineCandidates});
}
