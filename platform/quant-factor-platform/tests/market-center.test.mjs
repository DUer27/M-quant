import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createMarketCenter} from '../market-center.mjs';import {centerBatch} from './paper-quote-fixtures.mjs';
async function fixture(fn){const root=mkdtempSync(join(tmpdir(),'mquant-hub-'));mkdirSync(join(root,'outputs/live-market-data'),{recursive:true});writeFileSync(join(root,'outputs/live-market-data/calendar.json'),JSON.stringify({dates:['2026-12-02']}));let time=Date.parse('2026-12-02T05:40:02Z'),requests=0;const now=()=>new Date(time),library=()=>({stocks:[{code:'000001',name:'原库样本'}]}),hub=createMarketCenter({projectRoot:root,library,now,timers:false,fetchQuotes:async()=>{requests++;return centerBatch(new Date(time-2000).toISOString(),100000+requests*20000);}});try{return await fn({root,hub,now,library,requests:()=>requests,advance:()=>time+=3000,setTime:value=>time=Date.parse(value),setCalendar:dates=>writeFileSync(join(root,'outputs/live-market-data/calendar.json'),JSON.stringify({dates}))});}finally{hub.dispose();rmSync(root,{recursive:true,force:true});}}
test('master seed is independent of collection targets and repeated initialization is a no-op',()=>fixture(({hub})=>{assert.equal(hub.status().masterCount,1);const revision=hub.status().revision;assert.equal(hub.syncLibrary().inserted,0);assert.equal(hub.status().revision,revision);assert.equal(hub.status().capabilities.perProviderOutcomes,true);assert.equal(hub.status().capabilities.wholeMarketFeedConnected,false);assert.equal(hub.status().collection.running,false);}));
test('STAR and Beijing provide observations without opening the execution model',()=>fixture(({hub})=>{
  hub.upsertMaster([{code:'688001',name:'科创离线样本'},{code:'920001',name:'北交离线样本'}]);
  assert.equal(hub.master({exchange:'BJ'}).total,1);
  assert.equal(hub.master({board:'star'}).records[0].quoteAdapterSupported,true);
  for(const code of ['688001','920001']){
    assert.equal(hub.security(code).simulationSupport,'adapter-or-rule-pending');
    assert.throws(()=>hub.start({codes:[code],scope:'paper-account'}),/账户联动/);
  }
  assert.equal(hub.start({codes:['688001','920001']}).collection.targetCount,2);
  assert.equal(hub.status().masterCount,3);
}));
test('partial registry imports do not delete absent securities or erase known dates',()=>fixture(({hub})=>{hub.upsertMaster([{code:'600036',name:'上市离线股',listingDate:'2000-01-01',listingStatus:'listed'}]);hub.upsertMaster([{code:'000001',name:'新名称'}]);hub.upsertMaster([{code:'600036',name:'修订名称'}]);assert.equal(hub.security('600036').listingStatus,'listed');assert.equal(hub.security('600036').listingDate,'2000-01-01');assert.equal(hub.status().masterCount,2);}));
test('invalid registry batch rolls back entirely and paginated queries are bounded',()=>fixture(({hub})=>{const before=hub.status().masterCount;assert.throws(()=>hub.upsertMaster([{code:'600036',name:'x'},{code:'invalid',name:'x'}]));assert.equal(hub.status().masterCount,before);assert.throws(()=>hub.master({limit:10000}));assert.throws(()=>hub.latest({provider:'anything'}));assert.equal(hub.master({query:"' OR 1=1 --"}).total,0);}));
test('batch transaction stores each source separately, reports per-source outcomes, and ignores volatile age in deduplication',()=>fixture(({hub})=>{const batch=centerBatch();let result=hub.ingest(batch);assert.equal(result.accepted,2);assert.deepEqual(result.providerResults.map(({provider,requested,rows,accepted,duplicates,rejected})=>({provider,requested,rows,accepted,duplicates,rejected})),[{provider:'sina',requested:1,rows:1,accepted:1,duplicates:0,rejected:0},{provider:'tencent',requested:1,rows:1,accepted:1,duplicates:0,rejected:0}]);assert.equal(hub.latest().records[0].securityId,'000001.SZ');batch.providers[0].data[0].age_seconds=1;batch.providers[0].data[0].fresh=true;result=hub.ingest(batch);assert.equal(result.duplicates,2);assert.deepEqual(result.providerResults.map(({accepted,duplicates,rejected})=>({accepted,duplicates,rejected})),[{accepted:0,duplicates:1,rejected:0},{accepted:0,duplicates:1,rejected:0}]);assert.equal(hub.status().storage.latestRows,2);assert.equal(hub.status().storage.retainedEvents,2);}));
test('same-time conflicts and stale input never overwrite the last good quote',()=>fixture(({hub})=>{const b=centerBatch();hub.ingest(b);b.providers[0].data[0].last=12.11;const conflict=hub.ingest(b);assert.ok(conflict.rejected.some(r=>r.reason.includes('冲突')));assert.equal(hub.latest().records[0].last,12.1);const stale=hub.ingest(centerBatch('2026-12-01T05:40:00Z'));assert.equal(stale.accepted,0);assert.equal(hub.latest().records[0].last,12.1);}));
test('mixed provider outcomes remain independent and survive batch history reads',()=>fixture(({hub})=>{const b=centerBatch();b.providers[1].data[0].source_time='2026-12-01T05:40:00Z';const first=hub.ingest(b);assert.deepEqual(first.providerResults.map(({provider,accepted,duplicates,rejected})=>({provider,accepted,duplicates,rejected})),[{provider:'sina',accepted:1,duplicates:0,rejected:0},{provider:'tencent',accepted:0,duplicates:0,rejected:1}]);const repeated=hub.ingest(b);assert.equal(repeated.accepted,0);assert.deepEqual(hub.history()[0].providerResults.map(({accepted,duplicates,rejected})=>({accepted,duplicates,rejected})),[{accepted:0,duplicates:1,rejected:0},{accepted:0,duplicates:0,rejected:1}]);assert.equal(hub.status().storage.latestRows,1);}));
test('configuration versions do not change on ordinary quote updates and cached reads never fetch',()=>fixture(({hub,requests})=>{const revision=hub.status().revision;hub.ingest(centerBatch());for(let i=0;i<3;i++){hub.master();hub.latest();hub.status();hub.cachedBatch();}assert.equal(hub.status().revision,revision);assert.equal(requests(),0);}));
test('one request batch fans out to multiple consumers and a broken consumer cannot stop collection',()=>fixture(async({hub,requests})=>{let seen=0;hub.subscribe('good',()=>seen++);hub.subscribe('broken',()=>{throw Error('consumer fixture');});hub.start({codes:['000001']});await hub.cycle();assert.equal(requests(),1);assert.equal(seen,1);assert.equal(hub.status().collection.running,true);assert.equal(hub.status().storage.latestRows,2);assert.match(hub.status().consumers.find(c=>c.id==='broken').lastError,/fixture/);}));
test('SQLite latest values survive restart while collection restarts paused',()=>fixture(({root,hub,now,library})=>{hub.ingest(centerBatch());hub.start({codes:['000001']});const second=createMarketCenter({projectRoot:root,now,library,timers:false});assert.equal(second.status().collection.running,false);assert.equal(second.latest().records[0].last,12.1);second.dispose();}));
test('slow consumers coalesce snapshots without blocking the shared producer',()=>fixture(async({hub,advance,requests})=>{let release,seen=0;const wait=new Promise(r=>release=r);hub.subscribe('slow',()=>++seen===1?wait:null);hub.start({codes:['000001']});await hub.cycle();advance();await hub.cycle();assert.equal(requests(),2);assert.equal(hub.status().collection.running,true);assert.equal(hub.status().consumers[0].coalesced,1);release();await new Promise(r=>setImmediate(r));assert.equal(seen,2);}));
test('a consumer rejection receipt is visible even when its callback resolves normally',()=>fixture(async({hub})=>{hub.subscribe('quality-blocked',()=>({feed:{lastError:'交叉核对来源未到齐'}}));hub.start({codes:['000001']});await hub.cycle();await new Promise(r=>setImmediate(r));assert.equal(hub.status().collection.running,true);assert.match(hub.status().consumers[0].lastError,/未到齐/);}));
test('a metadata-only edit never re-enables support for a known delisted security',()=>fixture(({hub})=>{hub.upsertMaster([{code:'600036',name:'离线退市样本',listingStatus:'delisted',delistingDate:'2020-01-01'}]);hub.upsertMaster([{code:'600036',name:'离线名称修订'}]);assert.equal(hub.security('600036').listingStatus,'delisted');assert.equal(hub.security('600036').simulationSupport,'adapter-or-rule-pending');}));
test('large rolling quote target accepts 10000 distinct symbols and rejects overflow',()=>fixture(({hub})=>{
  const codes=Array.from({length:10000},(_,i)=>String(600000+i));
  assert.equal(hub.start({codes}).collection.targetCount,10000);
  assert.equal(hub.status().capabilities.httpBatchSize,200);
  assert.throws(()=>hub.start({codes:[...codes,'000501']}),/10000/);
  assert.throws(()=>hub.start({codes:['430047']}),/代码/);
}));

