import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {mergeDailyUpdate,readDailyUpdate} from '../paper-daily-update.mjs';
import {validateUnifiedHistory,createUnifiedHistory} from '../paper-unified-history.mjs';

const row=(d,extra={})=>({d,o:10,h:11,l:9,c:10,volume_shares:1000,...extra});
const base=()=>({schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',code:'000001',name:'测试',adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:'2026-12-01',as_of:'2026-12-03',count:1,rows:[row('2026-12-03',{amount:10000})]});
const delta=()=>({schema:'mquant.daily-update-overlay.v1',code:'000001',adjust:'none',volume_unit:'shares',amount_unit:'yuan',checked_through:'2026-12-04',target_start:'2026-12-01',rows:[row('2026-12-03',{amount:9999,turnoverRate:2}),row('2026-12-04',{amount:10000})]});
const sha=b=>createHash('sha256').update(b).digest('hex');

test('daily merge fills only missing values, adds one date once and leaves the base unchanged',()=>{
  const original=base(),before=structuredClone(original),merged=mergeDailyUpdate(original,delta(),'000001');
  assert.deepEqual(original,before);assert.equal(merged.count,2);assert.equal(merged.rows[0].amount,10000);assert.equal(merged.rows[0].turnoverRate,2);
  assert.deepEqual(mergeDailyUpdate(merged,delta(),'000001'),merged);
});
test('daily merge rejects wrong stock, units, dates and OHLCV conflicts',()=>{
  for(const mutation of [d=>d.code='600519',d=>d.volume_unit='hands',d=>d.rows.reverse(),d=>d.rows[1].d='2026-12-05',d=>d.rows[0].c=11,d=>d.rows[0].volume_shares=2000]){
    const d=delta();mutation(d);assert.throws(()=>mergeDailyUpdate(base(),d,'000001'));
  }
});
test('same-day candles require a verified closed date, and a one-day IPO can be displayed',()=>{
  const merged=mergeDailyUpdate(base(),delta(),'000001');
  assert.throws(()=>validateUnifiedHistory(merged,'000001','2026-12-04'));
  assert.equal(validateUnifiedHistory(merged,'000001','2026-12-04',{closedThrough:'2026-12-04'}).length,2);
  assert.equal(validateUnifiedHistory(base(),'000001','2026-12-04').length,1);
});
test('reader rejects traversal, wrong hashes and changed base fingerprints',()=>{
  const root=mkdtempSync(join(tmpdir(),'daily-update-'));
  try{
    mkdirSync(join(root,'daily-updates/overlays'),{recursive:true});mkdirSync(join(root,'unified-history'));
    const original=JSON.stringify(base());writeFileSync(join(root,'unified-history/000001.json'),original);
    const d={...delta(),base_sha256:sha(original)},payload=JSON.stringify(d),digest=sha(payload),entry={file:`overlays/000001.${digest}.json`,sha256:digest};
    writeFileSync(join(root,'daily-updates',entry.file),payload);
    const index=e=>writeFileSync(join(root,'daily-updates/index.json'),JSON.stringify({schema:'mquant.daily-update-index.v1',codes:{'000001':e}}));
    index(entry);assert.equal(readDailyUpdate(root,'000001',base()).count,2);
    index({...entry,file:'../unified-history/000001.json'});assert.throws(()=>readDailyUpdate(root,'000001',base()),/路径/);
    index(entry);writeFileSync(join(root,'daily-updates',entry.file),payload+' ');assert.throws(()=>readDailyUpdate(root,'000001',base()),/SHA/);
    writeFileSync(join(root,'daily-updates',entry.file),payload);writeFileSync(join(root,'unified-history/000001.json'),original+' ');assert.throws(()=>readDailyUpdate(root,'000001',base()),/基包/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('loader keeps the current incomplete trading day unavailable until close',()=>{
  const root=mkdtempSync(join(tmpdir(),'daily-closure-')),runtime=join(root,'outputs/live-market-data');
  try{
    mkdirSync(join(root,'platform/quant-factor-platform/config'),{recursive:true});mkdirSync(join(runtime,'unified-history'),{recursive:true});
    writeFileSync(join(root,'platform/quant-factor-platform/config/stock-library.json'),JSON.stringify({version:1,stocks:[{code:'000001',name:'测试',daily:true}]}));
    writeFileSync(join(runtime,'calendar.json'),JSON.stringify({dates:['2026-12-03','2026-12-04','2026-12-07']}));
    const b=base();b.as_of='2026-12-04';b.rows.push(row('2026-12-04'));b.count=2;
    writeFileSync(join(runtime,'unified-history/000001.json'),JSON.stringify(b));
    const loader=time=>createUnifiedHistory({projectRoot:root,runtimeRoot:runtime,now:()=>new Date(time)});
    assert.throws(()=>loader('2026-12-04T15:00:00+08:00').get('000001'),/闭合/);
    assert.equal(loader('2026-12-04T17:00:00+08:00').get('000001').symbols[0].day.length,2);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('published fingerprints pin the approved immutable version while a newer incomplete overlay waits',()=>{
  const root=mkdtempSync(join(tmpdir(),'daily-published-pin-'));
  try{
    mkdirSync(join(root,'daily-updates/overlays'),{recursive:true});mkdirSync(join(root,'unified-history'));
    const original=JSON.stringify(base()),baseHash=sha(original);writeFileSync(join(root,'unified-history/000001.json'),original);
    const payload=JSON.stringify({...delta(),base_sha256:baseHash,run_id:'approved'}),digest=sha(payload),file=join(root,`daily-updates/overlays/000001.${digest}.json`);writeFileSync(file,payload);
    writeFileSync(join(root,'daily-updates/index.json'),JSON.stringify({schema:'mquant.daily-update-index.v1',codes:{'000001':{file:'../unapproved',sha256:'0'.repeat(64)}}}));
    assert.equal(readDailyUpdate(root,'000001',base(),{fingerprint:{base:baseHash,overlay:null}}).count,1);
    assert.equal(readDailyUpdate(root,'000001',base(),{fingerprint:{base:baseHash,overlay:digest}}).daily_update.run_id,'approved');
    assert.throws(()=>readDailyUpdate(root,'000001',base()),/路径/);
    writeFileSync(file,payload+' ');assert.throws(()=>readDailyUpdate(root,'000001',base(),{fingerprint:{base:baseHash,overlay:digest}}),/SHA/);
    assert.throws(()=>readDailyUpdate(root,'000001',base(),{fingerprint:{base:baseHash,overlay:'../bad'}}),/指纹无效/);
    writeFileSync(join(root,'unified-history/000001.json'),original+' ');assert.throws(()=>readDailyUpdate(root,'000001',base(),{fingerprint:{base:baseHash,overlay:null}}),/指纹不一致/);
  }finally{rmSync(root,{recursive:true,force:true});}
});


test('published acquisition records join the simulation feed even outside the old quote pool',()=>{
  const root=mkdtempSync(join(tmpdir(),'paper-published-')),runtime=join(root,'outputs/live-market-data');
  const save=(relative,value)=>{const path=join(root,relative);mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,JSON.stringify(value));};
  try{
    save('platform/quant-factor-platform/config/stock-library.json',{version:1,stocks:[{code:'000001',name:'old pool',daily:true},{code:'000002',name:'new collection',daily:false,quote:false}]});
    save('outputs/live-market-data/calendar.json',{dates:['2026-12-03','2026-12-04','2026-12-07']});
    const receipts={};for(const code of ['000001','000002']){const value={...base(),code,name:code},bytes=JSON.stringify(value);save('outputs/live-market-data/unified-history/'+code+'.json',value);receipts[code]={run_id:'published-run',checked_through:'2026-12-04',checked_at:'2026-12-05T18:00:00+08:00',fingerprint:{base:sha(bytes),overlay:null},reused:true};}
    save('outputs/live-market-data/daily-updates/index.json',{schema:'mquant.daily-update-index.v1',codes:{}});
    const publication={schema:'mquant.paper-daily-records.v1',last_run:'published-run',updated_at:'2026-12-05T18:00:00+08:00',target:'2026-12-04',last_codes:['000001','000002'],codes:receipts};
    save('outputs/live-market-data/paper-market/daily-records.json',publication);
    const reader=createUnifiedHistory({projectRoot:root,runtimeRoot:runtime,now:()=>new Date('2026-12-05T18:01:00+08:00')}),feed=reader.get();
    assert.deepEqual(feed.symbols.map(s=>s.code),['000001','000002']);assert.equal(feed.meta.publication.stocks,2);
    assert.equal(feed.symbols[1].provenance.dailyCollection.runId,'published-run');assert.equal(feed.symbols[1].provenance.sourceTime,null);
    receipts['000002'].fingerprint.base='0'.repeat(64);save('outputs/live-market-data/paper-market/daily-records.json',publication);
    assert.throws(()=>reader.get('000002'),/指纹/);
  }finally{rmSync(root,{recursive:true,force:true});}
});


test('a published 500-stock pool keeps bounded batch loading and permits every stock beyond the first 100',()=>{
  const root=mkdtempSync(join(tmpdir(),'paper-pool500-')),runtime=join(root,'outputs/live-market-data');
  const save=(relative,value)=>{const path=join(root,relative);mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,JSON.stringify(value));};
  try{
    const stocks=Array.from({length:500},(_,i)=>({code:String(i+1).padStart(6,'0'),name:'pool-'+i,daily:false,quote:false})),codes={};
    for(const stock of stocks){const value={...base(),code:stock.code,name:stock.name};save('outputs/live-market-data/unified-history/'+stock.code+'.json',value);codes[stock.code]={run_id:'run500',checked_through:'2026-12-04',checked_at:'2026-12-06T20:00:00+08:00',rows:1,fingerprint:{base:sha(JSON.stringify(value)),overlay:null}};}
    save('platform/quant-factor-platform/config/stock-library.json',{version:1,stocks});
    save('outputs/live-market-data/calendar.json',{dates:['2026-12-03','2026-12-04','2026-12-07']});
    save('outputs/live-market-data/daily-updates/index.json',{schema:'mquant.daily-update-index.v1',codes:{}});
    save('outputs/live-market-data/paper-market/daily-records.json',{schema:'mquant.paper-daily-records.v1',last_run:'run500',updated_at:'2026-12-06T20:00:00+08:00',target:'2026-12-04',last_codes:stocks.map(s=>s.code),codes});
    const reader=createUnifiedHistory({projectRoot:root,runtimeRoot:runtime,now:()=>new Date('2026-12-06T21:00:00+08:00')});
    const batch=reader.get();assert.equal(batch.meta.publication.stocks,500);assert.equal(batch.meta.available,100);assert.equal(batch.symbols.length,100);
    for(const code of ['000101','000250','000500']){const feed=reader.get(code);assert.equal(feed.symbols[0].code,code);assert.equal(feed.symbols[0].provenance.dailyCollection.runId,'run500');assert.equal(feed.meta.unavailable.length,0);}
  }finally{rmSync(root,{recursive:true,force:true});}
});
