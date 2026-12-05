import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {createStrategyBacktestService} from '../backtest/service.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';

test('原项目回测HTTP入口设置任意日期，真实worker完成，指标、归档及旧年度记录共用原接口',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-project-api-')),fixture=writeLongSnapshotFixture(root);
  const handler=createStrategyBacktestService({projectRoot:root,getLiveStrategies:()=>[],getDefinitions:()=>[],
    sendJson:(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));},
    readJsonBody:async req=>{let body='';for await(const chunk of req)body+=chunk;return JSON.parse(body||'{}');}});
  const server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/';
  const get=async route=>{const response=await fetch(base+route);assert.equal(response.status,200);return response.json();};
  const post=async(route,config)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(config)});
  const spec=await get('spec');assert.equal(spec.defaultConfig.period.start,'2023-01-01');
  const strategies=await get('strategies'),strategy=strategies.strategies.find(row=>row.id==='core_volume_price_trend_v1');
  assert.equal(strategy.canRunBacktest,true);assert.equal(strategy.defaultConfig.universe.id,'all_a');assert.equal(strategy.availableRanges.length,2);
  const config=structuredClone(strategy.defaultConfig);config.period={start:'2023-07-15',end:'2024-02-09',endPolicy:'explicit'};config.account.initialCash=1234567;
  assert.equal((await post('validate-config',config)).status,200);
  assert.equal((await post('preflight',{strategyId:config.strategy.id,start:config.period.start,end:config.period.end,universeId:'all_a'})).status,200);
  const response=await post('runs',config);assert.equal(response.status,202);const job=await response.json();assert.equal(job.engine,'annual');
  let state=job;const deadline=Date.now()+15000;
  while(state.status==='running'&&Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,25));state=await get('runs/'+job.runId);}
  assert.equal(state.status,'succeeded',state.error);assert.equal(state.progress.phase,'completed');
  const report=await get('runs/'+job.runId+'/summary');assert.equal(report.archiveEngine,'annual');assert.deepEqual(report.config,config);
  assert.equal(report.observations,fixture.calendar.filter(day=>day>=config.period.start&&day<=config.period.end).length);
  assert.equal(report.actualRange.start,'2023-07-17');assert.equal(report.actualRange.end,'2024-02-09');assert.equal(report.periods.yearly.length,2);
  assert.equal((await get('runs')).runs[0].runId,job.runId);assert.equal((await get('execution-status')).recentRuns[0].engine,'annual');
  const saved=await post('database/save',{engine:report.archiveEngine,runId:job.runId});assert.equal(saved.status,200);
  const download=await fetch(base+'runs/'+job.runId+'/export');assert.equal(download.status,200);assert.equal((await download.json()).runId,job.runId);
  // 同一个原入口覆盖一次取消，不发布部分收益。
  const next=await (await post('runs',config)).json();assert.equal((await post('runs/'+next.runId+'/cancel',{})).status,200);
  assert.equal((await fetch(base+'runs/'+next.runId+'/summary')).status,409);
});
