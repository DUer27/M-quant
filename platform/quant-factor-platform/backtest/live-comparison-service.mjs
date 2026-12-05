import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {Worker} from 'node:worker_threads';
import {dailyStrategySpec,DAILY_STRATEGY_SPECS} from './spec.mjs';
import {poolStrategy,POOL_STRATEGIES} from './pool-strategies.mjs';
import {readPoolSnapshot} from './pool-data.mjs';
import {publishedAssembledStrategy} from './assembled-data.mjs';
import {strategySelectionName} from '../assets/strategy-labels.js';
import {buildLiveComparison} from './live-comparison-metrics.mjs';
import {comparisonEligibility} from '../assets/live-comparison-selection.js';

const fail=(message,status=400)=>Object.assign(Error(message),{status});
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const TERMINAL=new Set(['succeeded','failed','cancelled']);
const TTL=10*60*1000,MAX_DURATION=60*60*1000;

/** 临时计算会话。全部状态在内存；读取结果、取消或过期时释放。 */
export function createLiveComparisonService({projectRoot,getStrategies=()=>[],getExecutionStatus=()=>({strategies:[]}),getDefinitions=()=>[],workerFactory,now=()=>Date.now(),maxParallel=2}={}){
  const sessions=new Map();let active=null,closed=false;
  function spec(){
    const execution=getExecutionStatus(),byId=new Map();
    for(const row of [...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES,...getStrategies(),...(execution.strategies||[])]){
      const old=byId.get(row.id)||{};byId.set(row.id,{...old,...row});
    }
    return {mode:'fresh_strategy_execution',persisted:false,maxStrategies:100,
      strategies:[...byId.values()].map(row=>({id:row.id,name:row.name,displayName:strategySelectionName(row.name),canRunBacktest:!!row.canRunBacktest,canSelect:!!row.canRunBacktest&&!!row.defaultConfig,
        availableRange:row.availableRange||null,defaultConfig:row.defaultConfig||null,reason:row.reason||row.executionReason||row.adaptation?.statusLabel||'执行规则或所需历史输入尚未齐备'})),
      defaultRange:execution.availableRange||null,note:'全部项目策略均可选择；每次重新执行。缺数据或缺完整规则逐项说明，不读取旧收益。'};
  }
  function sweep(){
    for(const [id,session] of sessions){
      if(!TERMINAL.has(session.status)&&now()-session.started>MAX_DURATION){session.status='failed';session.error='本次对比超过最长运行时间，已释放计算资源';session.finished=now();for(const worker of session.workers)worker.terminate();session.workers.clear();if(active===id)active=null;}
      if(TERMINAL.has(session.status)&&now()-(session.finished??session.started)>TTL)sessions.delete(id);
    }
  }
  const timer=setInterval(sweep,30000);timer.unref?.();
  function getSession(id){sweep();const session=sessions.get(id);if(!session)throw fail('本次临时对比已释放或不存在，请重新运行',404);return session;}
  function snapshot(session){return {id:session.id,status:session.status,persisted:false,createdAt:session.createdAt,error:session.error||null,
    progress:{processed:session.completed,total:session.items.length,strategies:session.items.map(({strategy,status,progress,error})=>({id:strategy.id,name:strategy.name,status,progress,error}))}};}
  function plan(strategy,input,definitions){
    if(!strategy.defaultConfig||!strategy.canRunBacktest)throw Object.assign(fail(strategy.reason||'缺少本策略可执行定义或历史输入',409),{code:'STRATEGY_NOT_READY'});
    const range=strategy.availableRange;
    if(!range||input.start<range.start||input.end>range.end)throw Object.assign(fail(`请求${input.start}至${input.end}，本策略数据覆盖${range?.start||'未知'}至${range?.end||'未知'}；未改用其他区间`,409),{code:'DATA_RANGE_MISSING'});
    const config=structuredClone(strategy.defaultConfig);config.period={start:input.start,end:input.end,endPolicy:'explicit'};config.account.initialCash=input.initialCash;
    if(input.fractionalSharePolicy)config.corporateActions.fractionalSharePolicy=input.fractionalSharePolicy;
    const definition=definitions.find(row=>row.id===strategy.id);
    if(definition?.kind==='assembled_strategy'){
      publishedAssembledStrategy(definition);
      const manifest=JSON.parse(readFileSync(join(projectRoot,'outputs/core-backtest/latest-snapshot.json'),'utf8'));
      return {kind:'assembled',config,definition,snapshotId:manifest.snapshotId,snapshotFile:join(projectRoot,'outputs/core-backtest/snapshots',manifest.snapshotId,'data.json')};
    }
    if(poolStrategy(strategy.id)){
      const data=readPoolSnapshot(projectRoot,strategy.id);return {kind:'pool',config,snapshotId:data.manifest.snapshotId,snapshotFile:data.file};
    }
    if(dailyStrategySpec(strategy.id)){
      const manifest=JSON.parse(readFileSync(join(projectRoot,'outputs/core-backtest/latest-snapshot.json'),'utf8'));
      return {kind:'core',config,snapshotId:manifest.snapshotId,snapshotFile:join(projectRoot,'outputs/core-backtest/snapshots',manifest.snapshotId,'data.json')};
    }
    throw Object.assign(fail('本策略尚缺完整执行定义；不能用其他策略结果替代',409),{code:'STRATEGY_RULES_REQUIRED'});
  }
  function create(input){
    sweep();if(closed)throw fail('实时对比服务已关闭',503);if(active)throw fail('已有实时对比正在计算，请等待完成或取消',409);
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['strategyIds','start','end','initialCash','groupBy','fractionalSharePolicy'].includes(key)))throw fail('实时对比只接受策略、日期、资金、分组和零碎股处理参数');
    if(!Array.isArray(input.strategyIds)||!input.strategyIds.length||input.strategyIds.length>100||input.strategyIds.some(id=>typeof id!=='string')||new Set(input.strategyIds).size!==input.strategyIds.length)throw fail('请选择1—100条不重复的策略');
    if(!validDate(input.start)||!validDate(input.end)||input.start>input.end)throw fail('请填写有效的共同开始和结束日期');
    if(typeof input.initialCash!=='number'||!Number.isFinite(input.initialCash)||input.initialCash<10000||input.initialCash>100000000)throw fail('初始资金必须为1万至1亿元');
    if(!['full','year','month','decade'].includes(input.groupBy??'full'))throw fail('实时对比分组无效');
    if(input.fractionalSharePolicy!==undefined&&!['block','floor_with_audit'].includes(input.fractionalSharePolicy))throw fail('零碎股处理参数无效');
    const catalog=spec().strategies,definitions=structuredClone(getDefinitions()),strategies=input.strategyIds.map(id=>{const row=catalog.find(row=>row.id===id);if(!row)throw fail('策略池中没有策略：'+id,404);const eligibility=comparisonEligibility(row,input);if(!eligibility.enabled)throw fail(row.name+'：'+eligibility.reason,409);return row;});
    const id=randomUUID(),createdAt=new Date(now()).toISOString();
    const session={id,createdAt,started:now(),status:'running',items:strategies.map(strategy=>({strategy,status:'queued',progress:null})),workers:new Set(),reports:[],completed:0,input:{...input,groupBy:input.groupBy??'full'},definitions};
    sessions.set(id,session);active=id;
    const complete=()=>{
      if(session.status!=='running'||session.completed!==session.items.length)return;
      const unavailable=session.items.filter(row=>row.status==='failed').map(row=>({strategyId:row.strategy.id,displayName:row.strategy.displayName,status:row.code||'execution_failed',reason:row.error}));
      // 严格按用户选择顺序输出，避免工作进程完成顺序改变基准交易日历。
      const reports=session.items.flatMap(row=>row.report?[row.report]:[]);
      try{session.result=buildLiveComparison(reports,{...session.input,unavailable,comparisonId:id,createdAt});session.status='succeeded';}
      catch(error){session.status='failed';session.error=error.message;}
      for(const item of session.items){delete item.report;delete item.strategy.defaultConfig;}
      session.reports=[];session.definitions=[];session.finished=now();if(active===id)active=null;
    };
    const pump=()=>{
      if(session.status!=='running')return;
      while(session.workers.size<maxParallel){
        const item=session.items.find(row=>row.status==='queued');if(!item)break;
        let execution;
        try{execution=plan(item.strategy,session.input,session.definitions);}catch(error){item.status='failed';item.error=error.message;item.code=error.code;session.completed++;continue;}
        item.status='running';const runId=randomUUID();let worker,settled=false;
        const finish=(status,extra={})=>{
          if(settled||session.status!=='running')return;settled=true;Object.assign(item,extra,{status});session.completed++;session.workers.delete(worker);worker.terminate();pump();
        };
        try{
          worker=workerFactory?workerFactory({plan:execution,runId}):new Worker(new URL('./live-comparison-worker.mjs',import.meta.url),{execArgv:[],workerData:{plan:execution,runId}});
          session.workers.add(worker);
          worker.on('message',event=>{if(settled||session.status!=='running')return;if(event.type==='progress')item.progress=event.progress;else if(event.type==='result')finish('succeeded',{report:event.report});else if(event.type==='failure')finish('failed',{error:event.message,code:event.code});});
          worker.on('error',error=>finish('failed',{error:error.message}));worker.on('exit',code=>{if(!settled)finish('failed',{error:'策略执行进程退出：'+code});});
        }catch(error){if(worker)session.workers.delete(worker);item.status='failed';item.error=error.message;session.completed++;}
      }
      complete();
    };
    pump();return snapshot(session);
  }
  const get=id=>snapshot(getSession(id));
  function takeResult(id){const session=getSession(id);if(session.status!=='succeeded')throw fail(session.error||'本次实时对比尚未完成',409);const result=session.result;sessions.delete(id);return result;}
  async function cancel(id){const session=sessions.get(id);if(!session)return {id,status:'cancelled',persisted:false};session.status='cancelled';await Promise.allSettled([...session.workers].map(worker=>worker.terminate()));sessions.delete(id);if(active===id)active=null;return {id,status:'cancelled',persisted:false};}
  async function close(){closed=true;clearInterval(timer);await Promise.allSettled([...sessions.keys()].map(cancel));}
  return {spec,create,get,takeResult,cancel,close};
}

