import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaperMarket } from '../paper-market.mjs';

const parseCsv = t => { const [h, ...rows] = t.trim().split(/\r?\n/); return rows.map(r => Object.fromEntries(h.split(',').map((k,i) => [k,r.split(',')[i]]))); };
function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'mquant-paper-'));
  const write = (path, value) => { const p = join(root, path); mkdirSync(join(p, '..'), {recursive:true}); writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value)); };
  const cfg = 'platform/quant-factor-platform/config/', out = 'outputs/live-market-data/';
  const received = '2026-12-01T16:00:00+08:00';
  write(cfg + 'source-catalog.json', {revision:1,tdx_codes:['000001']});
  write(cfg + 'stock-library.json', {version:3,stocks:[{code:'000001',name:'测试股票',daily:true,quote:true}]});
  const q = {code:'000001',source:'tdx.local.quote',adjust:'none',last:10,open:9,high:11,low:8,previous_close:9,volume_raw:12,amount_raw:1.2,volume_unit:'lot',volume_per_lot:100,amount_unit:'ten_thousand_yuan',book_depth:1,bids:[{price:9.99,volume_raw:5}],asks:[],source_date:'2026-12-01',source_time:null,received_at:received};
  const b = {date:'2026-12-01',open:9,high:11,low:8,close:10,volume_shares:1200,amount_yuan:12000};
  const tq = {schema:'tdx-observation.v1',transport:'tq_local_http',source_revision:1,pool_version:3,stocks:[{code:'000001'}],quotes:[q],daily:[{code:'000001',source:'tdx.local.daily',adjust:'none',rows:[b],reported_count:5}]};
  const net = {data:{...q,source:'sina.quote',volume_shares:1200,amount_yuan:12000,source_time:'2026-12-01T15:00:00+08:00',bids:[{price:9.99,shares:500}],asks:[]},received_at:received};
  const min = {data:{code:'000001',source:'sina.minute',adjust:'none',rows:[{...b,time:'2026-12-01T09:31:00+08:00',closure_verified:false}]},received_at:received};
  write(out+'tdx-local/latest.json', tq); write(out+'intraday-trial/quote-lane/quote-cache/sina-000001.json',net); write(out+'intraday-trial/minute-cache/000001.json',min);
  write(out+'cache/000001.json',{source:'sina.daily.qfq',adjust:'qfq',as_of:'2026-12-01'});
  write(out+'cache/000001.csv','date,code,name,open,close,high,low,volume,amount,source,adjust\n2026-11-30,000001,test,8,9,10,7,10,9000,sina.daily.qfq,qfq\n2026-12-01,000001,test,9,10,11,8,12,12000,sina.daily.qfq,qfq\n');
  const adapter = createPaperMarket({projectRoot:root,parseCsv,now:()=>new Date('2026-12-01T18:00:00+08:00')});
  try { return run({adapter,write,out,cfg,tq,q,b,net,min,root}); } finally { rmSync(root,{recursive:true,force:true}); }
}
test('TDX keeps one real daily bar, converts lots/yuan and leaves unknown book units and source clock unknown',()=>fixture(({adapter})=>{
  const r=adapter.get('tdx'), s=r.symbols[0];
  assert.equal(s.day.length,1); assert.equal(s.min.length,0); assert.equal(s.quote.volume,12); assert.equal(s.quote.amount,12000); assert.equal(s.day[0].v,12);
  assert.deepEqual(s.depth.bids,[[9.99,null]]); assert.equal(s.provenance.sourceTime,null); assert.equal(s.provenance.ageSeconds,null); assert.equal(r.meta.executionAllowed,false);
}));
test('network mode preserves provider minute OHLC and isolates adjusted daily history',()=>fixture(({adapter})=>{
  const s=adapter.get('network').symbols[0]; assert.deepEqual(s.day,[]); assert.equal(s.min[0].o,9); assert.equal(s.min[0].h,11); assert.equal(s.min[0].l,8); assert.equal(s.min[0].c,10); assert.equal(s.min[0].v,12); assert.equal(s.min[0].closureVerified,false); assert.deepEqual(s.depth.bids,[[9.99,5]]);
}));
test('history is adjusted historical close, no live depth or minutes',()=>fixture(({adapter})=>{
  const s=adapter.get('history').symbols[0]; assert.equal(s.day.length,2); assert.equal(s.prevClose,9); assert.equal(s.provenance.quote,'historical.close'); assert.equal(s.provenance.adjust,'qfq'); assert.deepEqual(s.depth.bids,[]); assert.deepEqual(s.min,[]);
}));
for (const field of ['source_revision','pool_version']) test('TDX refuses obsolete '+field,()=>fixture(({adapter,tq,write,out})=>{
  tq[field]++; write(out+'tdx-local/latest.json',tq); assert.throws(()=>adapter.get('tdx'),/版本/);
}));
for (const field of ['code','source','volume_unit','amount_unit','source_date']) test('bad TDX '+field+' cannot become usable data',()=>fixture(({adapter,tq,write,out})=>{
  tq.quotes[0][field]='bad';write(out+'tdx-local/latest.json',tq);assert.throws(()=>adapter.get('tdx'),/没有可用/);
}));
test('invalid OHLC is rejected rather than repaired',()=>fixture(({adapter,tq,write,out})=>{
  tq.daily[0].rows[0].high=8;write(out+'tdx-local/latest.json',tq);assert.throws(()=>adapter.get('tdx'),/OHLC/);
}));
test('partial symbol failures are explicit and do not hide the remaining good quote',()=>fixture(({adapter,write,cfg,tq,out})=>{
  write(cfg+'source-catalog.json',{revision:1,tdx_codes:['000001','600519']});write(cfg+'stock-library.json',{version:3,stocks:[{code:'000001',name:'test'},{code:'600519',name:'missing'}]});tq.stocks.push({code:'600519'});write(out+'tdx-local/latest.json',tq);
  const r=adapter.get();assert.equal(r.meta.available,1);assert.equal(r.meta.requested,2);assert.equal(r.meta.unavailable[0].code,'600519');
}));
test('minute source mismatch or date mismatch keeps quote but exposes absent minute data',()=>fixture(({adapter,min,write,out})=>{
  min.data.rows[0].time='2026-11-30T09:31:00+08:00'; write(out+'intraday-trial/minute-cache/000001.json',min);
  const r=adapter.get('network');assert.equal(r.symbols[0].min.length,0);assert.match(r.meta.warnings.join(' '),/日期/);
  min.data.source='eastmoney.minute';write(out+'intraday-trial/minute-cache/000001.json',min);assert.match(adapter.get('network').meta.warnings.join(' '),/来源/);
}));
test('duplicate identical minutes collapse, conflicts fail, out of order minutes sort without resampling',()=>fixture(({adapter,min,write,out})=>{
  const a=min.data.rows[0];min.data.rows=[{...a,time:'2026-12-01T09:33:00+08:00'},a,{...a}];write(out+'intraday-trial/minute-cache/000001.json',min);
  let r=adapter.get('network');assert.equal(r.symbols[0].min.length,2);assert.equal(r.symbols[0].provenance.gapCount,1);assert.match(r.symbols[0].min[0].t,/09:31/);
  min.data.rows.push({...a,close:9.5});write(out+'intraday-trial/minute-cache/000001.json',min);r=adapter.get('network');assert.equal(r.symbols[0].min.length,0);assert.match(r.meta.warnings.join(' '),/冲突/);
}));
test('history cannot mix source/adjustment/security or claim a later as-of date',()=>fixture(({adapter,write,out})=>{
  write(out+'cache/000001.json',{source:'sina.daily.qfq',adjust:'none',as_of:'2026-12-01'});assert.throws(()=>adapter.get('history'),/口径/);
  write(out+'cache/000001.json',{source:'sina.daily.qfq',adjust:'qfq',as_of:'2026-12-02'});assert.throws(()=>adapter.get('history'),/日期/);
}));
test('adapter is read only and rejects arbitrary source paths',()=>fixture(({adapter,root,out})=>{
  const path=join(root,out+'tdx-local/latest.json'), before=readFileSync(path,'utf8');adapter.get();adapter.get('network');adapter.get('history');assert.equal(readFileSync(path,'utf8'),before);assert.throws(()=>adapter.get('../../other'),/不支持/);
}));

