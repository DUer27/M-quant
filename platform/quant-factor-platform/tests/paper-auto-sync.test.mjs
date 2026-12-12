import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {createPaperAutoSync} from '../paper-auto-sync.mjs';
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const write=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
function fixture(t,engine='core'){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-auto-sync-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const id=crypto.randomUUID(),config={period:{start:'2026-11-02',end:'2026-11-03'},account:{initialCash:100000}},data={schema:'core-backtest-snapshot.v1',marker:'original',period:config.period,calendar:['2026-11-02','2026-11-03'],stocks:{}};
  const bytes=JSON.stringify(data),snapshotId=sha(bytes),manifest={snapshotId,sha256:snapshotId,period:data.period};
  const snapshot=path.join(root,'outputs/core-backtest/snapshots',snapshotId,'data.json');fs.mkdirSync(path.dirname(snapshot),{recursive:true});fs.writeFileSync(snapshot,bytes);write(path.join(path.dirname(snapshot),'manifest.json'),manifest);write(path.join(root,'outputs/core-backtest/latest-snapshot.json'),manifest);
  const folder=engine==='short'?'short-backtest':'core-backtest',directory=path.join(root,'outputs',folder,'runs',id),job={runId:id,status:'succeeded',strategyId:engine==='core'?'core_volume_price_trend_v1':'other_strategy',snapshotId,config,configHash:sha(JSON.stringify(config)),createdAt:'2026-12-11T08:00:00Z',finishedAt:'2026-12-11T08:01:00Z'};
  const report={runId:id,status:'succeeded',config,configHash:job.configHash,strategy:{id:job.strategyId,name:job.strategyId},provenance:{snapshotId},checks:{cashLedger:true,dailyPnlBalance:true}};write(path.join(directory,'job.json'),job);write(path.join(directory,'result.json'),report);return {root,id,job,report,directory,snapshot,snapshotId,engine};
}
function fakeReplay({projectRoot,storageRoot}){
  const load=id=>JSON.parse(fs.readFileSync(path.join(storageRoot,id+'.json'),'utf8'));
  return {begin:({referenceRunId})=>{const id=crypto.randomUUID(),ref=JSON.parse(fs.readFileSync(path.join(projectRoot,'outputs/core-backtest/runs',referenceRunId,'job.json'))),value={id,referenceRunId,strategyName:ref.strategyId,createdAt:new Date().toISOString(),status:'ready',currentDate:'2026-11-02',cursor:0,revision:1,config:ref.config,period:ref.config.period,snapshotId:ref.snapshotId,comparison:{mismatchedDays:0}};write(path.join(storageRoot,id+'.json'),value);return value;},view:load,advance:body=>{const value=load(body.id);if(value.revision!==body.expectedRevision)throw Error('revision');value.revision++;value.cursor++;value.currentDate='2026-11-03';write(path.join(storageRoot,body.id+'.json'),value);return value;},chart:id=>{const value=load(id);return JSON.parse(fs.readFileSync(path.join(projectRoot,'outputs/core-backtest/snapshots',value.snapshotId,'data.json')));},exportAccount:load};
}
function create(t,f,options={}){const service=createPaperAutoSync({projectRoot:f.root,replayFactory:fakeReplay,autoRecover:false,...options});t.after(()=>service.close());return service;}
test('successful daily backtest synchronizes once; simulation input is a physical independent copy',async t=>{
  const f=fixture(t),service=create(t,f),first=service.enqueue(f.engine,f.job);assert.equal(service.enqueue(f.engine,f.job).key,first.key);await service.whenIdle();const status=service.status();assert.equal(status.records.length,1);assert.equal(status.records[0].state,'synced');const account=status.records[0].accountId;assert.equal(service.list().length,1);
  const reportBefore=fs.readFileSync(path.join(f.directory,'result.json'));service.advance({id:account,expectedRevision:1});assert.deepEqual(fs.readFileSync(path.join(f.directory,'result.json')),reportBefore);
  fs.writeFileSync(f.snapshot,JSON.stringify({changed:true}));assert.equal(service.chart(account).marker,'original');fs.renameSync(f.directory,f.directory+'-removed');assert.equal(service.view(account).currentDate,'2026-11-03');assert.equal(service.chart(account).marker,'original');
  fs.renameSync(path.join(f.root,'outputs/backtest-paper-sync'),path.join(f.root,'outputs/backtest-paper-sync-removed'));assert.equal(service.list().length,1);assert.equal(service.view(account).currentDate,'2026-11-03');
  const restored=create(t,f);assert.equal(restored.list().length,1);assert.equal(restored.view(account).id,account);
});
test('unsupported execution strategies receive report/configuration only, never a fabricated paper account',async t=>{
  const f=fixture(t,'short'),service=create(t,f);service.enqueue('short',f.job);await service.whenIdle();const row=service.status().records[0];assert.equal(row.state,'reference_only');assert.equal(row.accountId,null);assert.equal(service.list().length,0);assert.match(row.reason,/未创建交易账户/);const receipt=JSON.parse(fs.readFileSync(path.join(f.root,'outputs/live-market-data/backtest-auto-sync/packages',row.key,'receipt.json')));assert.equal(receipt.files.length,2);
});
test('failed or mismatched reports never create a transfer; modifying an already sent run cannot overwrite it',async t=>{
  const f=fixture(t,'short'),service=create(t,f);write(path.join(f.directory,'job.json'),{...f.job,status:'failed'});assert.throws(()=>service.enqueue('short',f.job));write(path.join(f.directory,'job.json'),f.job);service.enqueue('short',f.job);await service.whenIdle();write(path.join(f.directory,'result.json'),{...f.report,extra:'changed'});assert.throws(()=>service.enqueue('short',f.job),/已改变/);assert.equal(service.status().records.length,1);
});
test('source failure is retryable; staging failures do not publish duplicate or partial accounts',async t=>{
  const f=fixture(t),state={broken:true};const service=create(t,f,{replayFactory:args=>state.broken?{begin:()=>{throw Error('temporary failure');}}:fakeReplay(args)});const job=service.enqueue('core',f.job);await service.whenIdle();assert.equal(service.status().records[0].state,'failed');assert.equal(service.list().length,0);state.broken=false;service.retry({key:job.key});await service.whenIdle();assert.equal(service.status().records[0].state,'synced');assert.equal(service.list().length,1);assert.equal(fs.readdirSync(path.join(f.root,'outputs/live-market-data/backtest-auto-sync/packages')).length,1);
});
test('corrupt paper-side input is blocked rather than read back from a healthy source archive',async t=>{
  const f=fixture(t),service=create(t,f);const job=service.enqueue('core',f.job);await service.whenIdle();const row=service.status().records[0];const copied=path.join(f.root,'outputs/live-market-data/backtest-auto-sync/packages',job.key,'project/outputs/core-backtest/snapshots',f.snapshotId,'data.json');fs.appendFileSync(copied,' ');assert.throws(()=>service.view(row.accountId),/副本/);assert.equal(sha(fs.readFileSync(f.snapshot)),f.snapshotId);
});
test('pause, resume and crash-window recovery respect activation time and do not backfill older runs',async t=>{
  const f=fixture(t,'short'),service=create(t,f,{now:()=>new Date('2026-12-11T08:00:30Z')});service.setEnabled({enabled:false});service.enqueue('short',f.job);assert.equal(service.status().records[0].state,'paused');service.setEnabled({enabled:true});await service.whenIdle();assert.equal(service.status().records[0].state,'reference_only');assert.throws(()=>service.retry({key:'../../escape'}));assert.throws(()=>service.retry({key:'short-'+f.id,path:'x'}));assert.throws(()=>service.setEnabled({enabled:'yes'}));
  const old=crypto.randomUUID(),oldDir=path.join(f.root,'outputs/short-backtest/runs',old);write(path.join(oldDir,'job.json'),{...f.job,runId:old,finishedAt:'2026-12-01T00:00:00Z'});write(path.join(oldDir,'result.json'),{...f.report,runId:old});service.recover();await service.whenIdle();assert.equal(service.status().records.length,1);
});
test('completion callback crash window is reconciled once after activation',async t=>{
  const f=fixture(t,'short'),service=create(t,f,{now:()=>new Date('2026-12-11T08:00:30Z')});service.recover();await service.whenIdle();assert.equal(service.status().records.length,1);assert.equal(service.status().records[0].state,'reference_only');service.recover();await service.whenIdle();assert.equal(service.status().records.length,1);
});
test('overlapping source, outbox and paper roots are rejected',t=>{
  const f=fixture(t);assert.throws(()=>create(t,f,{outboxRoot:path.join(f.root,'same'),paperRoot:path.join(f.root,'same/paper')}),/独立/);assert.throws(()=>create(t,f,{paperRoot:path.join(f.root,'outputs/core-backtest')}),/独立/);
});
