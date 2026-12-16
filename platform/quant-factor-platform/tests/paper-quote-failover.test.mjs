import test from 'node:test';
import assert from 'node:assert/strict';
import {auditPaperExecution,executePaperAction,newPaperExecution} from '../paper-execution.mjs';
import {normalizeSnapshotBatch,SNAPSHOT_POLICY} from '../paper-snapshot.mjs';
import {centerBatch} from './paper-quote-fixtures.mjs';

const code='000001';
const calendar=['2026-12-02'];
const time=seconds=>new Date(Date.parse('2026-12-02T05:40:00Z')+seconds*1000).toISOString();
const start=()=>newPaperExecution({source:'external',codes:[code],provider:'sina',executionPolicy:SNAPSHOT_POLICY});
const read=(account,batch,seconds)=>normalizeSnapshotBatch(account,batch,{provider:'sina',calendar,now:time(seconds+1)});

function quotes(seconds=0,volume=100000,providers=['sina','tencent','tdx']) {
  const batch=centerBatch(time(seconds),volume);
  const tencent=batch.providers.find(p=>p.provider==='tencent');
  const tdx={...tencent,provider:'tdx',data:tencent.data.map(q=>({...structuredClone(q),source:'tdx.quote'}))};
  batch.providers=[...batch.providers,tdx].filter(p=>providers.includes(p.provider));
  return batch;
}

function act(account,body,seconds) {
  return executePaperAction(account,{account_id:account.id,expected_revision:account.revision,
    request_id:'failover-'+account.revision,...body},{now:time(seconds)}).state;
}

function feed(account,batch,seconds) {
  return act(account,{action:'snapshot-batch',provider:'sina',calendar,batch},seconds+1);
}

test('the existing Sina and Tencent pair wins even when TDX is present',()=>{
  const batch=quotes();
  batch.providers.reverse();
  const result=read(start(),batch,0);
  assert.equal(result.ticks.length,1);
  assert.equal(result.ticks[0].crossCheckProvider,'tencent');
  assert.equal(result.ticks[0].availableVolume,0);
});

test('a qualifying TDX quote replaces either missing public quote',()=>{
  for(const other of ['sina','tencent']){
    const account=start();
    const result=read(account,quotes(0,100000,[other,'tdx']),0);
    assert.equal(result.ticks.length,1,other);
    assert.equal(result.rejected.length,0,other);
    assert.equal(result.ticks[0].source,account.sourceBinding,other);
    assert.equal(result.ticks[0].availableVolume,0,other);
  }
});

test('stale, conflicting or insufficient TDX evidence cannot replace Tencent',()=>{
  for(const invalidate of [
    q=>{q.source_time=null;},
    q=>{q.source_time=time(-30);},
    q=>{q.source_time=time(4);},
    q=>{q.source='sina.quote';},
    q=>{q.name='另一证券';},
    q=>{q.volume_shares=1000;},
    q=>{delete q.reported_limit_candidates;},
  ]){
    const batch=quotes(0,100000,['sina','tdx']);
    invalidate(batch.providers.find(p=>p.provider==='tdx').data[0]);
    assert.equal(read(start(),batch,0).ticks.length,0);
  }
});

test('one source cannot consume a pending order and switching source resets the volume baseline',()=>{
  let account=feed(start(),quotes(0,100000),0);
  account=act(account,{action:'resume-trading'},1);
  account=act(account,{action:'order',code,side:'buy',price:12.2,qty:100},2);

  account=feed(account,quotes(4,120000,['sina']),4);
  assert.equal(account.lastSnapshot.accepted,0);
  assert.equal(account.trades.length,0);

  account=feed(account,quotes(7,140000,['tencent','tdx']),7);
  assert.equal(account.lastSnapshot.accepted,1);
  assert.equal(account.quotes[code].availableVolume,0);
  assert.equal(account.trades.length,0);

  account=feed(account,quotes(10,160000,['tencent','tdx']),10);
  assert.equal(account.quotes[code].deltaVolume,20000);
  assert.equal(account.trades.length,1);
  assert.equal(account.trades[0].qty,100);
  assert.equal(auditPaperExecution(account).ok,true);

  account=feed(account,quotes(13,180000),13);
  assert.equal(account.quotes[code].crossCheckProvider,'tencent');
  assert.equal(account.quotes[code].availableVolume,0);
  assert.equal(account.trades.length,1);
  assert.equal(auditPaperExecution(account).ok,true);
});

test('Tencent single mode is explicit and rejects stale, malformed, mismatched and missing quotes',()=>{
  const account=start();
  const single=batch=>normalizeSnapshotBatch(account,batch,{provider:'sina',calendar,now:time(1),quoteMode:'tencent-only'});
  const ok=quotes(0,100000,['tencent']);
  assert.equal(read(account,ok,0).ticks.length,0);
  assert.equal(single(ok).ticks.length,1);
  assert.equal(single(quotes(0,100000,['sina','tdx'])).ticks.length,0);
  for(const invalidate of [
    q=>{q.source_time=time(-15);},q=>{q.source_time=time(4);},q=>{q.source_time=null;},
    q=>{q.source='sina.quote';},q=>{q.adjust='qfq';},q=>{q.name='ST测试';},
    q=>{q.previous_close=0;},q=>{q.asks=[];},q=>{q.bids[0].shares=0;},
    q=>{q.volume_shares=-1;},q=>{q.volume_shares=100.1;},q=>{q.high=q.last-.01;},
    q=>{q.reported_limit_candidates.lower='12.20';},q=>{delete q.reported_limit_candidates;},
  ]){
    const copy=structuredClone(ok);
    invalidate(copy.providers[0].data[0]);
    assert.equal(single(copy).ticks.length,0,String(invalidate));
  }
});

test('switching verification mode rebuilds the baseline even if Tencent remains the price source',()=>{
  let a=newPaperExecution({source:'external',codes:[code],provider:'tencent',executionPolicy:SNAPSHOT_POLICY});
  for(const [seconds,quoteMode,delta] of [[0,'dual',0],[3,'tencent-only',0],[6,'tencent-only',30000],[9,'dual',0]]){
    const batch=quotes(seconds,100000+seconds*10000,quoteMode==='dual'?['sina','tencent']:['tencent']);
    a=act(a,{action:'snapshot-batch',provider:'tencent',calendar,batch,quoteMode},seconds+1);
    assert.equal(a.quotes[code].deltaVolume,delta);
    assert.equal(a.quotes[code].baselineReset,delta===0);
    assert.equal(auditPaperExecution(a).ok,true);
  }
});