function historyFixture(f, action) {
  const {write,cfg,out,b}=f;
  write(cfg+'stock-library.json',{version:3,stocks:[{code:'000001',name:'test',daily:true}]});
  const report={schema:'tdx-history.v1',source:'tdx.local.daily',adjust:'none',request_id:'history',run_id:'run1',pool_version:3,stocks:[{code:'000001'}],state:'synced',results:[{code:'000001',state:'synced'}]};
  const saved={schema:'tdx-daily-cache.v1',code:'000001',source:'tdx.local.daily',adjust:'none',pool_version:3,run_id:'run1',count:2,as_of:'2026-12-01',received_at:'2026-12-01T16:00:00+08:00',rows:[{...b,date:'2026-11-30'},{...b}]};
  const persist=()=>{write(out+'tdx-history/latest.json',report);write(out+'tdx-history/cache/000001.json',saved);};persist();return action({...f,report,saved,persist});
}
test('TDX daily history feeds the current daily pool with separate unadjusted historical-close quotes',()=>fixture(f=>historyFixture(f,({adapter})=>{
  const r=adapter.get('tdx-history'),s=r.symbols[0];assert.equal(r.meta.available,1);assert.equal(s.day.length,2);assert.equal(s.provenance.adjust,'none');assert.equal(s.provenance.quote,'historical.close');assert.equal(s.provenance.sourceTime,null);assert.equal(s.min.length,0);assert.equal(r.meta.executionAllowed,false);assert.equal(s.day[0].v,12);
})));

