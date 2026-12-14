import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate} from 'node:timers/promises';
import {createBacktestBatchService} from '../backtest/batch-service.mjs';

function fixture(t,overrides={}){
  const root=mkdtempSync(join(tmpdir(),'mquant-batch-')),jobs=new Map(),calls=[],archives=[];
  let serial=0,current=null,service;
  const options={projectRoot:root,autoSchedule:false,concurrency:1,
    buildItems:input=>input.ids.map(id=>({strategyId:id,name:id,config:{strategy:{id},period:input.config.period}})),
    start:async(config,item)=>{calls.push({config,item});if(config.strategy.id==='missing')throw Object.assign(Error('缺本策略输入'),{code:'INPUT_MISSING'});const runId='run-'+(++serial);const job={runId,engine:'annual',status:'running'};jobs.set(runId,job);return job;},
    get:id=>jobs.get(id),cancel:async id=>{jobs.get(id).status='cancelled';},
    archive:async job=>{archives.push(job.runId);return {status:'saved',id:'annual:'+job.runId};},...overrides};
  const open=()=>service=createBacktestBatchService(options);open();
  t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  return {root,jobs,calls,archives,get service(){return service;},open,create:ids=>service.create({ids,config:{period:{start:'2023-01-01',end:'2025-12-31'}}})};
}

test('服务端逐项接续，失败不中断后续项，保留三年日期和真实归档收据',async t=>{
  const f=fixture(t),batch=f.create(['first','missing','last']);
  await f.service.tick();assert.equal(f.service.get(batch.batchId).items[0].runId,'run-1');
  f.jobs.get('run-1').status='succeeded';await f.service.tick();await f.service.tick();await f.service.tick();
  assert.equal(f.calls[2].item.strategyId,'last');assert.equal(f.calls[2].item.runId,undefined);f.jobs.get('run-2').status='succeeded';await f.service.tick();await f.service.tick();
  const saved=f.service.get(batch.batchId);assert.equal(saved.status,'completed_with_errors');
  assert.deepEqual(saved.items.map(item=>item.status),['succeeded','failed','succeeded']);assert.deepEqual(f.archives,['run-1','run-2']);
  assert.ok(f.calls.every(call=>call.config.period.start==='2023-01-01'&&call.config.period.end==='2025-12-31'));
});

test('重启保留待运行项、runId及成功项，不自动启动；继续时不重算成功项',async t=>{
  const f=fixture(t),batch=f.create(['first','last']);await f.service.tick();f.jobs.get('run-1').status='succeeded';
  await f.service.close();f.open();assert.equal(f.service.get(batch.batchId).status,'paused');await f.service.tick();assert.equal(f.calls.length,1);
  f.service.resume(batch.batchId);await f.service.tick();await f.service.tick();assert.equal(f.calls.length,2);assert.equal(f.archives.length,1);
  assert.equal(f.service.get(batch.batchId).items[1].runId,'run-2');
});

test('未知启动收据在重启后明确中断，不能静默重复创建',async t=>{
  const f=fixture(t),batch=f.create(['first','last']);await f.service.close();
  const db=new DatabaseSync(join(f.root,'outputs/backtest-batches/queue.sqlite'));
  batch.status='running';batch.items[0].status='dispatching';db.prepare('UPDATE batches SET body=? WHERE id=?').run(JSON.stringify(batch),batch.batchId);db.close();f.open();
  f.service.resume(batch.batchId);await f.service.tick();assert.equal(f.calls.length,0);
  assert.equal(f.service.get(batch.batchId).items[0].errorCode,'BATCH_DISPATCH_UNCERTAIN');await f.service.tick();assert.equal(f.calls.length,0);
  assert.equal(f.service.get(batch.batchId).status,'paused');
  f.service.resume(batch.batchId);await f.service.tick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].config.strategy.id,'last');
});

