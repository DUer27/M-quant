import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {pythonDefaultConfig,preparePythonConfig,publishedPythonStrategy,pythonError,isPythonStrategy,PYTHON_CONTRACT} from './python-contract.mjs';
import {createPythonWorkerHost,pythonException} from './python-runtime/worker-host.mjs';
import {createRunPreview} from './run-preview.mjs';
import {saveReportView,readReportView} from './report-view.mjs';
import {runtimeError} from './runtime-error.mjs';
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const atomic=(path,value)=>{mkdirSync(join(path,'..'),{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value,null,2));renameSync(temp,path);};
const terminal=new Set(['succeeded','failed','cancelled','interrupted']);

export function createPythonBacktestService({projectRoot,getDefinitions=()=>[],now=()=>new Date(),workerFactory,sessionFactory,onCompleted,runTimeoutMs=3600000,recoverInterrupted=true}={}){
  // 继续使用项目回测归档目录和数据库类别，runtime 字段区分源码执行层。
  const root=join(projectRoot,'outputs/core-backtest'),runs=join(root,'runs');mkdirSync(runs,{recursive:true});let active=null;
  const definition=id=>(getDefinitions()||[]).find(row=>row?.id===id&&isPythonStrategy(row));
  const exception=error=>runtimeError(error,{projectRoot,code:'PYTHON_RUNTIME_ERROR'});
  const path=id=>{if(!/^[a-f0-9-]{36}$/.test(id||''))throw pythonError('任务ID无效','RUN_ID_INVALID',400);return join(runs,id,'job.json');};
  function get(id){const file=path(id);if(!existsSync(file))throw pythonError('未找到Python回测任务','RUN_NOT_FOUND',404);const job=read(file);if(job.runtime!==PYTHON_CONTRACT)throw pythonError('不是Python回测任务','RUN_NOT_FOUND',404);return active?.id===id?active.preview.attach(job):job;}
  function list(){return readdirSync(runs).filter(id=>/^[a-f0-9-]{36}$/.test(id)&&existsSync(join(runs,id,'job.json'))).flatMap(id=>{const job=read(join(runs,id,'job.json'));return job.runtime===PYTHON_CONTRACT?[job]:[];}).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,20);}
  if(recoverInterrupted)for(const job of list())if(!terminal.has(job.status))atomic(path(job.runId),{...job,status:'interrupted',finishedAt:now().toISOString(),error:'服务重启，Python任务中断；未发布部分结果'});
  const prepareConfig=input=>{const row=definition(input?.strategy?.id);if(!row)throw pythonError('策略池中没有该Python策略','STRATEGY_NOT_FOUND',404);publishedPythonStrategy(row);return preparePythonConfig(input,row);};
  function spec(){return {activeRunId:active?.id||null,strategies:(getDefinitions()||[]).filter(isPythonStrategy).map(row=>{try{publishedPythonStrategy(row);return {id:row.id,name:row.name,variant:PYTHON_CONTRACT,canConfigure:true,canRunBacktest:true,requiresRuntimeAudit:true,defaultConfig:pythonDefaultConfig(row),reason:null,runtime:PYTHON_CONTRACT};}catch(error){return {id:row.id,name:row.name,canConfigure:false,canRunBacktest:false,reason:error.message};}})};}
  function preflight(body){const annual=body?.start>='2023-01-01'&&body?.end<='2025-12-31';const input={strategy:{id:body?.strategyId},...(body?.start?{period:{start:body.start,end:body.end,endPolicy:'explicit'}}:{}),...(body?.universeId?{universe:{id:body.universeId}}:annual?{universe:{id:'all_a'}}:{})};const prepared=prepareConfig(input);return {strategy:{id:body.strategyId},requestedRange:prepared.config.period,universeId:prepared.config.universe.id,canRunBacktest:true,requiresRuntimeAudit:true,decision:'runtime_audit_required',blockers:[],metrics:null,trades:null,dailyNav:null,note:'运行时核对源码、依赖、隔离环境、历史数据和实际API请求；预检不生成收益。'};}
  function resultFile(id){if(get(id).status!=='succeeded')throw pythonError('该任务未成功，不提供部分收益','RESULT_UNAVAILABLE');return join(runs,id,'result.json');}
  const result=id=>read(resultFile(id)),summary=id=>{resultFile(id);return readReportView(join(runs,id));};
  function create(input={}){
    if(active)throw pythonError('旧Python任务尚未退出','PROJECT_RUN_BUSY');
    const row=structuredClone(definition(input.strategy?.id));if(!row)throw pythonError('策略池中没有该Python策略','STRATEGY_NOT_FOUND',404);
    const bundle=publishedPythonStrategy(row),prepared=preparePythonConfig(input,row),id=randomUUID(),directory=join(runs,id);
    const codeFiles=['python-engine.mjs','python-data.mjs','python-contract.mjs','python-worker.mjs','python-runtime/session.mjs','python-runtime/worker-host.mjs','python-runtime/runner.py','python-runtime/mquant_api.py','account-engine.mjs','corporate-actions.mjs','metrics.mjs','market-rules.mjs'];
    const codeHashes=Object.fromEntries(codeFiles.map(file=>[file,createHash('sha256').update(readFileSync(new URL(file,import.meta.url))).digest('hex')]));
    const job={runId:id,runtime:PYTHON_CONTRACT,status:'queued',createdAt:now().toISOString(),strategyId:row.id,config:prepared.config,configHash:prepared.configHash,sourceSha256:bundle.sourceSha256,publishedDefinitionSha256:row.poolEntry.definitionSha256,runtimeLimits:{runTimeoutMs,nodeWorkerHeapMB:512},codeHashes,progress:{phase:'queued',processed:0,total:0}};
    atomic(join(directory,'strategy-snapshot.json'),row);atomic(path(id),job);
    let worker;try{worker=workerFactory?workerFactory({id,config:prepared.config,definition:row}):new Worker(new URL('./python-worker.mjs',import.meta.url),{execArgv:[],resourceLimits:{maxOldGenerationSizeMb:512},workerData:{projectRoot,definition:row,input:prepared.config,identity:{runId:id}}});}catch(error){atomic(path(id),{...job,status:'failed',finishedAt:now().toISOString(),error:error.message,exception:pythonException(error)});throw error;}
    const current={id,worker,preview:createRunPreview({runId:id}),host:createPythonWorkerHost(worker,{runId:id,sessionFactory}),finishing:false};active=current;atomic(path(id),{...job,status:'running',startedAt:now().toISOString()});
    current.timer=setTimeout(()=>{cancel(id,{reason:'Python回测超过本次最长运行时间',code:'RESOURCE_LIMIT_EXCEEDED'}).catch(()=>{});},runTimeoutMs);current.timer.unref?.();
    async function finish(status,extra={}){
      if(active!==current||current.stopping||current.finishing)return;current.finishing=true;
      try{
        await current.host.stop();await worker.terminate();
        if(current.stopping||active!==current)return;
        clearTimeout(current.timer);
        if(status==='succeeded'){
          const report={...extra.report,createdAt:job.createdAt,finishedAt:now().toISOString(),artifacts:['result.json','summary.json','strategy-snapshot.json'],provenance:{...extra.report.provenance,codeHashes,resourceLimits:{...extra.report.provenance.resourceLimits,runTimeoutMs,nodeWorkerHeapMB:512}}};
          if(report.runId!==id||report.strategy.id!==row.id||report.provenance.sourceSha256!==bundle.sourceSha256||Object.values(report.checks).includes(false))throw pythonError('Python报告身份或账户核验不匹配','ACCOUNT_VALIDATION_FAILED');
          atomic(join(directory,'result.json'),report);saveReportView(directory,report);const saved={...read(path(id)),status,finishedAt:report.finishedAt,snapshotId:report.provenance.snapshotId,checks:report.checks,progress:{phase:'completed',processed:report.observations,total:report.observations}};atomic(path(id),saved);
          if(onCompleted)try{atomic(path(id),{...saved,database:onCompleted(saved,report)});}catch(error){atomic(path(id),{...saved,database:{status:'pending',error:error.message}});}
        }else atomic(path(id),{...read(path(id)),status,finishedAt:now().toISOString(),...extra});
        if(active===current)active=null;
      }catch(error){
        if(current.stopping)return;
        current.finishing=false;atomic(path(id),{...read(path(id)),status:'failed',finishedAt:now().toISOString(),error:error.message,errorCode:error.code,exception:pythonException(error)});
        // 资源退出未确认时保留active，禁止新任务重叠。
        if(current.host.closed){await worker.terminate();if(active===current)active=null;}
      }
    }
    worker.on('message',event=>{
      if(event?.type==='python_request'||event?.type==='python_rpc_result'){current.host.handle(event).catch(error=>finish('failed',{error:error.message,exception:pythonException(error)}));return;}
      if(active!==current||current.stopping||current.finishing)return;
      if(event.type==='progress')atomic(path(id),{...read(path(id)),progress:current.preview.receive(event.progress)});
      else if(event.type==='result')finish('succeeded',{report:event.report});
      else if(event.type==='failure')finish('failed',{error:event.error.message,errorCode:event.error.code,exception:exception(Object.assign(Error(event.error.message),event.error))});
    });
    worker.on('error',error=>finish('failed',{error:error.message,errorCode:error.code,exception:pythonException(error)}));
    worker.on('exit',code=>{if(active===current&&!current.stopping&&!current.finishing)finish('failed',{error:'Python宿主执行进程中断：'+code,errorCode:'WORKER_EXIT'});});
    return get(id);
  }
  async function cancel(id,{reason='用户取消，未发布部分收益',code}={}){
    const job=get(id),current=active;if(current?.id!==id)return job;if(current.stopping)return current.stopping;
    atomic(path(id),{...read(path(id)),status:'cancelling'});
    clearTimeout(current.timer);
    current.stopping=(async()=>{await current.host.stop();await current.worker.terminate();const saved={...read(path(id)),status:'cancelled',finishedAt:now().toISOString(),error:reason,errorCode:code};atomic(path(id),saved);if(active===current)active=null;return saved;})().catch(error=>{current.stopping=null;throw error;});return current.stopping;
  }
  return {create,get,list,result,resultFile,summary,cancel,spec,preflight,prepareConfig,has:id=>!!definition(id),activeRunId:()=>active?.id||null};
}
