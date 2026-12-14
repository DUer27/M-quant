import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,mkdirSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createStrategyBacktestService} from '../backtest/service.mjs';
import {createLongBacktestService} from '../backtest/long-service.mjs';
import {LONG_DEFAULT_CONFIG} from '../backtest/long-data.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';
import {EventEmitter} from 'node:events';
import {setImmediate} from 'node:timers/promises';

async function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mquant-replace-api-'));writeLongSnapshotFixture(root);
  // 短区间仅复制既有冻结输入至临时目录；年度输入为明确的合成测试样例。
  const project=resolve(process.env.MQUANT_TEST_DATA_ROOT||resolve(import.meta.dirname,'../../..'));
  const shortManifest=JSON.parse(readFileSync(join(project,'outputs/short-backtest/latest-snapshot.json'),'utf8'));
  const destination=join(root,'outputs/short-backtest/snapshots',shortManifest.snapshotId);mkdirSync(destination,{recursive:true});
  writeFileSync(join(destination,'data.json'),readFileSync(join(project,'outputs/short-backtest/snapshots',shortManifest.snapshotId,'data.json')));
  writeFileSync(join(root,'outputs/short-backtest/latest-snapshot.json'),JSON.stringify(shortManifest));
  const handler=createStrategyBacktestService({projectRoot:root,getLiveStrategies:()=>[],getDefinitions:()=>[],sendJson:(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));},readJsonBody:async req=>{let body='';for await(const chunk of req)body+=chunk;return JSON.parse(body||'{}');}});
  const server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/';
  const created=[];
  async function request(route,input,headers={}){const response=await fetch(base+route,input===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(input)});const data=await response.json();if(response.status===202&&(data.runId||data.id))created.push(route+'/'+(data.runId||data.id));return {status:response.status,data};}
  t.after(async()=>{for(const route of created.reverse())await request(route+'/cancel',{});server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true,maxRetries:3});});
  return {root,request};
}

test('真实HTTP：普通、年度、对比和短区间入口统一替换旧任务，不发布被中断的部分结果',async t=>{
  const {root,request}=await fixture(t),config=structuredClone(LONG_DEFAULT_CONFIG);
  const first=await request('runs',config);assert.equal(first.status,202);assert.equal(first.data.status,'running');
  const second=await request('annual/runs',config);assert.equal(second.status,202);assert.equal(second.data.replacedRunId,first.data.runId);
  const old=await request('runs/'+first.data.runId);assert.equal(old.data.status,'cancelled');assert.equal(old.data.errorCode,'BACKTEST_REPLACED');
  assert.match(old.data.error,/新回测.*自动中断/);assert.equal((await request('runs/'+first.data.runId+'/summary')).status,409);
  const comparison=await request('live-comparisons',{strategyIds:['core_volume_price_trend_v1','kline_assisted_confirmation'],start:'2023-01-01',end:'2025-12-31',initialCash:1000000,groupBy:'full'});
  assert.equal(comparison.status,202);assert.equal(comparison.data.replacedRunId,second.data.runId);assert.equal((await request('annual/runs/'+second.data.runId)).data.status,'cancelled');
  const short=await request('short/runs',{start:'2026-11-02',end:'2026-11-27',initialCash:1000000});assert.equal(short.status,202);assert.equal(short.data.replacedRunId,comparison.data.id);
  const stoppedComparison=await request('live-comparisons/'+comparison.data.id);assert.equal(stoppedComparison.data.status,'cancelled');assert.equal(stoppedComparison.data.errorCode,'BACKTEST_REPLACED');assert.equal(stoppedComparison.data.persisted,false);assert.equal((await request('live-comparisons/'+comparison.data.id+'/result')).status,409);
  const latest=await request('runs',config);assert.equal(latest.status,202);assert.equal(latest.data.replacedRunId,short.data.runId);
  assert.equal((await request('short/runs/'+short.data.runId)).data.status,'cancelled');
  const staleBatch=await request('runs',config,{'X-Backtest-Previous-Run':first.data.runId});assert.equal(staleBatch.status,409);assert.equal(staleBatch.data.exception.code,'BACKTEST_REQUEST_SUPERSEDED');assert.notEqual((await request('runs/'+latest.data.runId)).data.status,'cancelled');
  await request('runs/'+latest.data.runId+'/cancel',{});
  for(const id of [first.data.runId,second.data.runId,latest.data.runId])assert.equal(existsSync(join(root,'outputs/long-backtest/runs',id,'result.json')),false);
  assert.equal(existsSync(join(root,'outputs/short-backtest/runs',short.data.runId,'result.json')),false);
});

test('真实HTTP：跨域提交不能中断当前任务，合法新请求才进入替换队列',async t=>{
  const {request}=await fixture(t),config=structuredClone(LONG_DEFAULT_CONFIG),first=await request('runs',config);
  assert.equal(first.status,202);
  for(const route of ['runs','annual/runs','short/runs','live-comparisons']){
    assert.equal((await request(route,config,{Origin:'https://other.invalid'})).status,403);
    const old=(await request('runs/'+first.data.runId)).data;
    assert.notEqual(old.status,'cancelled');assert.notEqual(old.errorCode,'BACKTEST_REPLACED');
  }
});

test('退出尚未完成时保留活动任务、合并重复取消，并忽略迟到结果与退出事件',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-cancel-lifecycle-'));writeLongSnapshotFixture(root);t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const worker=new EventEmitter();let release,terminations=0;
  worker.terminate=()=>{terminations++;return new Promise(resolve=>{release=resolve;});};
  const service=createLongBacktestService({projectRoot:root,workerFactory:()=>worker}),job=service.create({});
  const first=service.cancel(job.runId),second=service.cancel(job.runId);await setImmediate();
  assert.equal(terminations,1);assert.equal(service.get(job.runId).status,'cancelling');assert.equal(service.availability().activeRunId,job.runId);
  worker.emit('message',{type:'result',report:{}});worker.emit('exit',1);
  assert.equal(service.get(job.runId).status,'cancelling');assert.throws(()=>service.create({}),/已有年度任务/);
  release(1);await Promise.all([first,second]);assert.equal(service.get(job.runId).status,'cancelled');assert.equal(service.availability().activeRunId,null);
  assert.equal(existsSync(join(root,'outputs/long-backtest/runs',job.runId,'result.json')),false);
});

test('服务层终止失败保留旧线程引用，重试终止成功前不能启动另一任务',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-cancel-retry-'));writeLongSnapshotFixture(root);t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const worker=new EventEmitter();let attempts=0;worker.terminate=async()=>{if(++attempts===1)throw Error('worker termination unavailable');return 1;};
  const service=createLongBacktestService({projectRoot:root,workerFactory:()=>worker}),job=service.create({});
  await assert.rejects(service.cancel(job.runId),/termination unavailable/);assert.equal(service.availability().activeRunId,job.runId);assert.throws(()=>service.create({}),/已有年度任务/);
  await service.cancel(job.runId);assert.equal(attempts,2);assert.equal(service.get(job.runId).status,'cancelled');assert.equal(service.availability().activeRunId,null);
});
