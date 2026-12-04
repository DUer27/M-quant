import {accountSteps} from './account-engine.mjs';
import {prepareLongConfig,auditLongData,blocked} from './long-data.mjs';
import {feesOnDate,historicalExecutionRule,HISTORICAL_RULE_VERSION} from './market-rules.mjs';
import {createCorePriceAdapter} from './adapters/core-volume-price.mjs';
import {FIRST_STRATEGY_SPEC} from './spec.mjs';

export async function runLongBacktest(store,input={},identity={},onProgress=()=>{}){
  const prepared=prepareLongConfig(input),config=prepared.config;
  if(!identity.snapshotId)throw blocked('年度任务必须固定快照ID');
  const data=auditLongData(store,config,{onProgress});
  const access={async getFactorsAsOf(q){
    const codes=data.universes[q.sessionDate];
    if(q.dataSnapshotId!==identity.snapshotId||q.strategyId!==FIRST_STRATEGY_SPEC.id||q.universeId!==config.universe.id
      ||q.asOf!==q.sessionDate+'T18:30:00+08:00'||!codes||q.codes.length!==codes.length||q.codes.some((c,i)=>c!==codes[i]))throw blocked('年度因子接口拒绝跨时点、跨截面或跨快照读取');
    return {dataSnapshotId:identity.snapshotId,variant:FIRST_STRATEGY_SPEC.variant,sessionDate:q.sessionDate,universeId:config.universe.id,asOf:q.asOf,
      sourceVersion:store.meta.formula.formulaSha256,rows:store.loadDay(q.sessionDate).factors.map(r=>({...r,dataAsOf:q.sessionDate+'T15:00:00+08:00'}))};
  }};
  const adapter=createCorePriceAdapter({config,dataAccess:access,allowVerifiedUndefinedFactors:true});adapter.initialize({dataSnapshotId:identity.snapshotId});
  const strategy={...FIRST_STRATEGY_SPEC,symbols:Object.keys(store.stocks).sort(),boundary:'连续年度真实历史快照；原策略量价重建版，价格指数基准；税费及撮合假设见报告'};
  const rules=day=>feesOnDate(day,{commissionRate:config.costs.commissionRate,minimumCommission:config.costs.minimumCommission,slippageBps:config.costs.slippageBps});
  const runner=accountSteps({snapshot:{stocks:store.stocks},data,strategy,portfolio:config.portfolio,rules,executionRule:historicalExecutionRule,
    config:{start:data.dates[0],end:data.dates.at(-1),initialCash:config.account.initialCash,statistics:config.statistics,corporateActions:config.corporateActions},
    identity,onProgress:progress=>onProgress({...progress,phase:'running'}),signalMode:'first_close'});
  let step=runner.next();while(!step.done){
    const ctx=step.value,date=ctx.date;
    const result=await adapter.onBar({asOf:date+'T18:30:00+08:00',sessionDate:date,sessionClose:date+'T15:00:00+08:00',
      nextSessionOpen:ctx.nextSessionDate+'T09:30:00+08:00',phase:'after_close',tradingDayIndex:ctx.tradingDayIndex,heldCodes:ctx.heldCodes,
      universe:{id:config.universe.id,membership:'point_in_time',dataSnapshotId:identity.snapshotId,sessionDate:date,availableAt:date+'T15:00:00+08:00',codes:data.universes[date]}});
    step=runner.next(result.status==='not_due'?result:{...result,selectedCodes:result.rebalanceSignals.selectedCodes});
  }
  return {...step.value,config,configHash:prepared.configHash,actualRange:{...step.value.actualRange,requestedStart:config.period.start,requestedEnd:config.period.end},
    yearly:step.value.periods.yearly,
    provenance:{...step.value.provenance,sourceName:'历史沪深北全A冻结快照 / '+FIRST_STRATEGY_SPEC.id,
      fractionalSharePolicy:config.corporateActions.fractionalSharePolicy,fractionalAllocation:step.value.corporateActions.fractionalAllocation,
      undefinedFactorPolicy:'连续20日有证据停牌且成交量额为0导致的原公式NaN保留为null，按原始准入门槛不入选；不删除证券、不补因子值',
      ruleVersion:HISTORICAL_RULE_VERSION,formulaSha256:store.meta.formula.formulaSha256,
      executionModel:'原价日线、收盘后信号、次交易日开盘代理撮合、T+1；沪深北证券按当日明确价格限制执行；信号日已知成交量1%上限；年度边界不清仓，期末按市值及应收红利估值',
      calendarYears:store.meta.calendarYears,continuousAcrossYears:true,dataModel:'SQLite按交易日读取，最多缓存3日；逐年统计不重置账户、现金或调仓计数'}};
}
