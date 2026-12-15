import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,unlinkSync,symlinkSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {Readable} from 'node:stream';
import {createResearchMarketData} from '../research-market-data.mjs';
import {validateConfig} from '../factor-activity-service.mjs';
import {DEFAULT_CONFIG} from '../return-mapping-service.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
const canonical=value=>JSON.stringify(value&&typeof value==='object'&&!Array.isArray(value)
  ?Object.fromEntries(Object.keys(value).sort().map(k=>[k,JSON.parse(canonical(value[k]))])):Array.isArray(value)?value.map(v=>JSON.parse(canonical(v))):value);
function write(path,value){mkdirSync(dirname(path),{recursive:true});writeFileSync(path,typeof value==='string'?value:JSON.stringify(value));}
const codes=[{code:'000001',name:'甲'},{code:'600000',name:'乙'}];
const sourceHeader='date,code,name,open,close,high,low,volume,amount,security,source,adjust';
function candidate(request,dir){
  const raw=readFileSync(join(request.projectRoot,request.publicationOrigin.sourcePath),'utf8');
  const lines=raw.trimEnd().split('\n'),header=lines.shift();
  const csv=header+',volume_unit\n'+lines.filter(line=>line.slice(0,10)>=request.startDate && (!request.requestedAsOf||line.slice(0,10)<=request.requestedAsOf)).map(line=>line+',hands').join('\n')+'\n';
  const data=csv.trimEnd().split('\n').slice(1),dates=[...new Set(data.map(l=>l.slice(0,10)))].sort();
  const cal=JSON.stringify({source:'akshare.tool_trade_date_hist_sina',dates});
  const evidence=canonical(JSON.parse(readFileSync(join(request.projectRoot,'outputs/live-market-data/status.json'))).last_success);
  const m={schemaVersion:'research-market-data.v1',snapshotId:request.snapshotId,scope:request.scope,source:'published',sourceLabel:request.sourceLabel,
    createdAt:'2025-01-03T18:00:00+08:00',requestedAsOf:request.requestedAsOf,targetDate:dates.at(-1),firstDate:dates[0],lastDate:dates.at(-1),stocks:request.stocks,
    assets:request.stocks.length,rows:data.length,poolHash:request.poolHash,requestHash:request.requestHash,dataPath:'daily.csv',calendarPath:'calendar.json',dataHash:digest(csv),calendarHash:digest(cal),
    adjustment:'qfq',volumeUnit:'hands',coverage:{requested:2,completed:2,failed:0,failures:[]},origin:request.publicationOrigin};
  write(join(dir,'candidate/daily.csv'),csv);write(join(dir,'candidate/calendar.json'),cal);write(join(dir,'candidate/source-publication.json'),evidence);write(join(dir,'candidate/manifest.json'),m);
  return {state:'succeeded',progress:m.coverage};
}
function setup(t,worker=candidate,{pythonExecutable='unused'}={}){
  const projectRoot=mkdtempSync(join(tmpdir(),'published-research-'));t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  const platformRoot=join(projectRoot,'platform/quant-factor-platform');
  const cfg=validateConfig({});cfg.factors=cfg.factors.map(f=>({...f,enabled:true}));const configHash=digest(JSON.stringify(cfg));
  write(join(projectRoot,'outputs/live-market-data/factor-activity/config.json'),{config:cfg,revision:2,configHash});
  write(join(platformRoot,'config/market-data.json'),{start_date:'2025-01-02',min_history_days:1});
  write(join(platformRoot,'config/stock-library.json'),{id:'library',version:1,stocks:codes.map(s=>({...s,priority:1,daily:true,quote:true,minute:false,audit:false}))});
  const sourcePath='outputs/live-market-data/snapshots/test-release/daily-qfq.csv';
  const csv=sourceHeader+'\n'+['2025-01-02','2025-01-03'].flatMap(d=>codes.map(s=>[d,s.code,s.name,10,11,12,9,100,100000,s.code+(s.code[0]==='6'?'.XSHG':'.XSHE'),'sina.daily.qfq','qfq'].join(','))).join('\n')+'\n';
  write(join(projectRoot,sourcePath),csv);
  const meta={run_id:'test-release',snapshot:join(projectRoot,sourcePath),data_date:'2025-01-03',rows:4,stocks:2,pool_hash:digest('000001\n600000'),pool_id:'library',pool_version:1,source_counts:{'sina.daily.qfq':2},adjust:'qfq',volume_unit:'hands'};
  write(join(projectRoot,'outputs/live-market-data/status.json'),{run_id:'test-release',last_success:meta});
  write(join(projectRoot,'outputs/live-market-data/calendar.json'),{source:'akshare.tool_trade_date_hist_sina',dates:['2025-01-02','2025-01-03','2025-01-06']});
  const api=createResearchMarketData({projectRoot,platformRoot,pythonExecutable,runWorker:worker,sendJson:(res,payload,status=200)=>Object.assign(res,{status,payload})});
  async function refresh(overrides={}){const req=Readable.from([Buffer.from(JSON.stringify({scope:'factor-activity',source:'published',revision:2,configHash,...overrides}))]);req.method='POST';req.url='/research-data-api/refresh';const res={};await api.handle(req,res,req.url);return res;}
  async function done(){for(let i=0;i<3000;i++){const status=api.status('factor-activity','published');if(status.job?.state!=='running')return status;await new Promise(r=>setTimeout(r,5));}assert.fail('publication did not finish');}
  return {api,refresh,done,projectRoot,platformRoot,cfg,meta,sourcePath};
}

