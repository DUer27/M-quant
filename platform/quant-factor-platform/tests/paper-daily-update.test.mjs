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
