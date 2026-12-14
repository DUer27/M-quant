import {createRunPreview} from './run-preview.mjs';
import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {spawn} from 'node:child_process';
import {LONG_DEFAULT_CONFIG,prepareLongConfig,inspectLongSnapshot,blocked} from './long-data.mjs';
import {readAnnualPipeline} from './pipeline-status.mjs';
import {csvText,createChartSvg} from '../assets/data-backtest-io.js';
import {saveReportView,readReportView,completedProgress} from './report-view.mjs';
import {inspectLongUniverse} from './long-universe.mjs';
const read=(path,fallback=null)=>existsSync(path)?JSON.parse(readFileSync(path,'utf8')):fallback;
function atomic(path,value){mkdirSync(join(path,'..'),{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(value,null,2));renameSync(temp,path);}

export function createLongBacktestService({projectRoot,python=process.env.PYTHON||'python',workerFactory,spawnProcess=spawn,onCompleted,recoverInterrupted=true}={}){
  const root=join(projectRoot,'outputs/long-backtest'),runs=join(root,'runs');mkdirSync(runs,{recursive:true});
  let active=null,preparing=null;
  if(recoverInterrupted)for(const id of readdirSync(runs))if(/^[a-f0-9-]{36}$/.test(id)){
    const job=read(join(runs,id,'job.json'));if(job&&['running','queued','cancelling'].includes(job.status))atomic(join(runs,id,'job.json'),{...job,status:'interrupted',error:'平台重启，年度任务中断；不发布部分收益'});
  }
  const get=id=>{if(!/^[a-f0-9-]{36}$/.test(id||''))throw blocked('年度任务ID无效');const j=read(join(runs,id,'job.json'));if(!j)throw Object.assign(Error('未找到年度任务'),{status:404});return completedProgress(j);};
  const list=()=>readdirSync(runs).filter(id=>/^[a-f0-9-]{36}$/.test(id)&&existsSync(join(runs,id,'job.json'))).map(get).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,20);
  function spec(){const availability=inspectLongSnapshot(projectRoot),manifest=availability.manifest,readiness=read(join(root,'readiness.json'));
    return {schema:'long-backtest-service.v1',defaults:LONG_DEFAULT_CONFIG,target:'历史沪深北全A，2023—2025连续三年，年度统计不重置账户',
      snapshot:manifest,canSubmit:availability.available,canRunBacktest:availability.available,submissionBlocker:availability.available?null:{code:availability.code,message:availability.message},snapshotFile:{present:availability.available,bytes:availability.bytes??null},requiresRuntimeAudit:true,readiness,pipeline:readAnnualPipeline(root),
      preparation:{...read(join(root,'preparation-status.json'),{state:'not_started'}),running:!!preparing},activeRunId:active?.id||null,runs:list(),
      limitations:['无数据时展示阻断原因，不返回模拟收益','红利税为固定税率假设，默认0%为税前红利','未知公司行动和退市退出仍须明确证据或停止；完整三年零碎送转股默认向下取整并披露发生日估值差，可选择严格模式。其他区间默认严格停止']};}
  function prepare(input={}){
    if(preparing||active)throw blocked('已有年度准备或回测任务运行中');
    if(Object.keys(input).some(k=>!['startYear','endYear'].includes(k)))throw blocked('年度准备仅接受startYear和endYear');
    const startYear=input.startYear??2023,endYear=input.endYear??2025;
    if(!Number.isInteger(startYear)||!Number.isInteger(endYear)||startYear<2023||endYear>2025||startYear>endYear)throw blocked('请选择2023—2025内的完整年度');
    atomic(join(root,'preparation-status.json'),{state:'running',phase:'starting',processed:0,total:0});
    const child=spawnProcess(python,[join(projectRoot,'tools/prepare_long_backtest.py'),'--project-root',projectRoot,'--start-year',String(startYear),'--end-year',String(endYear)],
      {cwd:projectRoot,windowsHide:true,stdio:['ignore','ignore','pipe']});preparing=child;let stderr='';
    child.stderr?.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-3000);});
    child.on('error',e=>{if(preparing===child)preparing=null;atomic(join(root,'preparation-status.json'),{state:'failed',error:e.message});});
    child.on('exit',code=>{if(preparing===child)preparing=null;if(code)atomic(join(root,'preparation-status.json'),{state:'failed',error:stderr||'年度数据检查退出：'+code});});
    return spec();
  }
  function save(directory,report){
    const table=(file,keys,rows)=>writeFileSync(join(directory,file),csvText([keys,...rows.map(r=>keys.map(k=>r[k]))]));
    table('yearly.csv',['period','observations','strategyReturn','benchmarkReturn','excessReturn'],report.yearly);
    table('daily.csv',['date','nav','benchmarkNav','cash','marketValue','dividendsReceivable','equity'],report.daily);
    table('fills.csv',['date','signalDate','code','side','quantity','price','commission','stampDuty','transferFee','cashAfter'],report.fills);
    atomic(join(directory,'corporate-actions.json'),{summary:report.corporateActions,entries:report.corporateActionLedger});
    atomic(join(directory,'result.json'),report);
    saveReportView(directory,report);
    writeFileSync(join(directory,'return.svg'),createChartSvg(report,'return'));
    writeFileSync(join(directory,'REPORT.md'),`# 全A年度连续回测\n\n运行ID：${report.runId}\n\n请求区间：${report.config.period.start}至${report.config.period.end}\n\n实际交易区间：${report.actualRange.start}至${report.actualRange.end}，${report.observations}日\n\n初始资金：${report.config.account.initialCash}元；期末资产：${report.finalAccount.equity}元\n\n${report.yearly.map(r=>`${r.period}年：策略收益${(r.strategyReturn*100).toFixed(4)}%，基准${(r.benchmarkReturn*100).toFixed(4)}%`).join('\n\n')}\n\n年度边界不清仓、不重置账户或调仓周期。\n\n${report.corporateActions.taxNotice}\n\n${report.provenance.executionModel}\n\n快照SHA-256：${report.provenance.snapshotId}\n`);
    const fraction=report.corporateActions?.fractionalAllocation;
    if(fraction){
      writeFileSync(join(directory,'REPORT.md'),`\n零碎股口径：${fraction.notice}\n\n近似分配${fraction.count}笔，累计舍去${fraction.discardedFractionalQuantity}股，按各次发生日收盘价合计估值差${fraction.estimatedValueDifference}元。${fraction.valuationBasis}。\n`,{flag:'a'});
      atomic(join(directory,'fractional-allocations.json'),{summary:fraction,entries:report.corporateActionLedger.filter(row=>row.phase==='fractional_allocation')});
    }
  }
  function create(input={}){
    if(active||preparing)throw blocked('已有年度任务运行中');const prepared=prepareLongConfig(input),availability=inspectLongSnapshot(projectRoot);
    if(!availability.available)throw blocked('全A年度数据未就绪：'+availability.message,availability.code);
    const manifest=availability.manifest;
    const universe=inspectUniverse(prepared.config);if(!universe.available)throw blocked(universe.message,universe.code);
    const files=['run-preview.mjs','long-data.mjs','long-data-validation.mjs','long-validation-cache.mjs','long-universe.mjs','long-engine.mjs','long-worker.mjs','account-engine.mjs','corporate-actions.mjs','market-rules.mjs','metrics.mjs','contracts.mjs','../assets/fractional-shares.js','spec.mjs','adapters/core-volume-price.mjs','adapters/kline-confirmation.mjs','kline-factors.mjs','factor-availability.mjs'];
    const codeHashes=Object.fromEntries(files.map(name=>[name,createHash('sha256').update(readFileSync(fileURLToPath(new URL(name,import.meta.url)))).digest('hex')]));
    const id=randomUUID(),directory=join(runs,id),jobPath=join(directory,'job.json'),job={runId:id,status:'running',createdAt:new Date().toISOString(),config:prepared.config,configHash:prepared.configHash,snapshotId:manifest.snapshotId,codeHashes,progress:{phase:'auditing',processed:0,total:0}};
    job.universeBinding=universe.binding;
    atomic(jobPath,job);let worker;
    try{worker=workerFactory?workerFactory(job):new Worker(new URL('./long-worker.mjs',import.meta.url),{execArgv:[],workerData:{projectRoot,runId:id,config:prepared.config,snapshotId:manifest.snapshotId,codeHashes,universeBinding:universe.binding}});}
    catch(e){atomic(jobPath,{...job,status:'failed',error:e.message});throw e;}
    active={id,worker,preview:createRunPreview({runId:id})};
    function finish(status,extra={}){if(active?.id!==id)return;atomic(jobPath,{...get(id),...extra,status,finishedAt:new Date().toISOString()});active=null;}
    worker.on('message',event=>{if(active?.id!==id||active.stopping)return;try{
      if(event.type==='progress')atomic(jobPath,{...get(id),progress:active.preview.receive(event.progress)});
      else if(event.type==='failure')finish('failed',{error:event.message,errorCode:event.code});
      else if(event.type==='result'){
        const report={...event.report,createdAt:job.createdAt,finishedAt:new Date().toISOString()};
        atomic(jobPath,{...get(id),progress:{...get(id).progress,phase:'saving',processed:report.observations,total:report.observations}});
        save(directory,report);
        finish('succeeded',{checks:report.checks,progress:{phase:'completed',processed:report.observations,total:report.observations,date:report.actualRange.end}});
        atomic(join(root,'latest-run.json'),{runId:id});
        if(onCompleted){let database;try{database=onCompleted(get(id),report);}catch(error){database={status:'pending',error:error.message};}atomic(jobPath,{...get(id),database});}
      }
    }catch(e){finish('failed',{error:e.message});}});
    worker.on('error',e=>{if(active?.id===id&&!active.stopping)finish('failed',{error:e.message});});worker.on('exit',code=>{if(active?.id===id&&!active.stopping)finish('failed',{error:'年度工作进程退出：'+code});});
    return get(id);
  }
  async function cancel(id,{reason='用户取消，不发布部分收益',code}={}){
    const job=get(id);if(active?.id!==id)return job;const current=active;if(current.stopping)return current.stopping;
    atomic(join(runs,id,'job.json'),{...job,status:'cancelling'});
    current.stopping=Promise.resolve().then(()=>current.worker.terminate()).then(()=>{
      const saved={...job,status:'cancelled',finishedAt:new Date().toISOString(),error:reason,...(code?{errorCode:code}:{})};
      atomic(join(runs,id,'job.json'),saved);if(active===current)active=null;return saved;
    }).catch(error=>{current.stopping=null;throw error;});
    return current.stopping;
  }
  function result(id){if(get(id).status!=='succeeded')throw blocked('年度任务尚未成功，不展示收益');return read(join(runs,id,'result.json'));}
  function resultFile(id){if(get(id).status!=='succeeded')throw blocked('年度任务尚未成功，不展示收益');const file=join(runs,id,'result.json');if(!existsSync(file))throw Object.assign(Error('年度完整报告文件缺失，请检查服务器归档'),{status:404});return file;}
  function summary(id){resultFile(id);return readReportView(join(runs,id));}
  function inspectUniverse(config){const current=inspectLongSnapshot(projectRoot);if(!current.available)return current;
    return inspectLongUniverse(projectRoot,{strategyId:config.strategy.id,universeId:config.universe.id,period:config.period},current.manifest);}
  return {spec,prepare,create,inspectUniverse,list,get:id=>{const job=get(id);return active?.id===id?active.preview.attach(job):job;},cancel,result,summary,resultFile,availability:()=>({...inspectLongSnapshot(projectRoot),activeRunId:active?.id||null})};
}