test('published input imports checked local bytes and archived evidence survives a newer daily release',async t=>{
  const {api,refresh,done,cfg,projectRoot}=setup(t);
  const initial=api.status('factor-activity','published');
  assert.equal(initial.providers.find(p=>p.id==='published').available,true);assert.equal(initial.ready,null);assert.equal(initial.publication.rows,4);
  assert.equal((await refresh()).status,202);const {ready,job}=await done();assert.equal(job.state,'succeeded',job.error);assert.equal(ready.lastDate,'2025-01-03');
  assert.equal(ready.origin.sourcePath,'outputs/live-market-data/snapshots/test-release/daily-qfq.csv');
  assert.deepEqual(api.resolveInput('factor-activity',{source:'published',snapshotId:ready.snapshotId},cfg),ready);
  assert.equal(api.currentPublishedInput('factor-activity',cfg).snapshotId,ready.snapshotId);
  const archived=api.signature(ready);
  write(join(projectRoot,'outputs/live-market-data/status.json'),{last_success:{bad:'new-release'}});
  assert.throws(()=>api.currentPublishedInput('factor-activity',cfg));
  assert.equal(api.signature(ready),archived);assert.equal(api.status('factor-activity','published').ready.snapshotId,ready.snapshotId);
  assert.deepEqual(api.resolveInput('factor-activity',ready,cfg),ready);
});

test('published mapping mismatch reports missing stocks and never reduces the requested pool',async t=>{
  const {api,refresh,projectRoot,platformRoot}=setup(t);
  write(join(projectRoot,'outputs/sources/akshare/index_enhancement/processed/csi500_pool.csv'),'code,name\n'+Array.from({length:20},(_,i)=>String(i+1).padStart(6,'0')+','+(i===0?'甲':'股'+i)).join('\n'));
  const config={...DEFAULT_CONFIG,maxAssets:20},configHash=digest(JSON.stringify(config));write(join(platformRoot,'data/return-mapping/config.json'),{config,revision:3,configHash});
  assert.throws(()=>api.currentPublishedInput('return-mapping',config),/缺\s*19/);
  const status=api.status('return-mapping','published');const provider=status.providers.find(p=>p.id==='published');assert.equal(provider.available,false);assert.match(provider.reason,/发布\s*2.*请求\s*20.*缺\s*19/);assert.equal(status.ready,null);
  assert.equal(provider.reason.includes('000020'),false);assert.equal(status.publication.missingCodes.length,19);assert.ok(status.publication.missingCodes.includes('000020'));
  const result=await refresh({scope:'return-mapping',revision:3,configHash});assert.equal(result.status,422);assert.match(result.payload.error,/缺\s*19/);assert.equal(api.status('return-mapping','published').job,null);
});

