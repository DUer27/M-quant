import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { Readable } from 'node:stream';
import { validateConfig } from '../factor-activity-service.mjs';
import { DEFAULT_CONFIG as mappingDefaults } from '../return-mapping-service.mjs';

import { createResearchMarketData } from '../research-market-data.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
function write(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
}
const noFailures = n => ({requested:n,completed:n,failed:0,failures:[]});
function success(request, jobDir) {
  const { stocks, snapshotId, scope, source, sourceLabel, poolHash, requestHash, requestedAsOf } = request;
  const targetDate = '2025-01-03';
  const csv = 'date,code,name,open,close,high,low,volume,amount,source,adjust,volume_unit\n'
    + stocks.map(s => [targetDate,s.code,s.name,10,11,12,9,100,'',source+'.daily.qfq','qfq','hands'].join(',')).join('\n')+'\n';
  const calendar = JSON.stringify({source:'akshare.tool_trade_date_hist_sina', dates:[targetDate]});
  const coverage = noFailures(stocks.length);
  const candidate = join(jobDir,'candidate');
  write(join(candidate,'daily.csv'), csv);
  write(join(candidate,'calendar.json'), calendar);
  write(join(candidate,'manifest.json'), {schemaVersion:'research-market-data.v1', snapshotId, scope, source, sourceLabel,
    createdAt:'2025-01-03T18:00:00+08:00', requestedAsOf,targetDate,firstDate:targetDate,lastDate:targetDate,stocks,
    assets:stocks.length,rows:stocks.length,poolHash,requestHash,dataPath:'daily.csv',calendarPath:'calendar.json',
    dataHash:hash(csv),calendarHash:hash(calendar),adjustment:'qfq',volumeUnit:'hands',coverage});
  return {state:'succeeded',progress:coverage};
}
function setup(t, runWorker = success) {
  const projectRoot = mkdtempSync(join(tmpdir(),'research-data-test-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  const platformRoot = join(projectRoot,'platform/quant-factor-platform');
  const cfg = validateConfig({});
  const configHash = hash(JSON.stringify(cfg));
  const configPath = join(projectRoot,'outputs/live-market-data/factor-activity/config.json');
  write(configPath, {config:cfg,revision:3,configHash});
  write(join(platformRoot,'config/market-data.json'),{start_date:'2024-01-01',completed_bar_after:'16:30',min_history_days:1,request_timeout:5});
  const stock = (code, name, daily) => ({code,name,priority:1,daily,quote:daily,minute:false,audit:false});
  write(join(platformRoot,'config/stock-library.json'),{id:'lib',version:1,stocks:[
    stock('000001','甲',true),stock('600000','乙',true),stock('000002','丙',false)]});
  const api = createResearchMarketData({projectRoot,platformRoot,pythonExecutable:'unused',runWorker,
    sendJson:(res,payload,status=200)=>Object.assign(res,{status,payload})});
  const base = {scope:'factor-activity',source:'sina',revision:3,configHash};
  async function refresh(overrides={}) {
    const req = Readable.from([Buffer.from(JSON.stringify({...base,...overrides}))]);
    req.method='POST';req.url='/research-data-api/refresh';const res={};
    await api.handle(req,res,req.url);return res;
  }
  async function done(source='sina',scope='factor-activity') {
    for(let i=0;i<100;i++) {
      const state=api.status(scope,source);
      if(state.job && state.job.state!=='running') return state;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.fail('job did not reach a terminal state');
  }
  return {api,refresh,done,projectRoot,platformRoot,configPath,cfg,base};
}
test('publication uses the saved daily pool and selected source; file or source tampering fails closed',async t=>{
  const {api,refresh,done,cfg,projectRoot}=setup(t);
  assert.equal((await refresh()).status,202);
  const {job,ready}=await done();
  assert.equal(job.state,'succeeded');
  assert.equal(ready.snapshotId,job.snapshotId);
  assert.deepEqual(ready.stocks.map(s=>s.code),['000001','600000']);
  assert.equal(api.status('factor-activity','eastmoney').ready,null);
  const ref={snapshotId:job.snapshotId,source:'sina'};
  assert.deepEqual(api.resolveInput('factor-activity',ref,cfg),ready);
  assert.throws(()=>api.resolveInput('factor-activity',{...ref,source:'eastmoney'},cfg));
  assert.throws(()=>api.resolveInput('factor-activity',null,cfg));
  assert.throws(()=>api.resolveInput('factor-activity',{...ref,dataPath:'../../elsewhere'},cfg));
  assert.throws(()=>api.resolveInput('factor-activity',{...ready,lastDate:'2030-01-01'},cfg));
  assert.deepEqual(api.resolveInput('factor-activity',ready,cfg),ready);
  const file=join(projectRoot,'outputs/research-market-data/snapshots',job.snapshotId,ready.dataPath);
  const csv=readFileSync(file);
  writeFileSync(file,Buffer.concat([csv,Buffer.from('\n')]));
  assert.throws(()=>api.signature(ready));
  assert.equal(api.status('factor-activity','sina').ready,null);
  const outside=join(projectRoot,'outside.csv');
  writeFileSync(outside,csv);
  unlinkSync(file);
  try{symlinkSync(outside,file);}catch(error){if(process.platform==='win32'&&['EPERM','EACCES'].includes(error.code)){t.skip('当前Windows账户不允许创建符号链接');return;}throw error;}
  assert.throws(()=>api.resolveInput('factor-activity',ref,cfg));
});
test('failed refresh retains old ready separately and never claims its snapshotId',async t=>{
  let calls=0;
  const {api,refresh,done}=setup(t,(req,dir)=>++calls===1 ? success(req,dir) :
    {state:'failed',error:'单源取数失败',progress:{requested:2,completed:1,failed:1,failures:[{code:'600000',name:'乙',error:'超时'}]}});
  await refresh();const previous=(await done()).ready.snapshotId;
  const started=await refresh();const state=await done();
  assert.equal(state.job.jobId,started.payload.job.jobId);
  assert.equal(state.job.state,'failed');assert.ok(!state.job.snapshotId);
  assert.equal(state.ready.snapshotId,previous);
  assert.equal(api.status('factor-activity','sina').job.progress.failed,1);
});
test('one running task per scope; stale / unsupported / client-controlled requests are refused',async t=>{
  let release, calls=0;
  const {refresh,done,configPath,base,cfg,api}=setup(t,async(req,dir)=>{
    calls++;await new Promise(resolve=>{release=resolve});return success(req,dir);
  });
  for(const overrides of [{revision:2},{configHash:'bad'},{source:'tdx'},{source:'legacy'},{stocks:['000001']},{url:'https://invalid'}]){
    assert.ok((await refresh(overrides)).status>=400);
  }
  assert.equal(calls,0);
  assert.equal((await refresh()).status,202);
  assert.equal((await refresh({source:'eastmoney'})).status,409);
  write(configPath,{config:cfg,revision:4,configHash:base.configHash});
  release();
  const state=await done();assert.equal(state.job.state,'failed');assert.equal(state.ready,null);
  assert.equal(calls,1);assert.match(api.status('factor-activity','tdx').providers.find(p=>p.id==='tdx').reason,/复权/);
});
test('return mapping selects its spaced CSI500 sample and rejects Tencent with the amount factor',async t=>{
  const {refresh,done,projectRoot,platformRoot}=setup(t);
  const dir=join(projectRoot,'outputs/sources/akshare/index_enhancement/processed');
  const csv='code,name\n'+Array.from({length:39},(_,i)=>String(i+1).padStart(6,'0')+',股'+i).join('\n');
  write(join(dir,'csi500_pool.csv'),csv);
  const config={...mappingDefaults,maxAssets:20};
  const configHash=hash(JSON.stringify(config));
  const configPath=join(platformRoot,'data/return-mapping/config.json');
  write(configPath,{config,revision:2,configHash});
  const req={scope:'return-mapping',source:'tencent',revision:2,configHash};
  assert.equal((await refresh(req)).status,202);
  const state=await done('tencent','return-mapping');
  assert.equal(state.job.state,'succeeded');
  assert.deepEqual(state.ready.stocks.map(s=>Number(s.code)),Array.from({length:20},(_,i)=>2*i+1));
  const withAmount={...config,factors:config.factors.map(f=>({...f,enabled:true}))};
  const newHash=hash(JSON.stringify(withAmount));
  write(configPath,{config:withAmount,revision:3,configHash:newHash});
  const blocked=await refresh({...req,revision:3,configHash:newHash});
  assert.ok(blocked.status>=400);assert.match(blocked.payload.error,/成交额/);
});
test('a claimed worker success with partial coverage or repeated stock dates cannot publish',async t=>{
  for(const variant of ['partial','duplicate']) {
    const {refresh,done}=setup(t,(req,dir)=>{
      const result=success(req,dir);
      const folder=join(dir,'candidate'), file=join(folder,'manifest.json');
      const m=JSON.parse(readFileSync(file));
      if(variant==='partial') m.coverage.completed--;
      else {
        const csvFile=join(folder,'daily.csv');
        const csv=readFileSync(csvFile,'utf8');
        const doubled=csv+csv.split('\n')[1]+'\n';
        write(csvFile,doubled);m.dataHash=hash(doubled);m.rows++;
      }
      write(file,m);return result;
    });
    await refresh();const state=await done();
    assert.equal(state.job.state,'failed');
    assert.equal(state.ready,null);assert.ok(!state.job.snapshotId);
  }
});
test('missing results after an unexpected worker exit retain the last per-stock progress',async t=>{
  const {refresh,done}=setup(t,(req,dir)=>{
    write(join(dir,'progress.json'),{requested:2,completed:1,failed:0,failures:[],currentCode:'000001'});
    throw new Error('external: https://user:secret@example.com');
  });
  await refresh();const state=await done();
  assert.equal(state.job.state,'failed');assert.equal(state.job.progress.completed,1);
  assert.doesNotMatch(state.job.error,/secret/);
});
test('a new source job does not revive an interrupted job from another source',async t=>{
  let release;
  const {projectRoot,api,refresh,done}=setup(t,async(req,dir)=>{
    await new Promise(ok=>{release=ok});return success(req,dir);
  });
  write(join(projectRoot,'outputs/research-market-data/index/factor-activity-eastmoney.json'),{
    snapshots:[], job:{jobId:'c5bfbc07-5123-4b48-a236-db3338059808',scope:'factor-activity',source:'eastmoney',
      state:'running',progress:noFailures(0)}});
  await refresh();
  try {assert.equal(api.status('factor-activity','eastmoney').job.state,'failed');}
  finally {release();await done();}
});
test('worker pacing and retries come from server settings and keep the source limits',async t=>{
  const dispatched=[];
  const {refresh,done,platformRoot}=setup(t,(req,dir)=>{
    dispatched.push([req.sourceIntervalSeconds,req.retries]);return success(req,dir);
  });
  const path=join(platformRoot,'config/market-data.json');
  const options=JSON.parse(readFileSync(path));
  assert.ok((await refresh({retries:0})).status>=400);
  assert.ok((await refresh({sourceIntervalSeconds:0})).status>=400);
  for(const [config,want] of [
    [{},[0.6,1]],[{source_interval_seconds:1.25,retries:0},[1.25,0]],
    [{source_interval_seconds:0.01,retries:12},[0.6,1]]]) {
    write(path,{...options,...config});
    await refresh();await done();
    assert.deepEqual(dispatched.at(-1),want);
  }
});