test('重启中断任务从原参数重新执行，保留旧runId，已成功项不重算',async t=>{
  const f=fixture(t),batch=f.create(['first','last']);await f.service.tick();f.jobs.get('run-1').status='interrupted';
  await f.service.close();f.open();f.service.resume(batch.batchId);await f.service.tick();await f.service.tick();
  const item=f.service.get(batch.batchId).items[0];assert.equal(item.runId,'run-2');assert.equal(item.previousAttempts[0].runId,'run-1');assert.equal(f.calls[1].config.strategy.id,'first');
});

test('查询状态失败时暂停保留runId，不能误判失败并启动下一项',async t=>{
  const f=fixture(t,{get:()=>{throw Error('磁盘暂不可用');}}),batch=f.create(['first','last']);await f.service.tick();await f.service.tick();
  const saved=f.service.get(batch.batchId);assert.equal(saved.status,'paused');assert.equal(saved.items[0].runId,'run-1');assert.equal(f.calls.length,1);
});

test('结果归档失败可单独补存，不能把计算完成误报入库成功',async t=>{
  let ready=false;const f=fixture(t,{archive:async job=>{if(!ready)throw Error('结果库暂不可用');return {id:'annual:'+job.runId};}}),batch=f.create(['first']);
  await f.service.tick();f.jobs.get('run-1').status='succeeded';await f.service.tick();await f.service.tick();assert.equal(f.service.get(batch.batchId).items[0].status,'archive_pending');
  ready=true;f.service.resume(batch.batchId);await f.service.tick();await f.service.tick();assert.equal(f.service.get(batch.batchId).status,'succeeded');assert.equal(f.calls.length,1);
});

test('取消正在启动的批次仍终止迟到任务，待运行策略保留且不接续',async t=>{
  let release;const f=fixture(t,{start:config=>new Promise(resolve=>{release=resolve;})}),batch=f.create(['first','last']);
  const tick=f.service.tick();await setImmediate();await f.service.cancel(batch.batchId);f.jobs.set('late',{runId:'late',status:'running'});release({runId:'late',engine:'annual'});await tick;
  assert.equal(f.jobs.get('late').status,'cancelled');assert.equal(f.service.get(batch.batchId).status,'cancelled');assert.equal(f.service.get(batch.batchId).items[1].status,'pending');
});

test('显式暂停与归档竞态不覆盖暂停状态',async t=>{
  let release;const f=fixture(t,{archive:()=>new Promise(resolve=>{release=resolve;})}),batch=f.create(['first','last']);
  await f.service.tick();f.jobs.get('run-1').status='succeeded';const tick=f.service.tick();await setImmediate();f.service.pause('BACKTEST_REQUEST_SUPERSEDED');release({id:'annual:run-1'});await tick;
  const saved=f.service.get(batch.batchId);assert.equal(saved.status,'paused');assert.equal(saved.items[0].status,'succeeded');await f.service.tick();assert.equal(f.calls.length,1);
});

test('17条全部就绪时同一轮启动17个独立任务，互不依赖前一任务完成',async t=>{
  const f=fixture(t,{concurrency:undefined}),ids=Array.from({length:17},(_,index)=>'strategy_'+index),batch=f.create(ids);
  await f.service.tick();const live=f.service.get(batch.batchId);
  assert.equal(live.concurrency,17);assert.equal(f.calls.length,17);assert.equal(live.items.filter(item=>item.status==='running').length,17);
  assert.equal(new Set(live.items.map(item=>item.runId)).size,17);
  await f.service.cancel(batch.batchId);assert.ok([...f.jobs.values()].every(job=>job.status==='cancelled'));
});

