import {createRunPreview} from './run-preview.mjs';
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {fileURLToPath} from 'node:url';
import {readShortSnapshot,validateShortConfig,validateShortData,VALIDATION_STRATEGY,FEE_RULES} from './short-data.mjs';
import {csvText,createChartSvg} from '../assets/data-backtest-io.js';
import {METRIC_DEFINITIONS} from './spec.mjs';
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const atomic=(path,value)=>{mkdirSync(join(path,'..'),{recursive:true});const tmp=path+'.'+randomUUID()+'.tmp';writeFileSync(tmp,JSON.stringify(value,null,2));renameSync(tmp,path);};
const fail=(message,status=400)=>Object.assign(Error(message),{status});
export function createShortBacktestService({projectRoot,now=()=>new Date(),workerFactory,onCompleted}={}){
  const root=join(projectRoot,'outputs/short-backtest'),runs=join(root,'runs');let active=null;
  mkdirSync(runs,{recursive:true});
  for(const name of readdirSync(runs)){
    const path=join(runs,name,'job.json');if(!existsSync(path))continue;
    const job=read(path);if(['queued','running','cancelling'].includes(job.status))atomic(path,{...job,status:'interrupted',finishedAt:now().toISOString(),error:'平台服务重启，任务中断；请重新运行，未将部分结果标为成功'});
  }
  function get(id){if(!/^[a-f0-9-]{36}$/.test(id||''))throw fail('任务ID无效');const path=join(runs,id,'job.json');if(!existsSync(path))throw fail('未找到回测任务',404);return read(path);}
  function result(id){const job=get(id);if(job.status!=='succeeded')throw fail('本次任务尚未成功完成，没有可展示的收益',409);return read(join(runs,id,'result.json'));}
  function list(){return readdirSync(runs).filter(id=>/^[a-f0-9-]{36}$/.test(id)&&existsSync(join(runs,id,'job.json'))).map(get).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,20);}
  function spec(){
    let ready=false,audit=null,error=null,manifest=null;
    try{const data=readShortSnapshot(projectRoot);manifest=data.manifest;audit=validateShortData(data.snapshot,validateShortConfig({})).audit;ready=true;}catch(e){error=e.message;}
    return {canRun:ready,strategy:VALIDATION_STRATEGY,defaults:{start:'2026-11-02',end:'2026-11-27',initialCash:1_000_000},feeRules:FEE_RULES,metricDefinitions:METRIC_DEFINITIONS,
      snapshot:manifest,audit,error,activeRunId:active?.id||null,recentRuns:list(),formalProjectStrategiesApproved:false};
  }
  function create(input){
    if(active)throw fail('已有短区间任务正在运行，请等待或取消当前任务',409);
    const config=validateShortConfig(input),{snapshot,manifest}=readShortSnapshot(projectRoot),audit=validateShortData(snapshot,config).audit;
    const id=randomUUID(),directory=join(runs,id),jobPath=join(directory,'job.json');
    const codeHashes=Object.fromEntries(['run-preview.mjs','short-data.mjs','short-engine.mjs','account-engine.mjs','corporate-actions.mjs','short-worker.mjs','short-service.mjs','metrics.mjs','../assets/data-backtest-io.js'].map(name=>[name,createHash('sha256').update(readFileSync(fileURLToPath(new URL(name,import.meta.url)))).digest('hex')]));
    const job={runId:id,status:'queued',createdAt:now().toISOString(),config,snapshotId:manifest.snapshotId,progress:{processed:0,total:audit.tradingDays},codeHashes};atomic(jobPath,job);
    let worker;
    try{worker=workerFactory?workerFactory({id,config}):new Worker(new URL('./short-worker.mjs',import.meta.url),{execArgv:[],workerData:{projectRoot,runId:id,config,snapshotId:manifest.snapshotId,
      snapshotFile:join(root,'snapshots',manifest.snapshotId,'data.json'),codeHashes}});}
    catch(error){atomic(jobPath,{...job,status:'failed',finishedAt:now().toISOString(),error:'工作进程启动失败：'+error.message});throw fail('工作进程启动失败：'+error.message,500);}
    active={id,worker,preview:createRunPreview({runId:id})};atomic(jobPath,{...job,status:'running',startedAt:now().toISOString()});
    const finish=(status,extra={})=>{const saved=get(id);if(['cancelled','interrupted','succeeded','failed'].includes(saved.status))return;atomic(jobPath,{...saved,...extra,status,finishedAt:now().toISOString()});if(active?.id===id)active=null;};
    worker.on('message',event=>{
      if(active?.id!==id||active.stopping)return;
      try{
        if(event.type==='progress')atomic(jobPath,{...get(id),progress:active.preview.receive(event.progress)});
        else if(event.type==='result'){
          const report={...event.report,createdAt:job.createdAt,finishedAt:now().toISOString(),artifacts:['result.json','fills.csv','orders.csv','daily.csv','events.json','return.svg','drawdown.svg','REPORT.md']};
          writeFileSync(join(directory,'fills.csv'),csvText([['runId','signalDate','date','code','side','quantity','open','price','commission','stampDuty','transferFee','cashDelta'],...report.fills.map(f=>[id,f.signalDate,f.date,f.code,f.side,f.quantity,f.open,f.price,f.commission,f.stampDuty,f.transferFee,f.cashDelta])]));
          writeFileSync(join(directory,'orders.csv'),csvText([['orderId','signalDate','code','side','quantity','filledQuantity','remaining','status','reason'],...report.orders.map(o=>[o.id,o.signalDate,o.code,o.side,o.quantity,o.filledQuantity,o.remaining,o.status,o.reason])]));
          writeFileSync(join(directory,'daily.csv'),csvText([['date','nav','benchmarkNav','cash','marketValue','equity','balanceVariance'],...report.daily.map(d=>[d.date,d.nav,d.benchmarkNav,d.cash,d.marketValue,d.equity,d.balanceVariance])]));
          atomic(join(directory,'events.json'),report.events);
          for(const mode of ['return','drawdown'])writeFileSync(join(directory,mode+'.svg'),createChartSvg(report,mode));
          writeFileSync(join(directory,'REPORT.md'),`# 短区间完整回测\n\n运行ID：${id}\n\n策略：${report.strategy.name}\n\n区间：${report.actualRange.start} 至 ${report.actualRange.end}，${report.observations}个交易日；净值基点${report.initial.date}。\n\n- 初始资金：${report.config.initialCash}元\n- 期末资产：${report.finalAccount.equity}元\n- 策略收益：${(report.metrics.strategy_return*100).toFixed(4)}%\n- 沪深300收益：${(report.metrics.benchmark_return*100).toFixed(4)}%\n- 相对净值超额收益：${(report.metrics.excess_return*100).toFixed(4)}%\n- 日终最大回撤：${(report.metrics.max_drawdown*100).toFixed(4)}%\n- 成交：${report.fills.length}笔；现金费用${report.fees.accountingFees}元；滑点已进入成交价，影响金额${report.fees.slippageImpact}元。\n\n账户核验：现金流水、持仓估值、已实现及未实现盈亏、非负现金、信号早于成交均通过。期末持仓按市值保留，未虚构卖出。\n\n数据SHA-256：${report.provenance.snapshotId}\n\n${report.strategy.boundary}\n\n撮合：${report.provenance.executionModel}\n\n本次短窗口来源未返回公司行动且前收盘价连续性检查通过；公司行动、ST、缺失交易状态等情况在运行前阻断。短样本年化仅为公式外推，不作为长期收益预期。\n\n费用来源及假设详见result.json的feeRules；逐笔成交、委托、每日账户、事件和图表位于同一目录。\n`);
          atomic(join(directory,'result.json'),report);
          finish('succeeded',{progress:{processed:report.observations,total:report.observations},checks:report.checks});atomic(join(root,'latest-run.json'),{runId:id});
          if(onCompleted)atomic(jobPath,{...get(id),database:onCompleted(get(id),report)});
        }else if(event.type==='failure')finish('failed',{error:event.message});
      }catch(e){finish('failed',{error:'结果保存失败：'+e.message});}
    });
    worker.on('error',error=>{if(active?.id===id&&!active.stopping)finish('failed',{error:error.message});});
    worker.on('exit',code=>{if(active?.id===id&&!active.stopping)finish('failed',{error:`工作进程中断（${code}），没有成功结果`});});
    return get(id);
  }
  async function cancel(id,{reason='用户取消任务；未发布收益',code}={}){
    const job=get(id);if(active?.id!==id)return job;const current=active;if(current.stopping)return current.stopping;
    atomic(join(runs,id,'job.json'),{...job,status:'cancelling'});
    current.stopping=Promise.resolve().then(()=>current.worker.terminate()).then(()=>{
      const done={...job,status:'cancelled',finishedAt:now().toISOString(),error:reason,...(code?{errorCode:code}:{})};
      atomic(join(runs,id,'job.json'),done);if(active===current)active=null;return done;
    }).catch(error=>{current.stopping=null;throw error;});
    return current.stopping;
  }
  return {spec,create,get:id=>{const job=get(id);return active?.id===id?active.preview.attach(job):job;},result,cancel,list};
}