test('a quote-only pool version change preserves proven unchanged TDX daily caches without inventing a fresh sync',()=>fixture(f=>historyFixture(f,({adapter,write,cfg,out})=>{
  const prior={id:'same-library',version:3,stocks:[{code:'000001',name:'test',daily:true,quote:true}]};
  write(out+'stock-library-history/3.json',prior);write(cfg+'stock-library.json',{...prior,version:4,stocks:[...prior.stocks,{code:'600000',name:'new quote',daily:false,quote:true}]});
  const result=adapter.get('tdx-history');assert.equal(result.meta.poolVersion,4);assert.equal(result.meta.cachePoolVersion,3);assert.equal(result.meta.reusedUnchangedDailyPool,true);assert.equal(result.symbols[0].provenance.sourceDate,'2026-12-01');
  write(cfg+'stock-library.json',{...prior,version:4,stocks:[{...prior.stocks[0],name:'changed'}]});assert.throws(()=>adapter.get('tdx-history'),/版本/);
})));
test('TDX history rejects stale pool or stale run instead of presenting an old cache as newly synced',()=>fixture(f=>historyFixture(f,({adapter,saved,report,persist})=>{
  saved.run_id='old';persist();assert.throws(()=>adapter.get('tdx-history'),/尚无可用/);saved.run_id='run1';report.pool_version=2;persist();assert.throws(()=>adapter.get('tdx-history'),/版本/);
})));
test('failed history results cannot silently reuse previous successful history',()=>fixture(f=>historyFixture(f,({adapter,report,persist})=>{
  report.results[0]={code:'000001',state:'failed',reason:'timeout'};persist();assert.throws(()=>adapter.get('tdx-history'),/尚无可用/);
})));
test('TDX history rejects invalid OHLC and nonmatching declared row counts',()=>fixture(f=>historyFixture(f,({adapter,saved,persist})=>{
  saved.rows[0].high=1;persist();assert.throws(()=>adapter.get('tdx-history'),/尚无可用/);saved.rows[0].high=11;saved.count=99;persist();assert.throws(()=>adapter.get('tdx-history'),/尚无可用/);
})));
