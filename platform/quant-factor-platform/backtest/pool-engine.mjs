import {accountSteps} from './account-engine.mjs';
import {feesOnDate,historicalExecutionRule} from './market-rules.mjs';
import {poolStrategy} from './pool-strategies.mjs';
import {createPoolStrategyAdapter} from './pool-adapter.mjs';
import {preparePoolConfig,validatePoolData,usesShortPoolRules} from './pool-data.mjs';
import {coreFeeRules} from './core-data.mjs';

export async function runPoolBacktest(snapshot,input,identity,onProgress=()=>{}){
  const prepared=preparePoolConfig(input,snapshot),config=prepared.config,data=validatePoolData(snapshot,config),spec=poolStrategy(config.strategy.id);
  const dataAccess={async getFactorsAsOf(context){return snapshot.factorSnapshots[context.sessionDate];}};
  const adapter=createPoolStrategyAdapter({strategyId:spec.id,config,dataAccess});adapter.initialize({dataSnapshotId:identity.snapshotId});
  const strategy={id:spec.id,name:spec.name,version:'v1',variant:config.strategy.variant,symbols:Object.keys(snapshot.stocks).sort(),boundary:spec.boundary+'；'+snapshot.sourcePolicy};
  const shortRules=usesShortPoolRules(config,spec);
  const runner=accountSteps({snapshot,data,strategy,portfolio:config.portfolio,rules:shortRules?coreFeeRules(config):day=>feesOnDate(day,{commissionRate:config.costs.commissionRate,minimumCommission:config.costs.minimumCommission,slippageBps:config.costs.slippageBps}),executionRule:shortRules?undefined:historicalExecutionRule,
    config:{start:config.period.start,end:config.period.end,initialCash:config.account.initialCash,statistics:config.statistics,corporateActions:config.corporateActions,signalPositionContext:spec.mode.includes('dynamic')||spec.mode==='ohlcv_rank'},identity,onProgress,signalMode:'first_close'});
  let step=runner.next();const decisionAudit=[];
  while(!step.done){
    const context=step.value,prices=Object.fromEntries(Object.entries(data.bars).flatMap(([code,days])=>days[context.date]?[[code,days[context.date].close]]:[]));
    const result=await adapter.onBar({...context,sessionDate:context.date,asOf:context.date+'T18:30:00+08:00',nextSessionOpen:context.nextSessionDate+'T09:30:00+08:00',dataSnapshotId:identity.snapshotId,prices,phase:'after_close',signalDue:data.requiredDates.includes(context.date)});
    if(context.positionDetails&&result.status==='signals_ready')decisionAudit.push({date:context.date,positions:context.positionDetails,prices:Object.fromEntries(context.positionDetails.map(row=>[row.code,prices[row.code]])),exitReasons:result.exitReasons});
    step=runner.next(result);
  }
  return {...step.value,config,configHash:prepared.configHash,decisionAudit,provenance:{...step.value.provenance,sourceName:snapshot.sourcePolicy,availabilityModel:snapshot.sourcePolicy,formulaSha256:snapshot.sourceScriptSha256,strategyAdapter:adapter.describe(),sourceFiles:snapshot.sourceFiles,variant:config.strategy.variant}};
}
