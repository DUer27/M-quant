import {accountSteps} from './account-engine.mjs';
import {prepareLongConfig,auditLongDataAsync,blocked} from './long-data.mjs';
import {feesOnDate,historicalExecutionRule,HISTORICAL_RULE_VERSION} from './market-rules.mjs';
import {createCorePriceAdapter} from './adapters/core-volume-price.mjs';
import {createKlineConfirmationAdapter} from './adapters/kline-confirmation.mjs';
import {adjustKlineHistory,computeKlineFromHistories,KLINE_FORMULA_SHA256} from './kline-factors.mjs';
import {FIRST_STRATEGY_SPEC,KLINE_STRATEGY_SPEC,dailyStrategySpec} from './spec.mjs';

export async function runLongBacktest(store,input={},identity={},onProgress=()=>{}){
  const prepared=prepareLongConfig(input),config=prepared.config;
  if(!identity.snapshotId)throw blocked('年度任务必须固定快照ID');
  const strategySpec=dailyStrategySpec(config.strategy.id),sourceFactors=strategySpec.id===FIRST_STRATEGY_SPEC.id;
  if(!sourceFactors&&strategySpec.id!==KLINE_STRATEGY_SPEC.id)throw blocked(`年度执行器缺少策略 ${strategySpec.id} 的因子计算入口`,'STRATEGY_ADAPTER_REQUIRED');
  const data=await auditLongDataAsync(store,config,{onProgress,factorMode:sourceFactors?'snapshot':'computed'});
  const formulaSha256=sourceFactors?store.meta.formula.formulaSha256:KLINE_FORMULA_SHA256;
  if(!sourceFactors)data.audit={...data.audit,factorMode:'computed',formula:{formulaSha256,source:strategySpec.source,sourceScriptSha256:strategySpec.sourceScriptSha256,window:240,minPeriods:120}};
  const access={async getFactorsAsOf(q){
    const codes=data.universes[q.sessionDate];
    if(q.dataSnapshotId!==identity.snapshotId||q.strategyId!==strategySpec.id||q.universeId!==config.universe.id
      ||q.asOf!==q.sessionDate+'T18:30:00+08:00'||!codes||q.codes.length!==codes.length||q.codes.some((c,i)=>c!==codes[i]))throw blocked('年度因子接口拒绝跨时点、跨截面或跨快照读取');
    let rows;
    if(sourceFactors)rows=store.loadDay(q.sessionDate).factors;
    else{
      let processed=0;
      // 每次只装入一只证券的当时历史，沿用相同复权与K线公式，不持有全A三年行情副本。
      const histories=new Proxy({}, {get:(_target,code)=>{
        const stock=store.stocks[code],raw=store.loadHistoryWindow(code,q.sessionDate,store.calendar.length).reverse();
        const expected=store.calendar.filter(day=>day>=stock.ipoDate&&day<=q.sessionDate&&(!stock.outDate||day<stock.outDate));
        if(raw.length<121||raw.length!==expected.length||raw.some((bar,index)=>bar.date!==expected[index]||bar.code!==code))throw blocked(`${code} ${q.sessionDate} K线窗口不足或历史交易日缺失`,'KLINE_HISTORY_REQUIRED');
        if(++processed%100===0)onProgress({phase:'computing_factors',date:q.sessionDate,processed:data.dates.indexOf(q.sessionDate),total:data.dates.length,symbolsProcessed:processed,symbolsTotal:codes.length});
        // 预热只计算OHLCV；运行区间的ST及交易状态已由年度行情核验逐日检查。
        return adjustKlineHistory(raw.map(bar=>({...bar,code:stock.security})),stock,q.sessionDate,code,{allowUnknownSTBefore:data.dates[0]});
      }});
      rows=computeKlineFromHistories(histories,q.sessionDate,codes).rows.map(row=>({...row,availableAt:q.asOf}));
    }
    return {dataSnapshotId:identity.snapshotId,variant:strategySpec.variant,sessionDate:q.sessionDate,universeId:config.universe.id,asOf:q.asOf,
      sourceVersion:formulaSha256,rows:rows.map(r=>({...r,dataAsOf:q.sessionDate+'T15:00:00+08:00'}))};
  }};
  const adapter=sourceFactors?createCorePriceAdapter({config,dataAccess:access,allowVerifiedUndefinedFactors:true}):createKlineConfirmationAdapter({config,dataAccess:access});adapter.initialize({dataSnapshotId:identity.snapshotId});
  const strategy={...strategySpec,symbols:Object.keys(store.stocks).sort(),boundary:'连续年度真实历史快照；原策略量价重建版，价格指数基准；税费及撮合假设见报告'};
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
  if(store.validationCache&&!store.validationCache.unchanged())throw blocked('年度快照在计算期间发生变化，不发布混合数据结果','LONG_SNAPSHOT_CHANGED');
  return {...step.value,config,configHash:prepared.configHash,actualRange:{...step.value.actualRange,requestedStart:config.period.start,requestedEnd:config.period.end},
    yearly:step.value.periods.yearly,
    provenance:{...step.value.provenance,sourceName:'历史'+config.universe.id+'冻结快照 / '+strategySpec.id,variant:strategySpec.variant,strategyAdapter:adapter.describe(),
      fractionalSharePolicy:config.corporateActions.fractionalSharePolicy,fractionalAllocation:step.value.corporateActions.fractionalAllocation,
      undefinedFactorPolicy:sourceFactors?'连续20日有证据停牌且成交量额为0导致的原公式NaN保留为null，按原始准入门槛不入选；不删除证券、不补因子值':'按原K线公式逐只读取决策日及以前的历史；窗口或成交量无效即抛出本次异常',
      ruleVersion:HISTORICAL_RULE_VERSION,formulaSha256,
      executionModel:'原价日线、收盘后信号、次交易日开盘代理撮合、T+1；沪深北证券按当日明确价格限制执行；信号日已知成交量1%上限；年度边界不清仓，期末按市值及应收红利估值',
      calendarYears:store.meta.calendarYears,continuousAcrossYears:true,dataModel:'SQLite按交易日读取，最多缓存3日；逐年统计不重置账户、现金或调仓计数'}};
}
