import {FIRST_STRATEGY_SPEC} from './spec.mjs';
import {LONG_DEFAULT_CONFIG,prepareLongConfig,blocked} from './long-data.mjs';

const LONG_RANGE={start:'2023-01-01',end:'2025-12-31'};
const identity=(job,engine)=>({...job,engine,strategyId:job.strategyId||job.config?.strategy?.id||FIRST_STRATEGY_SPEC.id});

// 项目回测共用同一组日期、运行、任务记录和结果接口；不改变底层策略执行器。
export function createProjectExecution({core,annual}){
  function usesLongData(config){
    return typeof config?.period?.start==='string'&&config.period.start<=LONG_RANGE.end;
  }
  function prepare(config){
    if(!usesLongData(config))return null;
    if(config.strategy?.id!==FIRST_STRATEGY_SPEC.id)throw blocked('2023—2025历史数据目前只接通核心量价趋势策略 v1；所选策略尚未接通该区间','STRATEGY_RANGE_UNAVAILABLE');
    if(config.universe?.id!=='all_a')throw blocked('2023—2025现有快照为全A，请在原回测配置中选择全A股票池；不会替换为沪深300结果','UNIVERSE_RANGE_UNAVAILABLE');
    return prepareLongConfig(config);
  }
  function list(){return [...core.list().map(j=>identity(j,'core')),...annual.list().map(j=>identity(j,'annual'))].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,40);}
  function owner(id){
    try{core.get(id);return {service:core,engine:'core'};}
    catch(error){if(error.status!==404)throw error;}
    annual.get(id);return {service:annual,engine:'annual'};
  }
  function spec(){
    const original=core.spec(),long=annual.availability();
    const strategies=original.strategies.map(strategy=>{
      const ranges=[];
      if(strategy.availableRange)ranges.push({...strategy.availableRange,engine:'core',canRunBacktest:strategy.canRunBacktest,
        universes:[strategy.defaultConfig?.universe.id],minListedTradingDays:strategy.defaultConfig?.universe.minListedTradingDays,reason:strategy.reason});
      if(strategy.id!==FIRST_STRATEGY_SPEC.id)return {...strategy,availableRanges:ranges};
      ranges.unshift({...LONG_RANGE,engine:'annual',universes:['all_a'],minListedTradingDays:126,canRunBacktest:long.available,requiresRuntimeAudit:true,reason:long.message||null});
      return {...strategy,canConfigure:true,canRunBacktest:strategy.canRunBacktest||long.available,availableRanges:ranges,
        ...(long.available?{availableRange:LONG_RANGE,defaultConfig:structuredClone(LONG_DEFAULT_CONFIG),reason:null,audit:null,requiresRuntimeAudit:true}:{})};
    });
    const canRun=strategies.some(s=>s.canRunBacktest);
    return {...original,canRun,canRunBacktest:canRun,strategies,
      availableRange:long.available?LONG_RANGE:original.availableRange,
      defaults:long.available?structuredClone(LONG_DEFAULT_CONFIG):original.defaults,
      activeRunId:original.activeRunId||long.activeRunId||null,recentRuns:list()};
  }
  function create(config,options={}){
    const prepared=options.inputSnapshot?null:prepare(config);
    if(core.activeRunId()||annual.availability().activeRunId)throw blocked('已有项目回测任务运行中，请先等待完成或取消','PROJECT_RUN_BUSY');
    return prepared?identity(annual.create(prepared.config),'annual'):identity(core.create(config,options),'core');
  }
  function get(id){const {service,engine}=owner(id);return identity(service.get(id),engine);}
  function result(id){return owner(id).service.result(id);}
  function summary(id){const {service,engine}=owner(id);return {...service.summary(id),archiveEngine:engine};}
  function resultFile(id){return owner(id).service.resultFile(id);}
  async function cancel(id,options){const {service,engine}=owner(id);return identity(await service.cancel(id,options),engine);}
  function preflight(body){
    if(!usesLongData({period:{start:body?.start}}))return core.preflight(body);
    if(Object.keys(body).some(k=>!['strategyId','start','end','universeId'].includes(k)))throw blocked('数据检查仅接受策略ID、日期和股票池');
    const input=structuredClone(LONG_DEFAULT_CONFIG);
    input.strategy.id=body.strategyId;input.period={start:body.start,end:body.end,endPolicy:'explicit'};input.universe.id=body.universeId;
    const common={strategy:{id:body.strategyId,name:FIRST_STRATEGY_SPEC.name},requestedRange:input.period,metrics:null,trades:null,dailyNav:null};
    try{
      prepare(input);const state=annual.availability();if(!state.available)throw blocked(state.message,state.code);
      return {...common,decision:'runtime_audit_required',canRunBacktest:true,requiresRuntimeAudit:true,blockers:[],
        archive:{scope:'long_strategy_snapshot',runId:state.manifest.snapshotId,bytes:state.bytes},
        note:'已找到所选区间的全A数据文件；提交后由后台完整核验SHA-256、交易日历、因子截面、公司行动和账户账本，核验通过才发布收益。'};
    }catch(error){return {...common,decision:'blocked',canRunBacktest:false,blockers:[{code:error.code||'LONG_DATA_BLOCKED',message:error.message}]};}
  }
  return {spec,prepare,create,list,get,result,summary,resultFile,cancel,preflight,usesLongData};
}
