import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createMarketCenter} from '../market-center.mjs';
import {centerBatch} from './paper-quote-fixtures.mjs';

const codes=n=>Array.from({length:n},(_,i)=>String(600000+i));
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'quote-sweep-')),dir=join(root,'outputs/live-market-data');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'calendar.json'),JSON.stringify({dates:['2026-12-02']}));
  let ms=Date.parse('2026-12-02T02:00:00Z');
  const calls=[],now=()=>new Date(ms);
  const f={calls,advance:s=>{ms+=1000*s;},snapshot(list){
    const batch=centerBatch(now().toISOString(),100000);
    batch.codes=list;
    for(const p of batch.providers)p.data=list.map(code=>({...p.data[0],code}));
    return batch;
  }};
  const hub=createMarketCenter({projectRoot:root,now,timers:false,fetchQuotes:async(list,options)=>{
    calls.push({list,options});
    return f.fetch?f.fetch(list,options):f.snapshot(list);
  }});
  t.after(()=>{hub.dispose();rmSync(root,{recursive:true,force:true});});
  return Object.assign(f,{hub,dir});
}

test('listed universe filters unknown, unsupported and delisted rows and derives compatibility without mutating old metadata',t=>{
  const {hub,dir}=fixture(t);
  hub.upsertMaster(['000001','600036','688001','689009','920001','920002','680000'].map((code,i)=>({
    code,name:'测试'+code,listingStatus:i===5?'delisted':'listed'
  })).concat({code:'000002',name:'待核对'}));
  assert.deepEqual(hub.universe().byExchange,{SH:3,SZ:1,BJ:1});
  assert.equal(hub.universe().excluded,3);
  assert.deepEqual(hub.universe({exchange:'BJ'}).codes,['920001']);
  assert.throws(()=>hub.universe({exchange:'ALL'}),/交易所/);
  const db=new DatabaseSync(join(dir,'market-center/market-center.sqlite'));
  try {
    const old=JSON.stringify({...hub.security('688001'),quoteAdapterSupported:false});
    db.prepare('UPDATE securities SET metadata=? WHERE code=?').run(old,'688001');
    assert.equal(hub.master({query:'688001'}).records[0].quoteAdapterSupported,true);
    assert.equal(hub.security('688001').simulationSupport,'adapter-or-rule-pending');
    assert.equal(db.prepare('SELECT metadata FROM securities WHERE code=?').get('688001').metadata,old);
  }finally{db.close();}
});

test('10000 real-format codes roll through bounded slices, fresh totals expire independently of coverage',async t=>{
  const f=fixture(t);
  f.fetch=list=>{f.advance(1);return f.snapshot(list);};
  const {center,summary}=await f.hub.once({codes:codes(10000)});
  assert.equal(f.calls.length,50);
  assert.ok(f.calls.every(r=>r.list.length===200&&r.options.batchSize===200));
  const {progress}=center.collection;
  assert.equal(progress.phase,'done');
  assert.equal(progress.dual,10000);
  assert.equal(progress.processed,10000);
  assert.equal(summary.accepted,20000);
  assert.equal(center.providers[1].targetFresh,3200);
  assert.equal(center.providers[1].targetCovered,10000);
  assert.equal(center.collection.active,false);
});

test('observe each missing or partial provider independently and propagate batch downshift',async t=>{
  const f=fixture(t);
  f.fetch=list=>{
    const b=f.snapshot(list);
    if(f.calls.length===1){
      b.providers[0].effectiveBatchSize=80;
      b.providers[0].data.shift();
      b.providers[1].data[0].last=0;
      b.providers[1].data[1].last=0;
    }
    return b;
  };
  const {center}=await f.hub.once({codes:codes(501)});
  assert.deepEqual(f.calls.map(c=>c.options.batchSize),[200,80,80]);
  const p=center.collection.progress;
  assert.deepEqual([p.covered,p.dual,p.failed,p.completed],[500,499,1,3]);
  assert.equal(p.errors.length,2);
});

test('pause cancels active background sweep, ignores late packets and keeps previous committed slice',async t=>{
  const f=fixture(t);
  let release,entered;
  const waiting=new Promise(r=>{entered=r;});
  f.fetch=list=>{
    if(f.calls.length===2)return new Promise(resolve=>{release=()=>resolve(f.snapshot(list));entered();});
    return f.snapshot(list);
  };
  const run=await f.hub.once({codes:codes(501),background:true});
  assert.equal(run.queued,true);
  await waiting;
  await assert.rejects(f.hub.once({codes:['600000']}),/已有采集/);
  const paused=f.hub.pause();
  assert.equal(paused.collection.progress.phase,'paused');
  assert.equal(f.calls[1].options.signal.aborted,true);
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.hub.status().collection.active,false);
  assert.equal(f.hub.status().storage.latestRows,400);
  assert.equal(f.calls.length,2);
});

test('access denial stops further slices and retries while retaining the other source',async t=>{
  const f=fixture(t);
  f.fetch=list=>{
    const b=f.snapshot(list);
    Object.assign(b.providers[0],{data:[],httpStatus:429,error:'HTTP 429'});
    return b;
  };
  f.hub.start({codes:codes(501)});
  const result=await f.hub.cycle();
  assert.match(result.error,/429/);
  assert.equal(f.calls.length,1);
  const s=f.hub.status();
  assert.equal(s.collection.running,false);
  assert.equal(s.collection.progress.phase,'failed');
  assert.equal(s.storage.latestRows,200);
});

test('paper subscribers keep a coherent priority batch while the market rolls and isolated reads retain global targets',async t=>{
  const f=fixture(t), priority=['600002','600600'], delivered=[];
  f.fetch=list=>{f.advance(4);return f.snapshot(list);};
  const remove=f.hub.subscribe('paper',batch=>delivered.push(batch.codes),{codes:priority});
  f.hub.start({codes:codes(601)});
  await f.hub.cycle();
  assert.ok(delivered.length>1);
  assert.ok(delivered.every(list=>priority.every(c=>list.includes(c))));
  assert.equal(f.hub.status().collection.progress.covered,601);
  f.hub.pause();
  remove();
  const check=await f.hub.once({codes:['000001'],isolated:true});
  assert.deepEqual(check.batch.codes,['000001']);
  assert.equal(f.hub.status().collection.targetCount,601);
});

test('a single failed slice preserves the rest and repeated empty slices cause a bounded stop',async t=>{
  const f=fixture(t);
  f.fetch=list=>{if(f.calls.length===2)throw Error('超时');return f.snapshot(list);};
  const s=(await f.hub.once({codes:codes(501)})).center.collection.progress;
  assert.deepEqual([s.processed,s.covered,s.failed],[501,301,200]);
  f.fetch=()=>{throw Error('断线');};
  const result=await f.hub.once({codes:codes(2000)});
  assert.match(result.error,/连续三个分片/);
  assert.equal(result.center.collection.progress.processed,600);
});
