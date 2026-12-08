import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,copyFileSync,rmSync,readdirSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {execFileSync} from 'node:child_process';
import {serialize} from 'node:v8';
import {createPaperStep} from '../paper-step.mjs';
import {loadPaperInput} from '../backtest/paper-input-service.mjs';
import {runCoreBacktest} from '../backtest/core-engine.mjs';
const project=resolve(process.env.MQUANT_TEST_DATA_ROOT||resolve(import.meta.dirname,'../../..')),root=mkdtempSync(join(tmpdir(),'mquant-step-'));
const read=file=>JSON.parse(readFileSync(file,'utf8'));
const write=(file,value)=>{mkdirSync(dirname(file),{recursive:true});writeFileSync(file,JSON.stringify(value));};
let snapshotId,input,references=[],reports=new Map();
const storageRoot=join(root,'outputs/live-market-data/paper-step');
const catalog=()=>({core:{available:true,stocks:300,period:input.manifest.period},annual:{message:'not connected'},references,accounts:[],activeAccountId:null});
const make=options=>createPaperStep({projectRoot:root,referenceCatalog:catalog,...options});
async function complete(service,id){const end=Date.now()+60000;let view;do{await new Promise(resolve=>setTimeout(resolve,25));view=service.view(id);}while(view.status==='executing'&&Date.now()<end);assert.notEqual(view.status,'executing');assert.ok(['ready','completed'].includes(view.status),view.error);return view;}
before(async()=>{
  snapshotId=read(join(project,'outputs/paper-backtest-inputs/latest-snapshot.json')).snapshotId;
  for(const name of ['data.json','manifest.json']){const target=join(root,'outputs/paper-backtest-inputs/snapshots',snapshotId,name);mkdirSync(dirname(target),{recursive:true});copyFileSync(join(project,'outputs/paper-backtest-inputs/snapshots',snapshotId,name),target);}
  input=loadPaperInput(root,snapshotId);
  for(const strategyId of ['core_volume_price_trend_v1','kline_assisted_confirmation']){
    const runId=randomUUID(),report=await runCoreBacktest(input.snapshot,{strategy:{id:strategyId}},{runId,snapshotId}),folder=join(root,'outputs/core-backtest/runs',runId);
    write(join(folder,'job.json'),{runId,status:'succeeded',strategyId,dataSource:'paper-daily',snapshotId,config:report.config,configHash:report.configHash});write(join(folder,'result.json'),report);reports.set(runId,report);
    references.push({runId,name:report.strategy.name,strategyId,dataSource:'paper-daily',snapshotId,snapshotAvailable:true,available:true,period:report.config.period,initialCash:report.config.account.initialCash});
  }
  for(const folder of ['paper-replay','paper-desk','paper-backtest'])write(join(root,'outputs/live-market-data',folder,'keep.json'),{protected:folder});
});
after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
test('独立账户创建不预执行，创建请求幂等，旧账户与未绑定档案的来源隔离',()=>{
  const service=make(),body={referenceRunId:references[0].runId,requestId:randomUUID()},view=service.begin(body);assert.equal(view.revision,0);assert.equal(view.frame,null);assert.equal(view.daily.length,0);assert.equal(service.begin(body).id,view.id);
  assert.throws(()=>service.begin({...body,referenceRunId:references[1].runId}),/其他回测/);
  assert.equal(service.readiness().accounts.some(a=>a.id===view.id),true);
  for(const folder of ['paper-replay','paper-desk','paper-backtest'])assert.deepEqual(read(join(root,'outputs/live-market-data',folder,'keep.json')),{protected:folder});
  const jobFile=join(root,'outputs/core-backtest/runs',references[0].runId,'job.json'),bytes=readFileSync(jobFile);try{const job=JSON.parse(bytes);job.dataSource='audited-core';write(jobFile,job);assert.throws(()=>service.begin({referenceRunId:job.runId,requestId:randomUUID()}),/模拟盘数据档案/);}finally{writeFileSync(jobFile,bytes);}
});
for(const n of [0,1])test(references[n]?.strategyId||'两策略逐日执行 '+n,async()=>{
  let service=make();const account=service.begin({referenceRunId:references[n].runId,requestId:randomUUID()});let view=account;const reference=reports.get(references[n].runId);
  for(let day=0;day<reference.daily.length;day++){
    const body={id:account.id,expectedRevision:view.revision,requestId:randomUUID()};view=service.advance(body);assert.equal(view.status,'executing');view=await complete(service,account.id);
    assert.equal(view.revision,day+1);assert.equal(view.currentDate,reference.daily[day].date);assert.equal(view.comparison.mismatchedDays,0);
    assert.equal(service.advance(body).duplicate,true);assert.equal(service.view(account.id).revision,day+1);
    assert.equal(JSON.stringify(service.exportAccount(account.id)).includes('"checkpoint":"'),false);assert.equal(JSON.stringify(view).includes('reference-private'),false);
    if(day===9){service=make();view=service.view(account.id);assert.equal(view.revision,10);}
  }
  assert.equal(view.status,'completed');assert.deepEqual(view.daily,reference.daily);assert.equal(view.frame.account.equity,reference.finalAccount.equity);assert.equal(view.frame.fills.length,reference.fills.length);
  assert.throws(()=>service.advance({id:account.id,expectedRevision:view.revision,requestId:randomUUID()}),/固定档案区间/);
});
test('中断保留上一检查点，新实例手动按原请求恢复，不重复成交；跨实例写锁拒绝并发',async()=>{
  const worker=new EventEmitter(),service=make({workerFactory:()=>worker}),account=service.begin({referenceRunId:references[0].runId,requestId:randomUUID()}),body={id:account.id,expectedRevision:0,requestId:randomUUID()};
  assert.equal(service.advance(body).status,'executing');assert.throws(()=>make().advance(body),/另一个进程/);
  worker.emit('exit',1);assert.equal(service.view(account.id).status,'interrupted');assert.equal(service.view(account.id).revision,0);assert.equal(service.view(account.id).pending.requestId,body.requestId);
  const restarted=make();assert.equal(restarted.view(account.id).frame,null);assert.throws(()=>restarted.advance({...body,requestId:randomUUID()}),/原请求/);
  restarted.advance(body);const view=await complete(restarted,account.id);assert.equal(view.revision,1);assert.equal(view.frame.fills.length,0);assert.equal(restarted.advance(body).duplicate,true);
  assert.throws(()=>restarted.advance({...body,expectedRevision:1}),/绑定其他操作/);
});
test('损坏检查点、数据SHA或执行身份拒绝续跑，不采用孤立文件或最新版本',async()=>{
  const service=make(),a=service.begin({referenceRunId:references[0].runId,requestId:randomUUID()});service.advance({id:a.id,expectedRevision:0,requestId:randomUUID()});const view=await complete(service,a.id),folder=join(storageRoot,a.id),accountFile=join(folder,'account.json'),accountBytes=readFileSync(accountFile),account=JSON.parse(accountBytes),checkpointFile=join(folder,'revisions','1-'+account.checkpointHash+'.json'),checkpointBytes=readFileSync(checkpointFile);
  write(join(folder,'revisions','999-orphan.json'),{fake:true});assert.equal(make().view(a.id).revision,1);
  try{writeFileSync(checkpointFile,'{}');assert.throws(()=>service.view(a.id),/SHA/);}finally{writeFileSync(checkpointFile,checkpointBytes);}
  try{write(accountFile,{...account,codeHashes:{...account.codeHashes,'paper-step.mjs':'0'.repeat(64)}});assert.equal(make().view(a.id).status,'blocked');assert.throws(()=>make().advance({id:a.id,expectedRevision:1,requestId:randomUUID()}),/代码或运行时/);}finally{writeFileSync(accountFile,accountBytes);}
  const dataFile=input.file,bytes=readFileSync(dataFile);try{writeFileSync(dataFile,Buffer.concat([bytes,Buffer.from(' ')]));assert.throws(()=>service.advance({id:a.id,expectedRevision:1,requestId:randomUUID()}),/SHA/);}finally{writeFileSync(dataFile,bytes);}
  assert.deepEqual(readFileSync(accountFile),accountBytes);assert.equal(service.view(a.id).revision,view.revision);
});
test('进程退出留下的锁可恢复，非法写入与跨命名空间ID拒绝',async()=>{
  const service=make(),a=service.begin({referenceRunId:references[0].runId,requestId:randomUUID()});
  const exited=Number(execFileSync(process.execPath,['-e','process.stdout.write(String(process.pid))'],{encoding:'utf8',windowsHide:true}));assert.notEqual(exited,process.pid);
  write(join(storageRoot,a.id,'execution.lock'),{pid:exited,token:'old-owned-test-process'});service.advance({id:a.id,expectedRevision:0,requestId:randomUUID()});assert.equal((await complete(service,a.id)).revision,1);
  assert.throws(()=>service.view('../escape'),/ID无效/);assert.throws(()=>service.view(randomUUID()),/未找到/);assert.throws(()=>service.advance({id:a.id,expectedRevision:1,requestId:randomUUID(),checkpoint:'client-data'}),/稳定请求ID/);
  assert.equal(readdirSync(join(root,'outputs/live-market-data/paper-backtest')).length,1);
});

test('上一日线程的迟到退出不能中断同一账户下一日的新请求',async()=>{
  const workers=[],service=make({workerFactory:()=>{const worker=new EventEmitter();workers.push(worker);return worker;}}),a=service.begin({referenceRunId:references[0].runId,requestId:randomUUID()});
  service.advance({id:a.id,expectedRevision:0,requestId:randomUUID()});
  const result=await runCoreBacktest(input.snapshot,reports.get(references[0].runId).config,{runId:a.id,snapshotId},()=>{},null,{date:input.manifest.period.start});
  workers[0].emit('message',{type:'result',checkpoint:serialize(result.checkpoint).toString('base64'),frame:result.frame,daily:result.checkpoint.daily,completed:false});
  assert.equal(service.view(a.id).revision,1);const next={id:a.id,expectedRevision:1,requestId:randomUUID()};service.advance(next);
  workers[0].emit('exit',0);assert.equal(service.view(a.id).status,'executing');assert.equal(service.view(a.id).pending.requestId,next.requestId);
  workers[1].emit('exit',1);assert.equal(service.view(a.id).status,'interrupted');assert.equal(service.view(a.id).revision,1);
});
