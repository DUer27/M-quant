import {prepareCoreConfig,validateCoreData,coreFeeRules,snapshotUniverse} from './core-data.mjs';
import {createProjectStrategyAdapter} from './adapters/index.mjs';
import {computeKlineFactors,KLINE_FORMULA_SHA256} from './kline-factors.mjs';
import {createStrategyDataAccess,timestamp} from './adapters/data-access.mjs';
import {accountSteps} from './account-engine.mjs';
import {FIRST_STRATEGY_SPEC,dailyStrategySpec} from './spec.mjs';
export function createCoreMarketProvider(snapshot,snapshotId,strategyId=FIRST_STRATEGY_SPEC.id,strategyFactors=null,trustedStrategy=null){
  const strategy=dailyStrategySpec(strategyId)||(trustedStrategy?.id===strategyId?trustedStrategy:null);if(!strategy)throw Error('未接通的日线策略');
  const usesCoreFactors=strategy.variant===FIRST_STRATEGY_SPEC.variant;
  return {async getFactorsAsOf(query){
    if(query.dataSnapshotId!==snapshotId||query.strategyId!==strategyId||query.universeId!==snapshotUniverse(snapshot).id)throw Error('量价提供者拒绝跨快照、跨策略或跨股票池查询');
    const day=query.sessionDate,record=snapshot.factors[day];
    const localDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(timestamp(query.asOf)));
    if(!record||timestamp(query.asOf)<timestamp(day+'T18:30:00+08:00')||localDay!==day)throw Error('禁止读取尚未收盘或未来日期的因子');
    if(query.codes.length!==record.codes.length||query.codes.some(c=>!record.codes.includes(c)))throw Error('因子请求不等于当日合格历史截面');
    const factors=usesCoreFactors?record:strategyFactors?.[day]||computeKlineFactors(snapshot,day,record.codes);
    return {dataSnapshotId:snapshotId,variant:strategy.variant,sessionDate:day,universeId:snapshotUniverse(snapshot).id,asOf:query.asOf,
      sourceVersion:usesCoreFactors?snapshot.formula.formulaSha256:KLINE_FORMULA_SHA256,rows:factors.rows.map(row=>({...row,dataAsOf:day+'T15:00:00+08:00',availableAt:day+'T18:30:00+08:00'}))};
  }};
}
export async function runCoreBacktest(snapshot,input={},identity={},onProgress=()=>{},onDay=null){
  const prepared=prepareCoreConfig(input),config=prepared.config,data=validateCoreData(snapshot,config),snapshotId=identity.snapshotId;
  if(!snapshotId)throw Error('核心策略运行必须固定数据快照ID');
  const strategySpec=dailyStrategySpec(config.strategy.id);
  const dataAccess=createStrategyDataAccess({market:createCoreMarketProvider(snapshot,snapshotId,strategySpec.id,data.strategyFactors)}),adapter=createProjectStrategyAdapter(strategySpec.id,{config,dataAccess});
  adapter.initialize({dataSnapshotId:snapshotId});
  const strategy={...strategySpec,symbols:Object.keys(snapshot.stocks).sort(),boundary:strategySpec.dataBoundary+'；仅运行本次历史快照覆盖的股票池和区间，非原始全字段或策略晋级证明'};
  const runner=accountSteps({snapshot,data,strategy,portfolio:config.portfolio,rules:coreFeeRules(config),
    config:{start:config.period.start,end:config.period.end,initialCash:config.account.initialCash,statistics:config.statistics,corporateActions:config.corporateActions},identity,onProgress,onDay,signalMode:'first_close'});
  let step=runner.next(),callbacks=0;
  while(!step.done){
    const ctx=step.value,day=ctx.date,universe=data.universes[day];
    const result=await adapter.onBar({asOf:day+'T18:30:00+08:00',sessionDate:day,sessionClose:day+'T15:00:00+08:00',
      nextSessionOpen:ctx.nextSessionDate+'T09:30:00+08:00',phase:'after_close',tradingDayIndex:ctx.tradingDayIndex,heldCodes:ctx.heldCodes,
      universe:{id:config.universe.id,membership:'point_in_time',dataSnapshotId:snapshotId,sessionDate:day,availableAt:day+'T15:00:00+08:00',codes:universe.codes}});
    callbacks++;
    step=runner.next(result.status==='not_due'?result:{status:result.status,selectedCodes:result.rebalanceSignals.selectedCodes,rankedCandidates:result.rankedCandidates,
      adapter:{strategyId:result.strategyId,adapterVersion:result.adapterVersion,factorVersion:result.factorVersion,asOf:result.asOf,executionNotBefore:result.executionNotBefore,exitCodes:result.rebalanceSignals.exitCodes}});
  }
  return {...step.value,config,configHash:prepared.configHash,adapterCallbacks:callbacks,
    provenance:{...step.value.provenance,variant:strategySpec.variant,formulaSha256:data.audit.formula.formulaSha256,
      sourceScriptSha256:data.audit.formula.sourceScriptSha256,availabilityModel:snapshot.availabilityModel,universe:'historical_'+config.universe.id,strategyAdapter:adapter.describe()}};
}
