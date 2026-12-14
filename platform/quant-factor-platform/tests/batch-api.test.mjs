import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import {createStrategyBacktestService} from '../backtest/service.mjs';
import {LONG_DEFAULT_CONFIG} from '../backtest/long-data.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';
import {Worker} from 'node:worker_threads';
import {createQuantEngineerDb} from '../quant-engineer-db.mjs';
import {createPythonSession} from '../backtest/python-runtime/session.mjs';
import {pythonProduct} from './fixtures/python-strategy-fixture.mjs';

test('真实HTTP批次使用各自规则与股票池，刷新可读取，缺输入逐条留档，跨域与重复策略拒绝',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-batch-api-'));writeLongSnapshotFixture(root);
  const handler=createStrategyBacktestService({projectRoot:root,getDefinitions:()=>[],getLiveStrategies:()=>[{id:'capital_follow_v0',name:'资金跟随'}],
    sendJson:(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value));},
    readJsonBody:async req=>{let body='';for await(const chunk of req)body+=chunk;return JSON.parse(body||'{}');}});
  const server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/';
  async function request(route,input,headers={}){const response=await fetch(base+route,input===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(input)});return {status:response.status,data:await response.json()};}
  let id;t.after(async()=>{if(id)await request('batches/'+id+'/cancel',{});server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const input={strategyIds:['capital_follow_v0','ak_volume_trend_quality_combo'],config:structuredClone(LONG_DEFAULT_CONFIG)};
  assert.equal((await request('batches',input,{Origin:'https://other.invalid'})).status,403);
  assert.equal((await request('batches',{...input,strategyIds:['unknown']})).status,400);
  assert.equal((await request('batches',{...input,strategyIds:['capital_follow_v0','capital_follow_v0']})).status,400);
  assert.equal((await request('batches',{...input,strategyIds:['structured_reversal_csi500_v1']})).status,400);
  assert.equal((await request('batches',{...input,maxConcurrency:0})).status,400);
  const created=await request('batches',{...input,maxConcurrency:1});assert.equal(created.status,202);id=created.data.batchId;
  assert.equal(created.data.concurrency,1);
  assert.equal(created.data.items[1].config.universe.id,'csi300');assert.equal(created.data.items[1].config.benchmark.id,'000300.XSHG');
  assert.deepEqual(created.data.items[1].config.period,input.config.period);assert.equal((await request('batches',input)).status,409);
  for(let i=0;i<60;i++){const batch=(await request('batches/'+id)).data;if(batch.status==='completed_with_errors')break;await setTimeout(100);}
  const saved=(await request('batches/'+id)).data;assert.equal(saved.status,'completed_with_errors');assert.ok(saved.items.every(item=>item.status==='failed'&&!item.runId));
  assert.equal((await request('batches')).data.batches[0].batchId,id);
  assert.equal((await request('runs')).data.runs.length,0);
});

