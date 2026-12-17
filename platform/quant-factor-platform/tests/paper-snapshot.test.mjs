import test from 'node:test';
import assert from 'node:assert/strict';
import {newPaperExecution,executePaperAction,auditPaperExecution} from '../paper-execution.mjs';
import {SNAPSHOT_POLICY,normalizeSnapshotBatch,snapshotPhase} from '../paper-snapshot.mjs';
import {makeBatch,centerBatch} from './paper-quote-fixtures.mjs';
const initial=()=>newPaperExecution({source:'external',codes:['000001'],executionPolicy:SNAPSHOT_POLICY});
const calendar=['2026-12-02','2026-12-03'];let serial=0;
const action=(s,body,now='2026-12-02T05:40:02.000Z')=>executePaperAction(s,{account_id:s.id,expected_revision:s.revision,request_id:'snapshot-test-'+(++serial),...body},{now}).state;
const feed=(s,time,volume)=>action(s,{action:'snapshot-batch',provider:'sina',calendar,batch:makeBatch(time,volume)},new Date(Date.parse(time)+2000).toISOString());
const at=seconds=>new Date(Date.parse('2026-12-02T05:40:00Z')+seconds*1000).toISOString();
function withBackup(seconds=0,missing){
  const batch=centerBatch(at(seconds),100000+10000*seconds);
  const backup=structuredClone(batch.providers[1]);
  backup.provider='eastmoney';
  backup.data[0].source='eastmoney.quote';
  batch.providers.push(backup);
  if(missing)batch.providers.find(p=>p.provider===missing).data=[];
  return batch;
}
test('choose two sources per symbol and keep the configured account binding in either direction',()=>{
  for(const provider of ['sina','tencent']){
    const codes=['000001','600036','300001','600000'];
    const account=newPaperExecution({source:'external',codes,provider,executionPolicy:SNAPSHOT_POLICY});
    const batch=withBackup();
    batch.codes=codes;
    for(const feed of batch.providers)feed.data=codes.map(code=>({...feed.data[0],code}));
    batch.providers[0].data[1].source_time=at(-19);
    batch.providers[1].data.splice(2,1);
    for(const feed of batch.providers.slice(0,2))feed.data.pop();
    batch.providers.reverse();
    const result=normalizeSnapshotBatch(account,batch,{provider,calendar,now:at(1)});
    assert.deepEqual(result.ticks.map(q=>[q.code,q.quoteSource,q.crossCheckProvider]),[
      [codes[0],provider,provider==='sina'?'tencent':'sina'],
      [codes[1],'tencent','eastmoney'],[codes[2],'sina','eastmoney']
    ]);
    assert.ok(result.ticks.every(q=>q.source===account.sourceBinding&&q.upperLimit===1338&&q.lowerLimit===1094));
    assert.deepEqual(result.rejected.map(r=>r.code),[codes[3]]);
  }
});
test('Eastmoney cannot override fresh conflicting quotes or replace Tencent in single mode',()=>{
  const batch=withBackup();
  batch.providers[1].data[0].last=12.17;
  const result=normalizeSnapshotBatch(initial(),batch,{calendar,now:at(1)});
  assert.equal(result.ticks.length,0);
  assert.match(result.rejected[0].reason,/价差异/);
  const single=normalizeSnapshotBatch(initial(),withBackup(0,'tencent'),{calendar,now:at(1),quoteMode:'tencent-only'});
  assert.equal(single.ticks.length,0);
});
test('fail closed on ambiguous origin, stale timestamps, unmatched volume, malformed book or inconsistent limits',()=>{
  for(const missing of ['sina','tencent'])for(const mutate of [
    q=>delete q.source,q=>q.source='sina.quote',q=>q.adjust='qfq',q=>q.source_time=at(-17),q=>q.source_time=at(-4),
    q=>q.volume_shares/=100,q=>q.last+=.1,q=>q.previous_close-=.01,q=>q.name='另一股票',
    q=>q.bids=[],q=>q.asks[0].shares=0,q=>q.asks[0].shares=.5,q=>q.open=80,q=>q.high=15,
    q=>delete q.reported_limit_candidates,q=>q.reported_limit_candidates.lower='12.22',
  ]){
    const batch=withBackup(0,missing);
    mutate(batch.providers[2].data[0]);
    assert.equal(normalizeSnapshotBatch(initial(),batch,{calendar,now:at(1)}).ticks.length,0,String(mutate));
  }
  const mismatch=withBackup(0,'sina');
  mismatch.providers[2].data[0].reported_limit_candidates.upper='13.39';
  assert.equal(normalizeSnapshotBatch(initial(),mismatch,{calendar,now:at(1)}).ticks.length,0);
});
test('a changed verifier alone resets capacity, valid subsequent fills record both sources and failback resets again',()=>{
  for(const missing of ['sina','tencent']){
    let s=initial();
    const send=(seconds,out)=>action(s,{action:'snapshot-batch',provider:'sina',calendar,batch:withBackup(seconds,out)},at(seconds));
    s=send(0);
    s=action(s,{action:'resume-trading'},at(0));
    s=action(s,{action:'order',code:'000001',side:'buy',price:12.2,qty:100},at(0));
    s=send(3,missing);
    assert.equal(s.quotes['000001'].availableVolume,0);
    assert.equal(s.trades.length,0);
    s=send(6,missing);
    assert.equal(s.trades.length,1);
    assert.equal(s.trades[0].quoteSource,missing==='sina'?'tencent':'sina');
    assert.equal(s.trades[0].crossCheckProvider,'eastmoney');
    assert.equal(s.trades[0].eventEvidence.deltaVolume,30000);
    s=send(9);
    assert.equal(s.quotes['000001'].crossCheckProvider,'tencent');
    assert.equal(s.quotes['000001'].availableVolume,0);
    assert.equal(auditPaperExecution(s).ok,true);
  }
});
test('a brief interruption cannot contribute unobserved volume to a restored pair',()=>{
  let s=feed(initial(),at(0),100000);
  s=action(s,{action:'snapshot-batch',provider:'sina',calendar,batch:{...withBackup(3),providers:[]}},at(3));
  s=feed(s,at(6),160000);
  assert.equal(s.quotes['000001'].availableVolume,0);
  s=feed(s,at(9),190000);
  assert.equal(s.quotes['000001'].availableVolume,300);
  const batch={...withBackup(12),resetBaseline:true};
  s=action(s,{action:'snapshot-batch',provider:'sina',calendar,batch},at(12));
  assert.equal(s.quotes['000001'].availableVolume,0);
});
test('real quote model is immutable and does not claim externally verified status',()=>{const s=initial();assert.equal(s.metadataVerified,false);assert.equal(s.sourceBinding,'external.public-snapshot.sina.v1');assert.equal(auditPaperExecution(s).ok,true);s.executionPolicy='anything';assert.equal(auditPaperExecution(s).ok,false);});
test('first snapshot establishes a zero-capacity baseline; later events use 1% delta only',()=>{let s=feed(initial(),'2026-12-02T05:40:00Z',100000);assert.equal(s.quotes['000001'].availableVolume,0);s=feed(s,'2026-12-02T05:40:03Z',120000);assert.equal(s.quotes['000001'].deltaVolume,20000);assert.equal(s.quotes['000001'].availableVolume,200);assert.equal(s.quotes['000001'].securityStatusQuality,'inferred-from-fresh-dual-source-quotes');assert.equal(s.metadataVerified,false);});
test('duplicate and regressed source time never consumes volume or accepts orders from the old quote',()=>{
  let s=feed(initial(),'2026-12-02T05:40:00Z',100000);
  const batch=makeBatch('2026-12-02T05:40:00Z',140000);
  const duplicate=normalizeSnapshotBatch(s,batch,{provider:'sina',calendar,now:'2026-12-02T05:40:03Z'});
  assert.equal(duplicate.ticks.length,0);assert.match(duplicate.rejected[0].reason,/重复/);
  s=action(s,{action:'resume-trading'},'2026-12-02T05:40:02Z');
  s=action(s,{action:'snapshot-batch',provider:'sina',calendar,batch},'2026-12-02T05:40:03Z');
  assert.throws(()=>executePaperAction(s,{account_id:s.id,expected_revision:s.revision,request_id:'snapshot-test-duplicate-order',action:'order',code:'000001',side:'buy',price:12.2,qty:100},{now:'2026-12-02T05:40:05Z'}),/本轮行情未通过核验/);
});
test('counter regression, new trading day and reconnect gaps reset capacity to zero',()=>{let s=feed(initial(),'2026-12-02T05:40:00Z',100000);s=feed(s,'2026-12-02T05:40:03Z',90000);assert.equal(s.quotes['000001'].availableVolume,0);s=feed(s,'2026-12-02T05:40:30Z',200000);assert.equal(s.quotes['000001'].availableVolume,0);s=feed(s,'2026-12-03T01:30:01Z',50000);assert.equal(s.quotes['000001'].availableVolume,0);assert.equal(s.day,'2026-12-03');});
test('missing peer, wrong units, stale clocks, malformed limits and abnormal names block eligibility',()=>{const s=initial();for(const edit of [b=>b.providers.pop(),b=>b.providers[1].data[0].volume_shares=1000,b=>b.providers[1].data[0].reported_limit_candidates.upper='1',b=>b.providers[0].data[0].name='ST离线股',b=>b.providers[1].data[0].source_time='2026-12-02T05:39:00Z']){const b=makeBatch();edit(b);const r=normalizeSnapshotBatch(s,b,{provider:'sina',calendar,now:'2026-12-02T05:40:02Z'});assert.equal(r.ticks.length,0);assert.equal(r.rejected.length,1);}});
test('actual order wall-clock protects against delayed quotes and intervals starting before submission',()=>{let s=feed(initial(),'2026-12-02T05:40:00Z',100000);s=action(s,{action:'resume-trading'},'2026-12-02T05:40:02Z');s=action(s,{action:'order',code:'000001',side:'buy',price:12.2,qty:100},'2026-12-02T05:40:05Z');s=feed(s,'2026-12-02T05:40:04Z',120000);assert.equal(s.trades.length,0);s=feed(s,'2026-12-02T05:40:07Z',140000);assert.equal(s.trades.length,0);s=feed(s,'2026-12-02T05:40:10Z',160000);assert.equal(s.trades.length,1);assert.equal(s.trades[0].executionPolicy,SNAPSHOT_POLICY);assert.equal(s.trades[0].qty,100);assert.equal(auditPaperExecution(s).ok,true);});
test('snapshot sessions reject overnight/lunch/closing auction execution with explicit calendar',()=>{assert.equal(snapshotPhase('2026-12-02T05:40:00Z',calendar),'continuous');assert.equal(snapshotPhase('2026-12-02T03:45:00Z',calendar),'break');assert.equal(snapshotPhase('2026-12-02T06:58:00Z',calendar),'auction');assert.equal(snapshotPhase('2026-12-02T05:40:00Z',[]),'closed');});
test('lunch observations do not expire DAY orders or execute them',()=>{let s=feed(initial(),'2026-12-02T03:29:50Z',100000);s=action(s,{action:'resume-trading'},'2026-12-02T03:29:52Z');s=action(s,{action:'order',code:'000001',side:'buy',price:10.94,qty:100},'2026-12-02T03:29:52Z');s=feed(s,'2026-12-02T03:30:00Z',140000);assert.equal(s.lastSnapshot.phase,'break');assert.equal(s.orders[0].status,'待成交');assert.equal(s.trades.length,0);});
test('managed snapshot updates do not exhaust manual financial request history',()=>{let s=initial();for(let n=0;n<5;n++)s=feed(s,new Date(Date.parse('2026-12-02T05:40:00Z')+n*3000).toISOString(),100000+n*20000);assert.equal(s.requests.length,0);assert.equal(s.eventCounter,5);assert.equal(s.equityHistory.length,5);assert.equal(auditPaperExecution(s).ok,true);});
