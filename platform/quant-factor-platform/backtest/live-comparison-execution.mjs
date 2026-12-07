import {readCoreSnapshot,CORE_DEFAULT_CONFIG} from './core-data.mjs';
import {dailyStrategySpec,FIRST_STRATEGY_SPEC} from './spec.mjs';
import {poolStrategy} from './pool-strategies.mjs';
import {readPoolSnapshot,poolDefaultConfig} from './pool-data.mjs';
import {assembledDefaultConfig} from './assembled-data.mjs';
import {runCoreBacktest} from './core-engine.mjs';
import {runPoolBacktest} from './pool-engine.mjs';
import {runAssembledBacktest} from './assembled-engine.mjs';
import {LONG_DEFAULT_CONFIG,openLongDataset} from './long-data.mjs';
import {runLongBacktest} from './long-engine.mjs';

const fail=(message,code)=>Object.assign(Error(message),{code});
const periodFor=(snapshot,requested)=>{
  const covered=snapshot.period;
  if(!covered||requested.start<covered.start||requested.end>covered.end)throw fail(`请求${requested.start}至${requested.end}，本策略现有输入覆盖${covered?.start||'未知'}至${covered?.end||'未知'}；缺少所选区间数据，未截短或替换请求区间`,'DATA_RANGE_MISSING');
  const dates=snapshot.calendar.filter(date=>date>=requested.start&&date<=requested.end);
  if(dates.length<2)throw fail('请求区间至少需要两个有数据的交易日','INSUFFICIENT_TRADING_DAYS');
  return {start:dates[0],end:dates.at(-1),endPolicy:'explicit'};
};

/** 只在工作进程真正运行时解析规则及输入，永不调用任务服务或结果归档器。 */
export async function executeLiveComparisonStrategy(plan,runId,onProgress=()=>{}){
  const {projectRoot,strategyId,input,definition}=plan;
  onProgress({phase:'loading_inputs',processed:0,total:0});
  let report;
  // 复用项目已接通的年度核心量价入口；不将其他策略改用核心策略代跑。
  if(strategyId===FIRST_STRATEGY_SPEC.id&&input.start>='2023-01-01'&&input.end<='2025-12-31'){
    let dataset;
    try{
      dataset=openLongDataset(projectRoot,{validationCache:false});
      const config=structuredClone(LONG_DEFAULT_CONFIG);config.period={start:input.start,end:input.end,endPolicy:'explicit'};config.account.initialCash=input.initialCash;
      if(input.fractionalSharePolicy)config.corporateActions.fractionalSharePolicy=input.fractionalSharePolicy;
      report=await runLongBacktest(dataset.store,config,{runId,snapshotId:dataset.manifest.snapshotId},onProgress);
    }finally{dataset?.close();}
  }else{
    let snapshot,manifest,config,kind;
    const pool=poolStrategy(strategyId),daily=dailyStrategySpec(strategyId);
    if(definition?.source?.module==='quant-engineer'||definition?.kind==='assembled_strategy'){
      // 保存的完整成品是执行来源；不相信客户端标记的ready，也不执行任意模型代码。
      config=assembledDefaultConfig(definition);({snapshot,manifest}=readCoreSnapshot(projectRoot));kind='assembled';
    }else if(pool){
      ({snapshot,manifest}=readPoolSnapshot(projectRoot,strategyId));config=poolDefaultConfig(pool,snapshot.period);kind='pool';
    }else if(daily){
      ({snapshot,manifest}=readCoreSnapshot(projectRoot));config=structuredClone(CORE_DEFAULT_CONFIG);config.strategy={id:daily.id,version:'v1',variant:daily.variant};config.universe.id=snapshot.universe?.id||'csi300';kind='core';
    }else{
      throw fail('未实现策略执行协议：'+strategyId,'STRATEGY_ADAPTER_REQUIRED');
    }
    config.period=periodFor(snapshot,input);config.account.initialCash=input.initialCash;
    if(input.fractionalSharePolicy)config.corporateActions.fractionalSharePolicy=input.fractionalSharePolicy;
    const identity={runId,snapshotId:manifest.snapshotId};
    report=await (kind==='assembled'?runAssembledBacktest(snapshot,config,definition,identity,onProgress):kind==='pool'?runPoolBacktest(snapshot,config,identity,onProgress):runCoreBacktest(snapshot,config,identity,onProgress));
  }
  if(report.status!=='succeeded'||Object.values(report.checks).some(value=>value===false))throw fail('本次执行账户核验未通过','ACCOUNT_VALIDATION_FAILED');
  return {...report,actualRange:{...report.actualRange,requestedStart:input.start,requestedEnd:input.end}};
}
