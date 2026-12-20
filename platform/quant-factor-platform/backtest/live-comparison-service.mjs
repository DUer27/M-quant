import {randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {DAILY_STRATEGY_SPECS} from './spec.mjs';
import {POOL_STRATEGIES} from './pool-strategies.mjs';
import {strategySelectionName} from '../assets/strategy-labels.js';
import {buildLiveComparison} from './live-comparison-metrics.mjs';
import {comparisonRuntimeError} from './live-comparison-error.mjs';
import {isStrategyPoolEntry} from '../strategy-pool-policy.mjs';
import {runtimeError} from './runtime-error.mjs';
import {createValidationBroker} from './validation-coordinator.mjs';
import {createPythonWorkerHost} from './python-runtime/worker-host.mjs';

const fail=(message,status=400)=>Object.assign(Error(message),{status});
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const TERMINAL=new Set(['succeeded','failed','cancelled']);
const TTL=10*60*1000,MAX_DURATION=60*60*1000;
const BACKTEST_RANGE=Object.freeze({start:'2023-01-01',end:'2025-12-31'});
const MAX_STRATEGIES=2;

/** 临时计算会话。全部状态在内存；读取结果、取消或过期时释放。 */
export function createLiveComparisonService({projectRoot,getStrategies=()=>[],getDefinitions=()=>[],workerFactory,now=()=>Date.now(),maxParallel=2,pythonSessionFactory}={}){
  const sessions=new Map();let active=null,closed=false;
  const pythonHosts=new Map();
  async function stopWorker(worker){const host=pythonHosts.get(worker);if(host)await host.stop();await worker.terminate();pythonHosts.delete(worker);}
  const validationBroker=createValidationBroker();
  function executionFailure(error,strategyId){
    const exception=comparisonRuntimeError(error);
    const errorDetails=runtimeError(Object.assign(Error(exception.message),{name:exception.name,code:exception.code,stack:error?.traceback||exception.stack}),{projectRoot,strategyId});
    return {error:exception.message,code:exception.code,exception,errorDetails};
  }
  function spec(){
    const byId=new Map();
    for(const row of [...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES,...(getStrategies()||[]),...(getDefinitions()||[])]){
      if(!isStrategyPoolEntry(row)||typeof row.name!=='string')continue;
      byId.set(row.id,{id:row.id,name:row.name});
    }
    return {mode:'fresh_strategy_execution',persisted:false,maxStrategies:MAX_STRATEGIES,
      // 列表只包含策略身份；不读取输入做预检，也不复制旧失败原因或ready标记。
      strategies:[...byId.values()].map(row=>({id:row.id,name:row.name,displayName:strategySelectionName(row.name),canSelect:true})),
      defaultRange:BACKTEST_RANGE,note:'池内所有策略可直接提交；每条独立执行，缺数据、规则不支持或计算失败逐条报错，成功结果继续对比。'};
  }
  function sweep(){
    for(const [id,session] of sessions){
      if(session.status==='running'&&now()-session.started>MAX_DURATION)cancel(id,{reason:'本次对比超过最长运行时间，正在终止计算资源',code:'RESOURCE_LIMIT_EXCEEDED'}).then(()=>{session.status='failed';session.finished=now();}).catch(error=>{session.error=error.message;});
      if(TERMINAL.has(session.status)&&now()-(session.finished??session.started)>TTL)sessions.delete(id);
    }
  }
  const timer=setInterval(sweep,30000);timer.unref?.();
  function getSession(id){sweep();const session=sessions.get(id);if(!session)throw fail('本次临时对比已释放或不存在，请重新运行',404);return session;}
  function snapshot(session){return {id:session.id,status:session.status,persisted:false,createdAt:session.createdAt,error:session.error||null,...(session.errorCode?{errorCode:session.errorCode}:{}),
    progress:{processed:session.completed,total:session.items.length,strategies:session.items.map(({strategy,status,progress,error,code,exception,errorDetails})=>({id:strategy.id,name:strategy.name,status,progress,error,code,exception,errorDetails}))}};}
  function create(input){
    sweep();if(closed)throw fail('实时对比服务已关闭',503);if(active)throw fail('已有实时对比正在计算，请等待完成或取消',409);
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['strategyIds','start','end','initialCash','groupBy','fractionalSharePolicy'].includes(key)))throw fail('实时对比只接受策略、日期、资金、分组和零碎股处理参数');
    if(!Array.isArray(input.strategyIds)||!input.strategyIds.length||input.strategyIds.length>MAX_STRATEGIES||input.strategyIds.some(id=>typeof id!=='string')||new Set(input.strategyIds).size!==input.strategyIds.length)throw fail(`请选择1—${MAX_STRATEGIES}条不重复的策略`);
    if(!validDate(input.start)||!validDate(input.end)||input.start>input.end)throw fail('请填写有效的共同开始和结束日期');
    if(typeof input.initialCash!=='number'||!Number.isFinite(input.initialCash)||input.initialCash<10000||input.initialCash>100000000)throw fail('初始资金必须为1万至1亿元');
    if(!['full','year','month','decade'].includes(input.groupBy??'full'))throw fail('实时对比分组无效');
    if(input.fractionalSharePolicy!==undefined&&!['block','floor_with_audit'].includes(input.fractionalSharePolicy))throw fail('零碎股处理参数无效');
    const catalog=spec().strategies,definitions=structuredClone(getDefinitions()),strategies=input.strategyIds.map(id=>{const row=catalog.find(row=>row.id===id);if(!row)throw fail('策略池中没有策略：'+id,404);return row;});
    const id=randomUUID(),createdAt=new Date(now()).toISOString();
    const session={id,createdAt,started:now(),status:'running',items:strategies.map(strategy=>({strategy,status:'queued',progress:null})),workers:new Set(),reports:[],completed:0,input:{...input,groupBy:input.groupBy??'full'},definitions};
    sessions.set(id,session);active=id;
    const complete=()=>{
      if(session.status!=='running'||session.completed!==session.items.length)return;
      const unavailable=session.items.filter(row=>row.status==='failed').map(row=>({strategyId:row.strategy.id,displayName:row.strategy.displayName,status:row.code||'LIVE_EXECUTION_FAILED',reason:row.error,exception:row.exception,error:row.errorDetails}));
      // 严格按用户选择顺序输出，避免工作进程完成顺序改变基准交易日历。
      const reports=session.items.flatMap(row=>row.report?[row.report]:[]);
      try{
        session.result=buildLiveComparison(reports,{...session.input,unavailable,comparisonId:id,createdAt});
        for(const failed of session.result.unavailable){if(!failed.error&&failed.exception)failed.error=executionFailure(failed.exception,failed.strategyId).errorDetails;const item=session.items.find(item=>item.strategy.id===failed.strategyId);if(item?.status==='succeeded')Object.assign(item,{status:'failed',error:failed.reason,code:failed.status,exception:failed.exception,errorDetails:failed.error});}
        session.result.executionSummary={requested:session.items.length,succeeded:session.items.filter(item=>item.status==='succeeded').length,failed:session.items.filter(item=>item.status==='failed').length};session.status='succeeded';
      }
      catch(error){session.status='failed';session.error=error.message;}
      for(const item of session.items){delete item.report;delete item.strategy.defaultConfig;}
      session.reports=[];session.definitions=[];session.finished=now();if(active===id)active=null;
    };
    const pump=()=>{
      if(session.status!=='running')return;
      while(session.workers.size<maxParallel){
        const item=session.items.find(row=>row.status==='queued'&&(!pythonHosts.size||session.definitions.find(definition=>definition.id===row.strategy.id)?.kind!=='python_strategy'));if(!item)break;
        const execution={projectRoot,strategyId:item.strategy.id,strategyName:item.strategy.name,coordinateValidation:true,
          definition:session.definitions.find(row=>row.id===item.strategy.id)||null,input:{start:session.input.start,end:session.input.end,initialCash:session.input.initialCash,fractionalSharePolicy:session.input.fractionalSharePolicy}};
        item.status='running';const runId=randomUUID();let worker,settled=false;
        const finish=async(status,extra={})=>{
          if(settled||session.status!=='running')return;settled=true;
          if(!pythonHosts.has(worker)){Object.assign(item,extra,{status});session.completed++;session.workers.delete(worker);worker.terminate();pump();return;}
          try{await stopWorker(worker);}catch(error){settled=false;session.status='cancelling';session.error=error.message;item.error=error.message;return;}
          if(session.status!=='running')return;
          Object.assign(item,extra,{status});session.completed++;session.workers.delete(worker);pump();
        };
        try{
          worker=workerFactory?workerFactory({plan:execution,runId}):new Worker(new URL('./live-comparison-worker.mjs',import.meta.url),{execArgv:[],...(execution.definition?.kind==='python_strategy'?{resourceLimits:{maxOldGenerationSizeMb:512}}:{}),workerData:{plan:execution,runId}});
          session.workers.add(worker);
          if(execution.definition?.kind==='python_strategy')pythonHosts.set(worker,createPythonWorkerHost(worker,{runId,sessionFactory:pythonSessionFactory}));
          const failItem=error=>finish('failed',executionFailure(error,item.strategy.id));
          worker.on('message',event=>{if(event?.type==='python_request'||event?.type==='python_rpc_result'){const host=pythonHosts.get(worker);if(host)host.handle(event).catch(failItem);return;}if(event?.type==='validation:acquire'&&(settled||session.status!=='running'))return;if(validationBroker.handle(worker,event))return;if(settled||session.status!=='running')return;if(event.type==='progress')item.progress=event.progress;else if(event.type==='result'){if(event.report?.strategy?.id!==item.strategy.id)failItem(Object.assign(Error('执行结果的策略ID与所选策略不一致'),{code:'STRATEGY_ID_MISMATCH'}));else finish('succeeded',{report:event.report});}else if(event.type==='failure')failItem(event.exception||event.error||{message:event.message,code:event.code});});
          worker.on('error',error=>{validationBroker.detach(worker);failItem(error);});worker.on('exit',code=>{validationBroker.detach(worker);if(!settled)failItem(Object.assign(Error('策略执行进程退出：'+code),{code:'WORKER_EXIT'}));});
        }catch(error){if(worker)session.workers.delete(worker);Object.assign(item,{status:'failed',...executionFailure(error,item.strategy.id)});session.completed++;}
      }
      complete();
    };
    pump();return snapshot(session);
  }
  const get=id=>snapshot(getSession(id));
  function takeResult(id){const session=getSession(id);if(session.status!=='succeeded')throw fail(session.error||'本次实时对比尚未完成',409);const result=session.result;sessions.delete(id);return result;}
  async function cancel(id,{reason,code}={}){
    const session=sessions.get(id);if(!session)return {id,status:'cancelled',persisted:false};
    if(session.stopping)return session.stopping;
    session.status='cancelling';session.error=reason||'用户取消本次对比';
    session.stopping=Promise.resolve().then(()=>Promise.all([...session.workers].map(stopWorker))).then(()=>{
      session.status='cancelled';session.workers.clear();session.reports=[];session.definitions=[];delete session.result;
      if(code){
        // 仅在内存短暂保留取消状态，旧页面可得知任务被替换；不保留或写入对比结果。
        session.errorCode=code;session.finished=now();session.input=null;
        session.items=session.items.map(({strategy})=>({strategy:{id:strategy.id,name:strategy.name},status:'cancelled',progress:null}));
      }else sessions.delete(id);
      if(active===id)active=null;
      return {id,status:'cancelled',persisted:false,...(reason?{error:reason,errorCode:code}:{})};
    }).catch(error=>{session.stopping=null;throw error;});
    return session.stopping;
  }
  async function close(){closed=true;clearInterval(timer);await Promise.allSettled([...sessions.keys()].map(id=>cancel(id)));sessions.clear();}
  return {spec,create,get,takeResult,cancel,close};
}

