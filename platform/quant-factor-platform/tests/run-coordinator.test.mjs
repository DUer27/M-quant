import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {createBacktestRunCoordinator,REPLACEMENT_REASON} from '../backtest/run-coordinator.mjs';

function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
function fixture(){
  const coordinator=createBacktestRunCoordinator(),jobs=new Map(),events=[];
  let count=0,maximum=0;
  function run(name,{stopping}={}){
    return coordinator.start({
      create(){const id=randomUUID(),job={runId:id,status:'running',name};jobs.set(id,job);count++;maximum=Math.max(maximum,count);events.push('start:'+name);return {...job};},
      get(id){const job=jobs.get(id);if(!job)throw Object.assign(Error('not found'),{status:404});return job;},
      async cancel(id,options){const job=jobs.get(id);events.push('stop:'+job.name);if(stopping)await stopping.promise;count--;Object.assign(job,{status:'cancelled',...options});events.push('exit:'+job.name);return {...job};},
    });
  }
  return {coordinator,run,jobs,events,maximum:()=>maximum};
}

test('不同入口的新任务等待旧任务完全退出，标注自动中断原因，最多一个任务运行',async()=>{
  const f=fixture(),stopping=deferred(),old=await f.run('annual',{stopping});
  const next=f.run('comparison');await setImmediate();
  assert.deepEqual(f.events,['start:annual','stop:annual']);
  stopping.resolve();const job=await next;
  assert.equal(job.replacedRunId,old.runId);assert.equal(f.jobs.get(old.runId).status,'cancelled');
  assert.equal(f.jobs.get(old.runId).reason,REPLACEMENT_REASON);assert.equal(f.jobs.get(old.runId).code,'BACKTEST_REPLACED');
  assert.deepEqual(f.events,['start:annual','stop:annual','exit:annual','start:comparison']);assert.equal(f.maximum(),1);
});

test('连续新请求只启动仍待处理的最新一个，中间请求不会额外创建工作线程',async()=>{
  const f=fixture(),stopping=deferred();await f.run('old',{stopping});
  const first=f.run('first'),firstRejected=assert.rejects(first,{code:'BACKTEST_REQUEST_SUPERSEDED'});await setImmediate();
  const second=f.run('second'),secondRejected=assert.rejects(second,{code:'BACKTEST_REQUEST_SUPERSEDED'});
  const latest=f.run('latest');stopping.resolve();
  await Promise.all([firstRejected,secondRejected,latest]);
  assert.deepEqual(f.events,['start:old','stop:old','exit:old','start:latest']);assert.equal(f.maximum(),1);
});

test('手动取消与新请求同时发生也等待取消完成，不因旧任务先清空active而重叠',async()=>{
  const f=fixture(),old=await f.run('old'),stopping=deferred();
  const cancel=f.coordinator.cancel(old.runId,async id=>{f.events.push('manual-stop');await stopping.promise;f.jobs.get(id).status='cancelled';f.events.push('manual-exit');return {status:'cancelled'};});
  await setImmediate();const next=f.run('new');await setImmediate();assert.ok(!f.events.includes('start:new'));
  stopping.resolve();await cancel;await next;
  assert.ok(f.events.indexOf('manual-exit')<f.events.indexOf('start:new'));
});

test('已完成记录不被新任务取消或删除，已释放的临时会话也不阻塞',async()=>{
  const f=fixture(),completed=await f.run('completed');f.jobs.get(completed.runId).status='succeeded';
  const next=await f.run('next');assert.equal(f.jobs.get(completed.runId).status,'succeeded');assert.equal(next.replacedRunId,undefined);
  f.jobs.delete(next.runId);assert.equal((await f.run('after-released')).name,'after-released');
  assert.ok(!f.events.some(event=>event.startsWith('stop:')));
});

test('旧任务终止失败时不启动新任务，异常后调度队列仍可继续',async()=>{
  const coordinator=createBacktestRunCoordinator();let attempts=0,created=0;
  await coordinator.start({create:()=>({runId:'old',status:'running'}),get:()=>({status:'running'}),cancel:async()=>{if(++attempts===1)throw Error('termination failed');return {status:'cancelled'};}});
  const next=()=>coordinator.start({create:()=>{created++;return {runId:'new',status:'running'};},get:()=>({status:'running'}),cancel:async()=>{}});
  await assert.rejects(next(),/termination failed/);assert.equal(created,0);
  assert.equal((await next()).runId,'new');assert.equal(created,1);
});