export function createLiveComparisonApi({service,sendJson,readJsonBody}){
  const prefix='/strategy-backtest-api/live-comparisons';
  return async(req,res,pathname)=>{
    if(pathname!==prefix&&!pathname.startsWith(prefix+'/'))return false;
    res.setHeader('Cache-Control','no-store, private');res.setHeader('Pragma','no-cache');
    try{
      if(!service)throw fail('实时对比服务尚未连接项目目录',503);
      if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)throw fail('只允许从本平台提交实时对比',403);
      const route=pathname.slice(prefix.length);
      if(req.method==='GET'&&route==='/spec'){sendJson(res,service.spec());return true;}
      if(req.method==='POST'&&route===''){sendJson(res,service.create(await readJsonBody(req)),202);return true;}
      const match=route.match(/^\/([a-f0-9-]{36})(?:\/(result|cancel))?$/);
      if(match&&req.method==='GET'&&!match[2]){sendJson(res,service.get(match[1]));return true;}
      if(match&&req.method==='GET'&&match[2]==='result'){sendJson(res,service.takeResult(match[1]));return true;}
      if(match&&req.method==='POST'&&match[2]==='cancel'){sendJson(res,await service.cancel(match[1]));return true;}
      throw fail('实时对比接口不存在',404);
    }catch(error){sendJson(res,{error:error.message},error.status||(error instanceof SyntaxError?400:500));}
    return true;
  };
}