export function createLiveComparisonApi({service,sendJson,readJsonBody,startRun=input=>service.create(input),cancelRun=id=>service.cancel(id)}){
  const prefix='/strategy-backtest-api/live-comparisons';
  return async(req,res,pathname)=>{
    if(pathname!==prefix&&!pathname.startsWith(prefix+'/'))return false;
    res.setHeader('Cache-Control','no-store, private');res.setHeader('Pragma','no-cache');
    try{
      if(!service)throw fail('实时对比服务尚未连接项目目录',503);
      if(req.method==='POST'&&req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)throw fail('只允许从本平台提交实时对比',403);
      const route=pathname.slice(prefix.length);
      if(req.method==='GET'&&route==='/spec'){sendJson(res,service.spec());return true;}
      if(req.method==='POST'&&route===''){sendJson(res,await startRun(await readJsonBody(req)),202);return true;}
      const match=route.match(/^\/([a-f0-9-]{36})(?:\/(result|cancel))?$/);
      if(match&&req.method==='GET'&&!match[2]){sendJson(res,service.get(match[1]));return true;}
      if(match&&req.method==='GET'&&match[2]==='result'){sendJson(res,service.takeResult(match[1]));return true;}
      if(match&&req.method==='POST'&&match[2]==='cancel'){sendJson(res,await cancelRun(match[1]));return true;}
      throw fail('实时对比接口不存在',404);
    }catch(error){const exception=comparisonRuntimeError(error,'LIVE_COMPARISON_REQUEST_FAILED');sendJson(res,{error:exception.message,code:exception.code,name:exception.name,stack:exception.stack},error.status||(error instanceof SyntaxError?400:500));}
    return true;
  };
}