async function parallelFixture(t){
  const root=mkdtempSync(join(tmpdir(),'mquant-parallel-api-'));writeLongSnapshotFixture(root,{symbolCount:80});
  const file=join(root,'outputs/long-backtest/latest-snapshot.json'),manifest=JSON.parse(readFileSync(file,'utf8'));
  writeFileSync(file,JSON.stringify({...manifest,universe:{id:'all_a'}}));
  const workers=[];
  // 两个真实Worker先在测试屏障等待，证明它们同时存活后才放行短区间合成行情。
  const gate=`const {parentPort,workerData}=require('node:worker_threads');(async()=>{await new Promise(resolve=>parentPort.once('message',resolve));await import(workerData.moduleUrl);})().catch(error=>{throw error;});`;
  const handler=createStrategyBacktestService({projectRoot:root,getDefinitions:()=>[],getLiveStrategies:()=>[],workerFactories:{annual:job=>{
    const worker=new Worker(gate,{eval:true,workerData:{projectRoot:root,runId:job.runId,config:job.config,snapshotId:job.snapshotId,codeHashes:job.codeHashes,moduleUrl:new URL('../backtest/long-worker.mjs',import.meta.url).href}});
    workers.push({worker,job});return worker;
  }},sendJson:(res,value,status=200)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value)),
    readJsonBody:async req=>{let body='';for await(const chunk of req)body+=chunk;return JSON.parse(body||'{}');}});
  const server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/';
  async function request(route,input){const response=await fetch(base+route,input===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});return {status:response.status,data:await response.json()};}
  async function until(read,predicate){let value;for(let i=0;i<150;i++){value=await read();if(predicate(value))return value;await setTimeout(50);}assert.fail('等待状态超时：'+JSON.stringify(value));}
  t.after(async()=>{for(const batch of (await request('batches')).data.batches)await request('batches/'+batch.batchId+'/cancel',{});for(const {worker} of workers)await worker.terminate();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const config=structuredClone(LONG_DEFAULT_CONFIG);config.period={start:'2023-01-03',end:'2023-01-06',endPolicy:'explicit'};
  const created=await request('batches',{strategyIds:['core_volume_price_trend_v1','kline_assisted_confirmation'],config});assert.equal(created.status,202);
  const id=created.data.batchId;
  const running=await until(async()=>(await request('batches/'+id)).data,batch=>batch.items.every(item=>item.status==='running'));
  return {root,request,until,workers,config,id,running};
}

test('真实并行Worker：核心和K线同时运行独立四日合成回测并各自归档，不相互标记中断',async t=>{
  const f=await parallelFixture(t);assert.equal(f.workers.length,2);assert.equal(f.running.concurrency,2);
  const ids=f.running.items.map(item=>item.runId);assert.equal(new Set(ids).size,2);
  const status=(await f.request('execution-status')).data;assert.deepEqual(new Set(status.parallelRunIds),new Set(ids));
  for(const id of ids)assert.equal((await f.request('runs/'+id)).data.status,'running');
  for(const {worker} of f.workers)worker.postMessage('start-short-synthetic-only');
  const batch=await f.until(async()=>(await f.request('batches/'+f.id)).data,batch=>!['queued','running'].includes(batch.status));
  assert.equal(batch.status,'succeeded',JSON.stringify(batch.items));
  for(const item of batch.items){
    const report=(await f.request('runs/'+item.runId+'/summary')).data;
    assert.equal(report.strategy.id,item.strategyId);assert.equal(report.observations,4);assert.equal(item.database.id,'annual:'+item.runId);
    const record=(await f.request('database/runs/'+encodeURIComponent(item.database.id))).data;
    assert.ok(JSON.stringify(record).includes(item.strategyId));
  }
});

test('并行任务互不取消：单独新回测不停止批次，取消一个runId不终止另一个策略',async t=>{
  const f=await parallelFixture(t);
  const standalone=await f.request('runs',f.config);assert.equal(standalone.status,202);assert.equal(f.workers.length,3);
  for(const item of f.running.items)assert.equal((await f.request('runs/'+item.runId)).data.status,'running');
  await f.request('runs/'+standalone.data.runId+'/cancel',{});
  const first=f.running.items[0],second=f.running.items[1];await f.request('runs/'+first.runId+'/cancel',{});
  assert.equal((await f.request('runs/'+first.runId)).data.status,'cancelled');assert.equal((await f.request('runs/'+second.runId)).data.status,'running');
  f.workers.find(row=>row.job.runId===second.runId).worker.postMessage('start-short-synthetic-only');
  const done=await f.until(async()=>(await f.request('batches/'+f.id)).data,batch=>batch.status==='completed_with_errors');
  assert.deepEqual(done.items.map(item=>item.status),['cancelled','succeeded']);assert.equal((await f.request('runs/'+first.runId+'/summary')).status,409);
});

test('全新Python策略无需新增适配器：发布后自动加入目录，独立Python进程并行运行并分别归档',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-python-parallel-'));writeLongSnapshotFixture(root);
  const file=join(root,'outputs/long-backtest/latest-snapshot.json'),manifest=JSON.parse(readFileSync(file,'utf8'));writeFileSync(file,JSON.stringify({...manifest,universe:{id:'all_a'}}));
  const engineer=createQuantEngineerDb({platformRoot:root}),definitions=[],workers=[];
  function publish(id,value){
    const code=['from mquant_api import order_target_value, get_universe','def handle_data(context, data):',`    order_target_value(sorted(get_universe("all_a"))[0], ${value})`].join('\n');
    const saved=engineer.saveAnalysis({result:{meta:{mode:'synthetic_test_only'},strategy_products:[pythonProduct(code,id)]}});
    definitions.push(engineer.publishStrategyProduct(saved.strategyProducts[0].id).strategy);
  }
  // 服务先创建，随后才发布新ID，避免测试依赖固定目录或服务重启。
  const handler=createStrategyBacktestService({projectRoot:root,getDefinitions:()=>definitions,getLiveStrategies:()=>[],
    pythonSessionFactory:options=>createPythonSession({...options,mode:'trusted-process',allowTrustedProcess:true}),
    workerFactories:{python:({id,config,definition})=>{
      const worker=new Worker(`const {parentPort,workerData}=require('node:worker_threads');(async()=>{await new Promise(resolve=>parentPort.once('message',resolve));await import(workerData.moduleUrl);})().catch(error=>{throw error;});`,
        {eval:true,workerData:{projectRoot:root,definition,input:config,identity:{runId:id},moduleUrl:new URL('../backtest/python-worker.mjs',import.meta.url).href}});
      workers.push(worker);return worker;
    }},sendJson:(res,value,status=200)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(value)),
    readJsonBody:async req=>{let body='';for await(const chunk of req)body+=chunk;return JSON.parse(body||'{}');}});
  const server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/';
  async function request(route,input){const response=await fetch(base+route,input===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});return {status:response.status,data:await response.json()};}
  let id;t.after(async()=>{if(id)await request('batches/'+id+'/cancel',{});for(const worker of workers)await worker.terminate();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));engineer.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  publish('brand_new_parallel_a',30000);publish('brand_new_parallel_b',70000);
  const catalog=(await request('strategies')).data.strategies;assert.ok(definitions.every(row=>catalog.some(item=>item.id===row.id)));
  const config=structuredClone(LONG_DEFAULT_CONFIG);config.period={start:'2023-01-03',end:'2023-01-06',endPolicy:'explicit'};
  const created=await request('batches',{strategyIds:definitions.map(row=>row.id),config});assert.equal(created.status,202);id=created.data.batchId;
  let batch;for(let i=0;i<150;i++){batch=(await request('batches/'+id)).data;if(batch.items.every(item=>item.status==='running'))break;await setTimeout(50);}
  assert.equal(workers.length,2);assert.ok(batch.items.every(item=>item.status==='running'));
  assert.ok(batch.items.every(item=>item.config.universe.id==='all_a'&&item.engine==='core'));
  for(const worker of workers)worker.postMessage('start-short-synthetic-only');
  for(let i=0;i<200;i++){batch=(await request('batches/'+id)).data;if(!['queued','running'].includes(batch.status))break;await setTimeout(50);}
  assert.equal(batch.status,'succeeded',JSON.stringify(batch.items));
  const reports=await Promise.all(batch.items.map(async item=>(await request('runs/'+item.runId+'/summary')).data));
  assert.deepEqual(reports.map(report=>report.strategy.id),definitions.map(row=>row.id));
  assert.ok(reports[1].finalAccount.marketValue>reports[0].finalAccount.marketValue*2);
  assert.ok(batch.items.every(item=>item.database.id==='core:'+item.runId));
});