test('默认全部策略同时处于running，单项缺输入不阻止其他项启动，完成时收据不互相覆盖',async t=>{
  const f=fixture(t,{concurrency:undefined}),batch=f.create(['first','missing','second','third']);
  await f.service.tick();const live=f.service.get(batch.batchId);
  assert.equal(live.mode,'parallel');assert.equal(live.concurrency,4);assert.equal(f.calls.length,4);
  assert.deepEqual(live.items.map(item=>item.status),['running','failed','running','running']);
  assert.equal(new Set(live.items.filter(item=>item.runId).map(item=>item.runId)).size,3);
  for(const job of f.jobs.values())job.status='succeeded';await f.service.tick();
  const done=f.service.get(batch.batchId);assert.equal(done.status,'completed_with_errors');assert.equal(f.archives.length,3);
  assert.ok(done.items.filter(item=>item.status==='succeeded').every(item=>item.database.id==='annual:'+item.runId));
});

test('单批次并发上限在重启后继续生效，不能抬高服务上限',async t=>{
  const f=fixture(t,{concurrency:3});
  const input={ids:Array.from({length:13},(_,i)=>'strategy_'+i),config:{period:{start:'2023-01-01',end:'2025-12-31'}}};
  for(const maxConcurrency of [0,-1,201,1.5,'1',null,true]){
    assert.throws(()=>f.service.create({...input,maxConcurrency}),{code:'BATCH_CONCURRENCY_INVALID'});
  }
  const batch=f.service.create({...input,maxConcurrency:1});
  assert.equal(batch.concurrency,1);
  await f.service.tick();assert.equal(f.calls.length,1);
  await f.service.close();f.open();
  assert.equal(f.service.resume(batch.batchId).concurrency,1);
  await f.service.tick();assert.equal(f.calls.length,1);
  f.jobs.get('run-1').status='succeeded';await f.service.tick();assert.equal(f.calls.length,2);
  await f.service.cancel(batch.batchId);
  assert.equal(f.service.create({...input,maxConcurrency:13}).concurrency,3);
});

test('服务端并发上限生效，一项结束即补槽，不等待其他运行项完成',async t=>{
  const f=fixture(t,{concurrency:2}),batch=f.create(['first','second','third']);await f.service.tick();
  assert.equal(f.calls.length,2);f.jobs.get('run-2').status='succeeded';await f.service.tick();
  assert.equal(f.calls.length,3);const saved=f.service.get(batch.batchId);
  assert.deepEqual(saved.items.map(item=>item.status),['running','succeeded','running']);
});

test('取消并行批次停止所有活动任务，某个取消失败保留可重试状态',async t=>{
  let fail=true;const stopped=[];const f=fixture(t,{concurrency:undefined,cancel:async id=>{stopped.push(id);if(fail&&id==='run-2')throw Error('退出失败');f.jobs.get(id).status='cancelled';}}),batch=f.create(['first','second','third']);
  await f.service.tick();await f.service.cancel(batch.batchId);assert.deepEqual(stopped,['run-1','run-2','run-3']);
  assert.equal(f.service.get(batch.batchId).pauseCode,'BATCH_CANCEL_FAILED');fail=false;await f.service.cancel(batch.batchId);
  assert.equal(f.service.get(batch.batchId).status,'cancelled');assert.ok([...f.jobs.values()].every(job=>job.status==='cancelled'));
});

test('并行重启保存全部活动runId；恢复只重算明确中断项，已成功项仅归档',async t=>{
  const f=fixture(t,{concurrency:undefined}),batch=f.create(['first','second','third']);await f.service.tick();
  f.jobs.get('run-1').status='succeeded';f.jobs.get('run-2').status='interrupted';f.jobs.get('run-3').status='interrupted';
  await f.service.close();f.open();assert.equal(f.service.get(batch.batchId).items.filter(item=>item.runId).length,3);
  f.service.resume(batch.batchId);await f.service.tick();assert.equal(f.calls.length,5);
  const saved=f.service.get(batch.batchId);assert.equal(saved.items[0].database.id,'annual:run-1');assert.deepEqual(saved.items.slice(1).map(item=>item.status),['running','running']);
});
