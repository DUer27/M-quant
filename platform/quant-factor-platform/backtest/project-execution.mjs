import {defaultFractionalPolicy} from '../assets/fractional-shares.js';
import {FIRST_STRATEGY_SPEC,dailyStrategySpec} from './spec.mjs';
import {LONG_DEFAULT_CONFIG,prepareLongConfig,blocked} from './long-data.mjs';

const LONG_RANGE={start:'2023-01-01',end:'2025-12-31'};
const identity=(job,engine)=>({...job,engine,strategyId:job.strategyId||job.config?.strategy?.id||FIRST_STRATEGY_SPEC.id});

// 项目回测共用同一组日期、运行、任务记录和结果接口；不改变底层策略执行器。
export function createProjectExecution({core,annual,python}){
  function usesLongData(config){
    return typeof config?.period?.start==='string'&&config.period.start<=LONG_RANGE.end;
  }
  function prepare(config){
    if(python?.has(config?.strategy?.id))return python.prepareConfig(config);
    if(!usesLongData(config)||!dailyStrategySpec(config.strategy?.id))return null;
    return prepareLongConfig(config);
  }
  function list(){return [...core.list().filter(j=>!j.runtime?.startsWith('mquant.python')).map(j=>identity(j,'core')),...annual.list().map(j=>identity(j,'annual')),...(python?.list()||[]).map(j=>identity(j,'core'))].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,40);}
  function owner(id){
    if(python)try{python.get(id);return {service:python,engine:'core'};}catch(error){if(error.status!==404)throw error;}
    try{core.get(id);return {service:core,engine:'core'};}
    catch(error){if(error.status!==404)throw error;}
    annual.get(id);return {service:annual,engine:'annual'};
  }
  function spec(){
    const original=core.spec(),long=annual.availability();
    const strategies=[...original.strategies,...(python?.spec().strategies||[])].map(strategy=>{
      const ranges=[];
      if(strategy.availableRange)ranges.push({...strategy.availableRange,engine:'core',canRunBacktest:strategy.canRunBacktest,
        universes:[strategy.defaultConfig?.universe.id],minListedTradingDays:strategy.defaultConfig?.universe.minListedTradingDays,reason:strategy.reason});
      if(!dailyStrategySpec(strategy.id)){
        if(python?.has(strategy.id)&&long.available){
          const defaults=structuredClone(strategy.defaultConfig);
          defaults.period={...LONG_RANGE,endPolicy:'explicit'};
          defaults.corporateActions={...defaults.corporateActions,fractionalSharePolicy:defaultFractionalPolicy(defaults.period)};
          defaults.universe={...defaults.universe,id:'all_a'};
          ranges.unshift({...LONG_RANGE,engine:'annual',universes:['all_a'],minListedTradingDays:defaults.universe.minListedTradingDays,canRunBacktest:true,requiresRuntimeAudit:true});
          return {...strategy,canConfigure:true,canRunBacktest:true,availableRange:LONG_RANGE,availableRanges:ranges,defaultConfig:defaults,reason:null,requiresRuntimeAudit:true};
        }
        return {...strategy,availableRanges:ranges};
      }
      const core=strategy.id===FIRST_STRATEGY_SPEC.id;
      const defaults=core?structuredClone(LONG_DEFAULT_CONFIG):{...structuredClone(strategy.defaultConfig),period:{...LONG_RANGE,endPolicy:'explicit'}};
      if(!core)defaults.corporateActions={...defaults.corporateActions,fractionalSharePolicy:defaultFractionalPolicy(defaults.period)};
      if(!core){defaults.universe.id=long.manifest?.universe?.id||'all_a';defaults.universe.minListedTradingDays=Math.max(121,defaults.universe.minListedTradingDays);}
      const universes=[defaults.universe.id];
      if(!core&&defaults.universe.id!=='csi300'&&annual.inspectUniverse?.({...defaults,universe:{...defaults.universe,id:'csi300'}}).available)universes.push('csi300');
      ranges.unshift({...LONG_RANGE,engine:'annual',universes,minListedTradingDays:defaults.universe.minListedTradingDays,canRunBacktest:long.available,requiresRuntimeAudit:true,reason:long.message||null});
      return {...strategy,canConfigure:true,canRunBacktest:strategy.canRunBacktest||long.available,availableRanges:ranges,
        ...(long.available?{availableRange:LONG_RANGE,defaultConfig:defaults,reason:null,audit:null,requiresRuntimeAudit:true}:{})};
    });
    const canRun=strategies.some(s=>s.canRunBacktest);
    return {...original,canRun,canRunBacktest:canRun,strategies,
      availableRange:long.available?LONG_RANGE:original.availableRange,
      defaults:long.available?structuredClone(LONG_DEFAULT_CONFIG):original.defaults,
      activeRunId:original.activeRunId||long.activeRunId||python?.activeRunId()||null,recentRuns:list()};
  }
  function create(config,options={}){
    const prepared=options.inputSnapshot?null:prepare(config);
    if(core.activeRunId()||annual.availability().activeRunId||python?.activeRunId())throw blocked('已有项目回测任务运行中，请先等待完成或取消','PROJECT_RUN_BUSY');
    if(python?.has(config?.strategy?.id))return identity(python.create(config),'core');
    return prepared?identity(annual.create(prepared.config),'annual'):identity(core.create(config,options),'core');
  }
  function get(id){const {service,engine}=owner(id);return identity(service.get(id),engine);}
  function result(id){return owner(id).service.result(id);}
  function summary(id){const {service,engine}=owner(id);return {...service.summary(id),archiveEngine:engine};}
  function resultFile(id){return owner(id).service.resultFile(id);}
  async function cancel(id,options){const {service,engine}=owner(id);return identity(await service.cancel(id,options),engine);}
  function preflight(body){
    if(python?.has(body?.strategyId))return python.preflight(body);
    if(!usesLongData({period:{start:body?.start}})||!dailyStrategySpec(body?.strategyId))return core.preflight(body);
    if(Object.keys(body).some(k=>!['strategyId','start','end','universeId'].includes(k)))throw blocked('数据检查仅接受策略ID、日期和股票池');
    const input=structuredClone(LONG_DEFAULT_CONFIG);
    const strategy=dailyStrategySpec(body.strategyId);
    input.strategy={id:strategy.id,version:strategy.version||'v1',variant:strategy.variant};input.period={start:body.start,end:body.end,endPolicy:'explicit'};input.universe.id=body.universeId??annual.availability().manifest?.universe?.id??'all_a';input.universe.minListedTradingDays=strategy.id===FIRST_STRATEGY_SPEC.id?126:121;
    const common={strategy:{id:body.strategyId,name:dailyStrategySpec(body.strategyId)?.name||body.strategyId},requestedRange:input.period,metrics:null,trades:null,dailyNav:null};
    try{
      prepare(input);const state=annual.availability();if(!state.available)throw blocked(state.message,state.code);
      const universe=annual.inspectUniverse?.(input);
      if(universe&&!universe.available)throw blocked(universe.message,universe.code);
      if(!universe&&state.manifest?.universe?.id&&state.manifest.universe.id!==input.universe.id)throw blocked(`请求股票池 ${input.universe.id}，现有年度输入为 ${state.manifest.universe.id}；需补齐匹配的历史成分快照`,'HISTORICAL_UNIVERSE_REQUIRED');
      return {...common,decision:'runtime_audit_required',canRunBacktest:true,requiresRuntimeAudit:true,blockers:[],
        archive:{scope:'long_strategy_snapshot',runId:state.manifest.snapshotId,bytes:state.bytes,universeBinding:universe?.binding||null},
        note:'已找到年度输入文件；本次执行时核对股票池、SHA-256、交易日历、策略所需因子、公司行动和账户账本。'};
    }catch(error){return {...common,decision:'blocked',canRunBacktest:false,blockers:[{code:error.code||'LONG_DATA_BLOCKED',message:error.message}]};}
  }
  const isActive=id=>core.activeRunId()===id||annual.availability().activeRunId===id||python?.activeRunId()===id;
  return {spec,prepare,create,list,get,result,summary,resultFile,cancel,preflight,usesLongData,isActive};
}
