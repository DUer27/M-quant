import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Worker} from 'node:worker_threads';
import {mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createValidationBroker,createValidationClient} from '../backtest/validation-coordinator.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';
import {createLiveComparisonService} from '../backtest/live-comparison-service.mjs';

const key='a'.repeat(64),tick=()=>new Promise(resolve=>setImmediate(resolve));
function endpoint(broker){
  const port=new EventEmitter(),worker={postMessage:event=>queueMicrotask(()=>port.emit('message',event))};
  port.postMessage=event=>queueMicrotask(()=>broker.handle(worker,event));
  return {worker,client:createValidationClient(port)};
}

test('相同数据的并行核验串行复用，不同数据继续执行，主线程保持可响应',async()=>{
  const broker=createValidationBroker(),one=endpoint(broker),two=endpoint(broker),order=[];let release,waited=false;
  const gate=new Promise(resolve=>{release=resolve;});
  const first=one.client.run(key,async()=>{order.push('first');await gate;});
  const second=two.client.run(key,()=>order.push('second'),()=>{waited=true;});
  await tick();assert.deepEqual(order,['first']);assert.equal(waited,true);
  await two.client.run('b'.repeat(64),()=>order.push('independent'));assert.deepEqual(order,['first','independent']);
  release();await Promise.all([first,second]);await tick();assert.deepEqual(order,['first','independent','second']);assert.equal(broker.size,0);one.client.close();two.client.close();
});

test('持有核验任务抛错后立即释放，下一任务正常接续',async()=>{
  const broker=createValidationBroker(),one=endpoint(broker),two=endpoint(broker);
  const failed=one.client.run(key,()=>{throw Error('本次数据核验失败');});
  const next=two.client.run(key,()=>42);await assert.rejects(failed,/本次数据核验失败/);assert.equal(await next,42);await tick();assert.equal(broker.size,0);one.client.close();two.client.close();
});

test('工作进程终止时清除所有权及队列，旧任务迟到释放不能解锁新任务',async()=>{
  const broker=createValidationBroker(),one=endpoint(broker),two=endpoint(broker),three=endpoint(broker);let stopOld,stopNew,entered=false;
  const old=one.client.run(key,()=>new Promise(resolve=>{stopOld=resolve;}));
  const active=two.client.run(key,()=>new Promise(resolve=>{entered=true;stopNew=resolve;}));
  const cancelled=three.client.run(key,()=>{throw Error('已取消队列不应进入');});const rejected=assert.rejects(cancelled,/已取消/);
  await tick();broker.detach(three.worker);three.client.close();await rejected;broker.detach(one.worker);await tick();assert.equal(entered,true);
  stopOld();await old;await tick();assert.equal(broker.size,1);stopNew();await active;await tick();assert.equal(broker.size,0);one.client.close();two.client.close();
});

test('已取消任务迟到的核验请求不占用新任务的共用队列',async t=>{
  let replies=0,worker;
  const service=createLiveComparisonService({projectRoot:process.cwd(),workerFactory:()=>{worker=new EventEmitter();worker.terminate=async()=>0;worker.postMessage=()=>{replies++;};return worker;}});t.after(()=>service.close());
  const job=service.create({strategyIds:['core_volume_price_trend_v1'],start:'2023-01-01',end:'2025-12-31',initialCash:1000000});await service.cancel(job.id);
  worker.emit('message',{type:'validation:acquire',requestId:'late-cancelled-request',key});await tick();assert.equal(replies,0);
});

test('两个真实工作进程共享哈希、共用行情及因子凭证，仅一个执行完整检查',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-shared-validation-'));const {snapshotId}=writeLongSnapshotFixture(root),broker=createValidationBroker(),workers=[];
  t.after(async()=>{await Promise.all(workers.map(worker=>worker.terminate()));rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const script=`const {parentPort,workerData}=require('node:worker_threads');
  (async()=>{const {openLongDatasetAsync,prepareLongConfig}=await import(workerData.dataUrl);const {runLongBacktest}=await import(workerData.engineUrl);const {createValidationClient}=await import(workerData.coordinatorUrl);const base=createValidationClient(parentPort);let first=true;const coordinator={run:(key,action,onWait)=>base.run(key,async()=>{if(first){first=false;await new Promise(resolve=>setTimeout(resolve,50));}return action();},onWait)};let dataset;
  try{dataset=await openLongDatasetAsync(workerData.root,{validationCoordinator:coordinator});const report=await runLongBacktest(dataset.store,prepareLongConfig({period:{start:'2023-12-25',end:'2024-01-05'}}).config,{runId:'synthetic-shared',snapshotId:dataset.manifest.snapshotId});parentPort.postMessage({type:'result',value:{validation:report.dataAudit.validation,metrics:report.metrics,checks:report.checks}});}finally{dataset?.close();base.close();}})().catch(error=>{throw error;});`;
  const run=()=>new Promise((resolve,reject)=>{
    const worker=new Worker(script,{eval:true,execArgv:[],workerData:{root,dataUrl:new URL('../backtest/long-data.mjs',import.meta.url).href,engineUrl:new URL('../backtest/long-engine.mjs',import.meta.url).href,coordinatorUrl:new URL('../backtest/validation-coordinator.mjs',import.meta.url).href}});workers.push(worker);
    worker.on('message',event=>{if(!broker.handle(worker,event)&&event.type==='result')resolve(event.value);});worker.on('error',reject);worker.on('exit',()=>broker.detach(worker));
  });
  const reports=await Promise.all([run(),run()]);assert.deepEqual(reports.map(row=>row.validation.integrity).sort(),['cached','full']);assert.deepEqual(reports.map(row=>row.validation.market).sort(),['cached','full']);assert.deepEqual(reports.map(row=>row.validation.factors).sort(),['cached','full']);
  assert.deepEqual(reports[0].metrics,reports[1].metrics);assert.deepEqual(reports[0].checks,reports[1].checks);
  const receipts=readdirSync(join(root,'outputs/long-backtest/validation-cache',snapshotId));assert.equal(receipts.length,3);assert.ok(receipts.every(name=>/^(integrity|market-[a-f0-9]+|factors-[a-f0-9]+)\.json\.gz$/.test(name)));
});