test('停止旧任务后的新任务启动失败不会遗留假运行状态',async()=>{
  const f=fixture(),old=await f.run('old');
  await assert.rejects(f.coordinator.start({create:()=>{throw Error('invalid current input');}}),/invalid current input/);
  assert.equal(f.jobs.get(old.runId).status,'cancelled');assert.equal((await f.run('retry')).name,'retry');
});

test('真实Worker先触发exit再创建新任务，而不只是修改旧任务状态',async t=>{
  const coordinator=createBacktestRunCoordinator(),events=[];let worker;
  t.after(async()=>{await worker?.terminate();});
  await coordinator.start({create(){worker=new Worker("require('node:worker_threads').parentPort.postMessage('ready');setInterval(()=>{},1000)",{eval:true});worker.on('exit',()=>events.push('exited'));return {runId:'real-worker',status:'running'};},get:()=>({status:'running'}),cancel:async()=>{await worker.terminate();return {status:'cancelled'};}});
  await once(worker,'message');
  await coordinator.start({create(){assert.deepEqual(events,['exited']);events.push('new-created');return {runId:'new',status:'running'};},get:()=>({status:'running'}),cancel:async()=>{}});
  assert.deepEqual(events,['exited','new-created']);
});

test('旧批次在新回测开始后不能用下一条策略重新抢回执行权',async()=>{
  const coordinator=createBacktestRunCoordinator(),jobs=new Map();let count=0;
  function start(id,afterRunId){return coordinator.start({afterRunId,create:()=>{count++;const job={runId:id,status:'running'};jobs.set(id,job);return job;},get:runId=>jobs.get(runId),cancel:async runId=>{jobs.get(runId).status='cancelled';}});}
  await start('batch-first');jobs.get('batch-first').status='succeeded';
  await start('batch-second','batch-first');assert.equal(count,2);
  await start('new-request');
  await assert.rejects(start('stale-batch-third','batch-second'),{code:'BACKTEST_REQUEST_SUPERSEDED'});
  assert.equal(count,3);assert.equal(jobs.get('new-request').status,'running');
});

test('批量成功项之后连续输入失败仍继续后续策略，独立新请求失败也会撤销旧批次',async()=>{
  const coordinator=createBacktestRunCoordinator(),jobs=new Map();let count=0;
  const start=(id,afterRunId,fail=false)=>coordinator.start({afterRunId,create:()=>{if(fail)throw Error('本策略缺少历史输入');count++;const job={runId:id,status:'succeeded'};jobs.set(id,job);return job;},get:runId=>jobs.get(runId),cancel:async()=>{throw Error('终态任务不应取消');}});
  await start('first');
  await assert.rejects(start('missing-1','first',true),/缺少历史输入/);
  await assert.rejects(start('missing-2','first',true),/缺少历史输入/);
  await start('last','first');assert.equal(count,2);
  await assert.rejects(start('independent',undefined,true),/缺少历史输入/);
  await assert.rejects(start('stale','last'),{code:'BACKTEST_REQUEST_SUPERSEDED'});
  assert.equal(count,2);
});

test('新请求正等待旧线程退出时，旧批次也不能撤销这个新请求',async()=>{
  const coordinator=createBacktestRunCoordinator(),stopping=deferred();let created=false;
  await coordinator.start({create:()=>({runId:'old',status:'running'}),get:()=>({status:'running'}),cancel:()=>stopping.promise});
  const latest=coordinator.start({create:()=>{created=true;return {runId:'latest',status:'running'};},get:()=>({status:'running'}),cancel:async()=>{}});await setImmediate();
  await assert.rejects(coordinator.start({afterRunId:'old',create:()=>{throw Error('不能启动旧批次');}}),{code:'BACKTEST_REQUEST_SUPERSEDED'});
  stopping.resolve();await latest;assert.equal(created,true);
});