function receivedBatch(source,received){const batch=centerBatch(source);batch.receivedAt=received;return batch;}


test('weekend reads accept the previous trading close including provider after-hours timestamps as observations',()=>fixture(({hub,setTime,setCalendar,now})=>{
  setCalendar(['2026-12-02','2026-12-03','2026-12-04','2026-12-07']);setTime('2026-12-05T17:44:40+08:00');
  const batch=receivedBatch('2026-12-04T15:36:00+08:00',now().toISOString());batch.providers[1].data[0].source_time='2026-12-04T16:15:00+08:00';
  assert.equal(hub.ingest(batch).accepted,2);assert.equal(hub.ingest(batch).duplicates,2);
  const quote=hub.latest().records[0];assert.equal(quote.snapshotKind,'close');assert.equal(quote.fresh,false);assert.equal(quote.executionEligible,false);assert.equal(quote.source_time,'2026-12-04T15:36:00+08:00');
  const status=hub.status();assert.equal(status.session.tradeDate,'2026-12-04');assert.equal(status.providers[0].targetFresh,0);assert.equal(status.providers[0].targetSnapshots,1);assert.equal(status.providers[0].stale,0);assert.throws(()=>hub.start({codes:['000001']}),/交易时段/);
}));
test('lunch, after-close, pre-open and calendar holidays use the most recent completed session',()=>fixture(({hub,setTime,setCalendar,now})=>{
  setCalendar(['2026-12-02','2026-12-04','2026-12-07']);
  for(const [time,source,kind]of [
    ['2026-12-02T12:00:00+08:00','2026-12-02T11:29:59+08:00','break'],
    ['2026-12-02T17:00:00+08:00','2026-12-02T16:15:00+08:00','close'],
    ['2026-12-03T10:00:00+08:00','2026-12-02T16:15:00+08:00','close'],
    ['2026-12-04T09:00:00+08:00','2026-12-02T16:15:00+08:00','close']
  ]){setTime(time);const result=hub.ingest(receivedBatch(source,now().toISOString()));assert.equal(result.rejected.length,0,time);assert.equal(hub.latest().records[0].snapshotKind,kind);assert.equal(hub.latest().records[0].fresh,false);}
  setTime('2026-12-04T09:30:20+08:00');assert.equal(hub.ingest(receivedBatch('2026-12-02T16:15:00+08:00',now().toISOString())).accepted,0);assert.equal(hub.latest().records[0].snapshotKind,null);
}));
test('off-session relaxation never accepts an older session, midday stale quote, bad receipt, or future source',()=>fixture(({hub,setTime,setCalendar,now})=>{
  setCalendar(['2026-12-02','2026-12-03','2026-12-04','2026-12-07']);setTime('2026-12-05T17:44:40+08:00');
  for(const [source,received]of [
    ['2026-12-03T16:15:00+08:00',now().toISOString()],['2026-12-04T10:00:00+08:00',now().toISOString()],
    ['2026-12-04T16:15:00+08:00','2026-12-05T17:44:00+08:00'],['2026-12-04T16:15:00+08:00','2026-12-05T17:45:00+08:00'],
    ['2026-12-06T16:15:00+08:00',now().toISOString()],['bad',now().toISOString()]
  ])assert.equal(hub.ingest(receivedBatch(source,received)).accepted,0,source+' / '+received);
  const batch=receivedBatch('2026-12-04T16:15:00+08:00',now().toISOString());batch.providers[1].receivedAt='2026-12-05T17:44:00+08:00';assert.equal(hub.ingest(batch).accepted,1);
}));
test('missing or expired calendars cannot authorize old snapshots and intraday stale data stays rejected',()=>fixture(({hub,setTime,setCalendar,now})=>{
  setTime('2026-12-05T17:44:40+08:00');for(const dates of [[],['2026-12-04']]){setCalendar(dates);assert.equal(hub.ingest(receivedBatch('2026-12-04T16:15:00+08:00',now().toISOString())).accepted,0);}
  setCalendar(['2026-12-02']);setTime('2026-12-02T13:40:02+08:00');assert.equal(hub.ingest(receivedBatch('2026-12-02T13:39:00+08:00',now().toISOString())).accepted,0);
}));
test('recent timestamps outside trading sessions never inflate fresh coverage',()=>fixture(({hub,setTime,setCalendar,now})=>{
  for(const [dates,time,source,kind]of [
    [[], '2026-12-02T13:40:02+08:00','2026-12-02T13:40:00+08:00',null],
    [['2026-12-02','2026-12-04'], '2026-12-02T15:00:02+08:00','2026-12-02T15:00:00+08:00','close'],
    [['2026-12-02','2026-12-04'], '2026-12-03T10:00:02+08:00','2026-12-03T10:00:00+08:00',null],
    [['2026-12-02','2026-12-04'], '2026-12-04T09:10:02+08:00','2026-12-04T09:10:00+08:00',null],
    [['2026-12-02','2026-12-04'], '2026-12-04T12:00:02+08:00','2026-12-04T12:00:00+08:00','break']
  ]){
    setCalendar(dates);setTime(time);
    assert.equal(hub.ingest(receivedBatch(source,now().toISOString())).accepted,2,time);
    const quote=hub.latest().records[0];assert.equal(quote.fresh,false,time);assert.equal(quote.snapshotKind,kind,time);
    for(const provider of hub.status().providers){assert.equal(provider.fresh,0,time);assert.equal(provider.targetFresh,0,time);assert.equal(provider.snapshots,kind?1:0,time);assert.equal(provider.stale,kind?0:1,time);}
  }
  setTime('2026-12-04T13:00:02+08:00');assert.equal(hub.ingest(receivedBatch('2026-12-04T12:59:59+08:00',now().toISOString())).accepted,2);
  assert.equal(hub.latest().records[0].fresh,false);assert.equal(hub.status().providers[0].targetFresh,0);
  setTime('2026-12-04T13:00:10+08:00');assert.equal(hub.ingest(receivedBatch('2026-12-04T13:00:00+08:00',now().toISOString())).accepted,2);
  assert.equal(hub.latest().records[0].fresh,true);assert.equal(hub.status().providers[0].targetFresh,1);
}));
test('off-session manual acquisition saves snapshots without forwarding them to paper consumers',()=>fixture(async({root,setTime,setCalendar,now})=>{
  setCalendar(['2026-12-04','2026-12-07']);setTime('2026-12-05T17:44:40+08:00');let delivered=0;
  const hub=createMarketCenter({projectRoot:root,now,timers:false,fetchQuotes:async()=>receivedBatch('2026-12-04T16:15:00+08:00',now().toISOString())});
  try{hub.subscribe('paper',()=>delivered++);const result=await hub.once({codes:['000001']});assert.equal(result.summary.accepted,2);assert.equal(result.center.collection.lastError,null);assert.match(result.center.collection.notice,/休市.*收盘快照/);assert.ok(result.batch.providers.every(p=>p.data.length===0));assert.equal(delivered,0);}finally{hub.dispose();}
}));

test('strategy requests share an adapter without changing the sweep or committing unbound quotes',()=>fixture(async({hub,requests})=>{
  const codes=['000001'],before=hub.status().collection.codes;
  const [a,b]=await Promise.all([hub.requestQuotes(codes),hub.requestQuotes(codes,{batchSize:200})]);
  assert.equal(requests(),1);assert.deepEqual(a,b);
  assert.equal(hub.status().storage.latestRows,0);
  assert.deepEqual(hub.status().collection.codes,before);
  await Promise.all([hub.requestQuotes(codes,{onlyProvider:'sina'}),hub.requestQuotes(codes,{onlyProvider:'tencent'})]);
  assert.equal(requests(),3);
  await assert.rejects(hub.requestQuotes(codes,{onlyProvider:'bad'}),/未知/);
  await assert.rejects(hub.requestQuotes(['bad']),/目标/);
  assert.equal(requests(),3);
}));
