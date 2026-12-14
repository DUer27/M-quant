import {defaultFractionalPolicy} from '../assets/fractional-shares.js';
import {readCoreSnapshot,CORE_DEFAULT_CONFIG,snapshotUniverse} from './core-data.mjs';
import {dailyStrategySpec,FIRST_STRATEGY_SPEC} from './spec.mjs';
import {poolStrategy} from './pool-strategies.mjs';
import {readPoolSnapshot,poolDefaultConfig} from './pool-data.mjs';
import {assembledDefaultConfig} from './assembled-data.mjs';
import {runCoreBacktest} from './core-engine.mjs';
import {runPoolBacktest} from './pool-engine.mjs';
import {runAssembledBacktest} from './assembled-engine.mjs';
import {LONG_DEFAULT_CONFIG,openLongDatasetAsync} from './long-data.mjs';
import {runLongBacktest} from './long-engine.mjs';
import {runPythonBacktest} from './python-engine.mjs';
import {pythonDefaultConfig,publishedPythonStrategy} from './python-contract.mjs';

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
  const fractionalSharePolicy=input.fractionalSharePolicy===undefined?defaultFractionalPolicy(input):input.fractionalSharePolicy;
  onProgress({phase:'loading_inputs',processed:0,total:0});
  if(definition?.kind==='python_strategy'){
    publishedPythonStrategy(definition);
    if(!plan.pythonRuntimeFactory)throw fail('Python对比必须由主服务持有隔离运行进程','PYTHON_TASK_REQUIRED');
    const config=pythonDefaultConfig(definition);config.period={start:input.start,end:input.end,endPolicy:'explicit'};config.account.initialCash=input.initialCash;
    if(input.start>='2023-01-01'&&input.end<='2025-12-31')config.universe.id='all_a';
    else{const {snapshot}=readCoreSnapshot(projectRoot),universe=snapshotUniverse(snapshot);config.universe.id=universe.id;config.universe.minListedTradingDays=universe.minListedTradingDays??60;}
    config.corporateActions.fractionalSharePolicy=fractionalSharePolicy;
    return runPythonBacktest({projectRoot,definition,input:config,identity:{runId},onProgress,runtimeFactory:plan.pythonRuntimeFactory});
  }
  let report;
  // 日线策略按请求日期选择年度执行器，保留各自规则和股票池；缺实际输入时在本次调用抛错。
  const daily=dailyStrategySpec(strategyId);
  if(daily&&input.start>='2023-01-01'&&input.end<='2025-12-31'){
    let dataset;
    try{
      const config=structuredClone(strategyId===FIRST_STRATEGY_SPEC.id?LONG_DEFAULT_CONFIG:CORE_DEFAULT_CONFIG);config.strategy={id:daily.id,version:'v1',variant:daily.variant};config.period={start:input.start,end:input.end,endPolicy:'explicit'};config.account.initialCash=input.initialCash;
      if(strategyId!==FIRST_STRATEGY_SPEC.id)config.universe.minListedTradingDays=Math.max(121,config.universe.minListedTradingDays);
      dataset=await openLongDatasetAsync(projectRoot,{includeFactors:strategyId===FIRST_STRATEGY_SPEC.id,validationCoordinator:plan.validationCoordinator,onProgress,
        strategyId,universeId:config.universe.id,period:config.period});
      config.corporateActions.fractionalSharePolicy=fractionalSharePolicy;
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
      throw fail(`策略 ${strategyId} 尚未提供当前引擎支持的可执行规则`,'STRATEGY_ADAPTER_REQUIRED');
    }
    config.period=periodFor(snapshot,input);config.account.initialCash=input.initialCash;
    config.corporateActions.fractionalSharePolicy=fractionalSharePolicy;
    const identity={runId,snapshotId:manifest.snapshotId};
    report=await (kind==='assembled'?runAssembledBacktest(snapshot,config,definition,identity,onProgress):kind==='pool'?runPoolBacktest(snapshot,config,identity,onProgress):runCoreBacktest(snapshot,config,identity,onProgress));
  }
  if(report.status!=='succeeded'||Object.values(report.checks).some(value=>value===false))throw fail('本次执行账户核验未通过','ACCOUNT_VALIDATION_FAILED');
  return {...report,actualRange:{...report.actualRange,requestedStart:input.start,requestedEnd:input.end}};
}
