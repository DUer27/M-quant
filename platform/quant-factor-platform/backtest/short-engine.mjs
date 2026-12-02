import {VALIDATION_STRATEGY as STRATEGY,FEE_RULES,validateShortConfig,validateShortData} from './short-data.mjs';
import {accountSteps,feeFor,ACCOUNT_ENGINE_VERSION} from './account-engine.mjs';
export {feeFor};
export const SHORT_ENGINE_VERSION=ACCOUNT_ENGINE_VERSION;
export function runShortBacktest(snapshot,input={},identity={},onProgress=()=>{}){
  const config=validateShortConfig(input),data=validateShortData(snapshot,config);
  const runner=accountSteps({snapshot,data,config,strategy:STRATEGY,rules:FEE_RULES,identity,onProgress,signalMode:'previous_close',portfolio:{targetExposure:STRATEGY.targetWeight,maxSingleWeight:STRATEGY.targetWeight,rebalanceEveryTradingDays:STRATEGY.rebalanceDays}});
  let step=runner.next();
  while(!step.done){
    const day=step.value.date,index=data.historyDates.indexOf(day),prior=data.historyDates[index-STRATEGY.lookback];
    if(!prior)throw Error('信号预热不足');
    const ranked=STRATEGY.symbols.filter(code=>data.bars[code][day].tradestatus==='1').map(code=>({code,score:data.bars[code][day].close/data.bars[code][prior].close-1})).sort((a,b)=>b.score-a.score||a.code.localeCompare(b.code));
    const selected=ranked[0]?.score>0?ranked[0].code:null;
    step=runner.next({status:'signals_ready',selectedCodes:selected?[selected]:[],rankedCandidates:ranked,message:selected?'10日动量最高且为正，目标配置90%：'+selected:'三个候选动量均非正，目标持有现金'});
  }
  return step.value;
}