test('source, calendar or publication facts changed while importing cannot publish a candidate',async t=>{
  for(const changed of ['csv','calendar','publication']){
    const {refresh,done,projectRoot,sourcePath}=setup(t,(request,dir)=>{
      const result=candidate(request,dir);
      if(changed==='csv')write(join(request.projectRoot,request.publicationOrigin.sourcePath),readFileSync(join(request.projectRoot,request.publicationOrigin.sourcePath),'utf8').replace('10,11','10,12'));
      if(changed==='calendar')write(join(request.projectRoot,'outputs/live-market-data/calendar.json'),{source:'akshare.tool_trade_date_hist_sina',dates:['2025-01-02','2025-01-03']});
      if(changed==='publication'){const status=JSON.parse(readFileSync(join(request.projectRoot,'outputs/live-market-data/status.json')));status.last_success.pool_version=2;write(join(request.projectRoot,'outputs/live-market-data/status.json'),status);}
      return result;
    });
    assert.equal((await refresh()).status,202);const state=await done();assert.equal(state.job.state,'failed',changed);assert.equal(state.ready,null);assert.ok(!state.job.snapshotId);
    assert.ok(readFileSync(join(projectRoot,sourcePath)).length>0);
  }
});

test('candidate cannot invent prices, source identities or publication evidence even with fresh candidate hashes',async t=>{
  for(const changed of ['price','source','security','evidence']){
    const {refresh,done}=setup(t,(request,dir)=>{
      const result=candidate(request,dir),folder=join(dir,'candidate'),mp=join(folder,'manifest.json'),m=JSON.parse(readFileSync(mp));
      if(changed==='evidence'){write(join(folder,'source-publication.json'),canonical({...JSON.parse(readFileSync(join(folder,'source-publication.json'))),pool_version:999}));m.origin.publicationHash=digest(readFileSync(join(folder,'source-publication.json')));}
      else{const path=join(folder,'daily.csv');write(path,readFileSync(path,'utf8').replace(changed==='price'?'10,11':changed==='security'?'000001.XSHE':'sina.daily.qfq',changed==='price'?'10,12':changed==='security'?'000001.XSHG':'tencent.daily.qfq'));m.dataHash=digest(readFileSync(path));}
      write(mp,m);return result;
    });
    assert.equal((await refresh()).status,202);const state=await done();assert.equal(state.job.state,'failed',changed);assert.equal(state.ready,null);
  }
});

test('published qualification rejects untrusted metadata, missing amount and symlink input without a job',async t=>{
  for(const changed of ['adjust','count','amount','symlink']){
    const {api,refresh,projectRoot,sourcePath,meta}=setup(t);
    if(changed==='adjust'||changed==='count')write(join(projectRoot,'outputs/live-market-data/status.json'),{last_success:{...meta,[changed==='adjust'?'adjust':'rows']:changed==='adjust'?'none':5}});
    if(changed==='amount')write(join(projectRoot,sourcePath),readFileSync(join(projectRoot,sourcePath),'utf8').replaceAll(',100000,',',,'));
    if(changed==='symlink'){const original=readFileSync(join(projectRoot,sourcePath));unlinkSync(join(projectRoot,sourcePath));write(join(projectRoot,'outside.csv'),original.toString());symlinkSync(join(projectRoot,'outside.csv'),join(projectRoot,sourcePath));}
    const status=api.status('factor-activity','published');assert.equal(status.providers.find(p=>p.id==='published').available,false,changed);assert.equal((await refresh()).status,422,changed);assert.equal(api.status('factor-activity','published').job,null);
  }
});


test('real module-relative Python worker imports an independent data root with the same origin contract',async t=>{
  const {refresh,done,projectRoot,sourcePath}=setup(t,null,{pythonExecutable:'python3'});
  const original=readFileSync(join(projectRoot,sourcePath));
  assert.equal((await refresh()).status,202);const state=await done();assert.equal(state.job.state,'succeeded',state.job.error);
  assert.equal(state.ready.rows,4);assert.equal(state.ready.origin.sourceHash,digest(original));
  const archive=join(projectRoot,'outputs/research-market-data/snapshots',state.ready.snapshotId);
  assert.match(readFileSync(join(archive,'daily.csv'),'utf8'),/sina.daily.qfq,qfq,hands/);
  assert.deepEqual(readFileSync(join(projectRoot,sourcePath)),original);
});

test('published asOf selects only real earlier rows and retains full original evidence hashes',async t=>{
  const {refresh,done,projectRoot,cfg,sourcePath}=setup(t);
  const config={...cfg,asOf:'2025-01-02'},configHash=digest(JSON.stringify(config));
  write(join(projectRoot,'outputs/live-market-data/factor-activity/config.json'),{config,revision:2,configHash});
  assert.equal((await refresh({configHash})).status,202);const {ready,job}=await done();assert.equal(job.state,'succeeded',job.error);
  assert.equal(ready.lastDate,'2025-01-02');assert.equal(ready.rows,2);assert.equal(ready.origin.sourceHash,digest(readFileSync(join(projectRoot,sourcePath))));
});

test('archive signatures include immutable original publication evidence',async t=>{
  const {api,refresh,done,projectRoot}=setup(t);await refresh();const {ready}=await done();
  const path=join(projectRoot,'outputs/research-market-data/snapshots',ready.snapshotId,'source-publication.json');
  write(path,readFileSync(path,'utf8').replace('library','librarx'));assert.throws(()=>api.signature(ready));
  assert.equal(api.status('factor-activity','published').ready,null);
});

test('published status refuses an unversioned pool before starting its local import',async t=>{
  for(const key of ['pool_id','pool_version']){
    const {api,refresh,projectRoot,meta}=setup(t);const changed={...meta};delete changed[key];
    write(join(projectRoot,'outputs/live-market-data/status.json'),{last_success:changed});
    assert.equal(api.status('factor-activity','published').providers.find(p=>p.id==='published').available,false,key);
    assert.equal((await refresh()).status,422,key);
  }
});

test('a future-dated publication is not advertised as a completed daily input',async t=>{
  const {api,refresh,projectRoot,sourcePath,meta}=setup(t);
  write(join(projectRoot,sourcePath),readFileSync(join(projectRoot,sourcePath),'utf8').replaceAll('2025-','2099-'));
  write(join(projectRoot,'outputs/live-market-data/calendar.json'),{source:'akshare.tool_trade_date_hist_sina',dates:['2099-01-02','2099-01-03']});
  write(join(projectRoot,'outputs/live-market-data/status.json'),{last_success:{...meta,data_date:'2099-01-03'}});
  assert.equal(api.status('factor-activity','published').providers.find(p=>p.id==='published').available,false);
  assert.equal((await refresh()).status,422);
});

test('changing only collection priority preserves the same named research pool and archived report input', async t => {
  const { api, refresh, done, cfg, platformRoot } = setup(t);
  assert.equal((await refresh()).status, 202);
  const { ready } = await done();
  const signature = api.signature(ready);
  const libraryPath = join(platformRoot, 'config/stock-library.json');
  const library = JSON.parse(readFileSync(libraryPath));
  library.version++;
  library.stocks[1].priority = 0;
  write(libraryPath, library);
  assert.equal(api.status('factor-activity', 'published').ready?.snapshotId, ready.snapshotId);
  assert.equal(api.resolveInput('factor-activity', { source: 'published', snapshotId: ready.snapshotId }, cfg).snapshotId, ready.snapshotId);
  assert.equal(api.signature(ready), signature);
  assert.equal((await refresh()).status, 202);
  assert.equal((await done()).job.state, 'succeeded');
  library.stocks[1].name = '真实名称已改';
  write(libraryPath, library);
  assert.equal(api.status('factor-activity', 'published').ready, null);
  assert.throws(() => api.resolveInput('factor-activity', { source: 'published', snapshotId: ready.snapshotId }, cfg), /股票池不一致/);
});

import {createReturnMappingService} from '../return-mapping-service.mjs';

test('unbound return mapping cannot silently load raw CSV and explicit legacy cannot override a snapshot',async t=>{
  const {projectRoot,platformRoot}=setup(t);
  const calls=[];
  const service=createReturnMappingService({projectRoot,root:platformRoot,sendJson:(res,data,status)=>Object.assign(res,{data,status}),
    researchData:{currentPublishedInput(scope){calls.push(scope);throw Object.assign(Error('缺少匹配的快照'),{status:422});}}});
  async function fit(body){
    const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.method='POST';req.url='/return-mapping-api/fit';
    const res={};await service(req,res,req.url);return res;
  }
  assert.equal((await fit({})).status,422);
  assert.deepEqual(calls,['return-mapping']);
  assert.equal((await fit({legacy:true,marketData:{}})).status,400);
  assert.equal((await fit({legacy:true})).status,503); // The isolated legacy engine is intentionally absent.
  assert.equal(calls.length,1);
});
