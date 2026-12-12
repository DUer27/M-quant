import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaperMarket } from '../paper-market.mjs';

const parseCsv = t => { const [h, ...rows] = t.trim().split(/\r?\n/); return rows.map(r => Object.fromEntries(h.split(',').map((k,i) => [k,r.split(',')[i]]))); };
function fixture(run, current='2026-12-01T18:00:00+08:00') {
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
  const adapter = createPaperMarket({projectRoot:root,parseCsv,now:()=>new Date(current)});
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

test('same-provider today observation fills missing network minutes without writing collector data',()=>fixture(({adapter,min,write,out})=>{
  const row={...min.data.rows[0],time:'2026-12-01T09:32:00+08:00'};
  write(out+'providers/paper-intraday/sina/000001.json',{schema:'paper.intraday-observation.v1',code:'000001',provider:'sina',source:'sina.minute',adjust:'none',receivedAt:'2026-12-01T16:00:00+08:00',sourceTime:row.time,rows:[row]});
  const result=adapter.get('network');assert.equal(result.symbols[0].min[0].t,'2026-12-01 09:32');assert.equal(result.symbols[0].provenance.minute,'sina.minute');assert.equal(result.symbols[0].provenance.strategyEligible,false);
  write(out+'providers/paper-intraday/sina/000001.json',{schema:'paper.intraday-observation.v1',code:'000001',provider:'eastmoney',source:'eastmoney.minute',adjust:'none',receivedAt:'2026-12-01T16:00:00+08:00',sourceTime:row.time,rows:[row]});
  assert.equal(adapter.get('network').symbols[0].min[0].t,'2026-12-01 09:31');
}));
test('history is adjusted historical close, no live depth or minutes',()=>fixture(({adapter})=>{
  const s=adapter.get('history').symbols[0]; assert.equal(s.day.length,2); assert.equal(s.prevClose,9); assert.equal(s.provenance.quote,'historical.close'); assert.equal(s.provenance.adjust,'qfq'); assert.deepEqual(s.depth.bids,[]); assert.deepEqual(s.min,[]);
}));

test('saved after-hours supplement is visible through the real adapter and isolated from minute/quote totals',()=>fixture(({adapter,write,out})=>{
  write(out+'after-hours/2026/000001.json',{schema:'mquant.after-hours.v1',code:'000001',year:2026,status:'ok',source:'sina.KC_MarketDataService.getKLineData',adjust:'none',volume_unit:'shares',amount_unit:'yuan',as_of:'2026-12-01',received_at:'2026-12-01T17:00:00+08:00',rows:[{date:'2026-12-01',volume_shares:300,amount_yuan:3000,unadjusted_close:10}]});
  const history=adapter.get('history').symbols[0],tdx=adapter.get('tdx').symbols[0],network=adapter.get('network').symbols[0];
  assert.equal(history.day.at(-1).afterHoursVolume,3);assert.equal(tdx.day[0].afterHoursAmount,3000);
  assert.equal(tdx.day[0].amount,12000);assert.equal(tdx.quote.amount,12000);assert.equal(network.min[0].afterHoursAmount,undefined);
  assert.equal(history.provenance.afterHoursSource,'sina.KC_MarketDataService.getKLineData');
}));

test('full-market picker searches the expanded listed-security library without loading every chart series',()=>fixture(({adapter,write,cfg,root})=>{
  const lib=JSON.parse(readFileSync(join(root,cfg,'stock-library.json'),'utf8'));lib.stocks.push({code:'688001',name:'科创样本',daily:false,quote:false,minute:false,audit:false,priority:1},{code:'920001',name:'北交样本',daily:false,quote:false,minute:false,audit:false,priority:1});write(cfg+'stock-library.json',lib);
  const page=adapter.dailyUniverse({query:'北交样本'});assert.equal(page.total,1);assert.equal(page.records[0].code,'920001');
  assert.equal(page.records[0].hasLocalHistory,false);
  assert.equal(adapter.dailyUniverse({query:'',offset:1,limit:1}).records.length,1);
  assert.throws(()=>adapter.dailyUniverse({offset:-1}),/分页参数/);
}));

test('five-year simulation loads every cached daily bar for one selected stock on demand',()=>fixture(({adapter,write,root,cfg})=>{
  const lib=JSON.parse(readFileSync(join(root,cfg,'stock-library.json'),'utf8'));lib.stocks[0].listed_date='2010-01-01';lib.stocks[0].listingDate='2010-01-01';lib.stocks.push({code:'600519',name:'无缓存样本'});write(cfg+'stock-library.json',lib);
  write('outputs/sources/akshare/raw/a_share_daily/000001.csv',[
    'date,code,open,close,high,low,volume,amount,security,source,adjust,name',
    '2021-12-07,000001,8,8,8,8,100,80000,000001.XSHE,test,qfq,测试股票',
    '2021-12-08,000001,9,10,11,8,1200,120000,000001.XSHE,test,qfq,测试股票',
    '2022-01-04,000001,10,11,12,9,1300,140000,000001.XSHE,test,qfq,测试股票',
    '2026-12-03,000001,11,12,13,10,1400,160000,000001.XSHE,test,qfq,测试股票'
  ].join('\n')+'\n');
  const result=adapter.get('a-share-daily',{code:'000001'}),stock=result.symbols[0];
  assert.equal(result.meta.requested,2);assert.equal(result.meta.available,1);assert.equal(stock.day.length,4);
  assert.equal(stock.day[0].d,'2021-12-07');assert.equal(stock.day[0].v,100);assert.equal(stock.day.at(-1).d,'2026-12-03');
  assert.equal(stock.provenance.adjust,'qfq');assert.equal(stock.provenance.historyComplete,true);assert.equal(stock.provenance.strategyEligible,false);
  assert.throws(()=>adapter.get('a-share-daily',{code:'../secret'}),/6位/);
  assert.throws(()=>adapter.get('a-share-daily',{code:'600519'}),/本地日线|尚无/);
}, '2026-12-04T18:00:00+08:00'));

test('five-year simulation returns more than the prior 250-bar cache and marks local availability',()=>fixture(({adapter,write,cfg,root})=>{
  const lib=JSON.parse(readFileSync(join(root,cfg,'stock-library.json'),'utf8'));lib.stocks[0].listed_date='2010-01-01';write(cfg+'stock-library.json',lib);
  const rows=['date,code,open,close,high,low,volume,amount,adjust'];
  const date=new Date('2021-12-04T00:00:00Z');
  while(date<=new Date('2026-12-04T00:00:00Z')){
    const weekday=date.getUTCDay();
    if(weekday!==0&&weekday!==6){const d=date.toISOString().slice(0,10);rows.push(d+',000001,10,10,10,10,1000,10000,qfq');}
    date.setUTCDate(date.getUTCDate()+1);
  }
  write('outputs/sources/akshare/raw/a_share_daily/000001.csv',rows.join('\n')+'\n');
  const result=adapter.get('a-share-daily',{code:'000001'}),bars=result.symbols[0].day;
  assert.ok(bars.length>1200);assert.ok(bars.length<1400);assert.equal(bars[0].d,'2021-12-06');assert.equal(bars.at(-1).d,'2026-12-04');
  assert.equal(result.meta.coverage.history.complete,true);assert.equal(result.meta.coverage.history.latestBarMayBeIncomplete,true);
  assert.equal(adapter.dailyUniverse({query:'000001'}).records[0].hasLocalHistory,true);
}, '2026-12-04T18:00:00+08:00'));

test('five-year history treats blank optional fields as unknown and merges only matching same-basis archives',()=>fixture(({adapter,write})=>{
  const folder='outputs/live-market-data/history-archive/daily/';
  write(folder+'sina-none/000001.csv',[
    'date,code,name,open,high,low,close,volume,amount,turnover,source,adjust,volume_unit',
    '2021-12-06,000001,测试股票,8,9,8,8.5,1000,,,sina.history.raw,none,shares',
    '2021-12-07,000001,测试股票,8.5,10,8.4,9.5,1200,,,sina.history.raw,none,shares'
  ].join('\n')+'\n');
  write(folder+'tencent-none/000001.csv',[
    'date,code,name,open,high,low,close,volume,amount,turnover,source,adjust,volume_unit',
    '2021-12-07,000001,测试股票,8.5,10,8.4,9.5,12,95000,1.2,tencent.history.raw,none,hands',
    '2022-01-04,000001,测试股票,9.5,12,9,11,13,140000,1.3,tencent.history.raw,none,hands'
  ].join('\n')+'\n');
  const result=adapter.get('a-share-daily',{code:'000001'}),stock=result.symbols[0];
  assert.equal(stock.day.length,3);assert.equal(stock.day[0].v,10);assert.equal(stock.day[1].v,12);assert.equal(stock.day.at(-1).d,'2022-01-04');
  assert.equal(stock.day[0].amount,null);assert.equal(stock.day[0].turnoverRate,undefined);assert.equal(stock.day[1].amount,95000);assert.equal(stock.day[1].turnoverRate,1.2);
  assert.equal(stock.provenance.adjust,'none');assert.equal(stock.provenance.daily,'local.daily.verified-merge');
  assert.deepEqual(stock.provenance.historySources,['sina.history.raw','tencent.history.raw']);
  assert.match(result.meta.warnings.join(' '),/异口径行情保持隔离/);
}));

test('five-year history never joins adjusted and unadjusted daily bars',()=>fixture(({adapter,write})=>{
  write('outputs/sources/akshare/raw/a_share_daily/000001.csv',[
    'date,code,open,high,low,close,volume,amount,source,adjust',
    '2022-01-04,000001,9,12,9,11,1300,140000,test,qfq',
    '2022-01-05,000001,11,13,10,12,1400,160000,test,qfq',
    '2022-01-06,000001,12,14,11,13,1500,170000,test,qfq'
  ].join('\n')+'\n');
  write('outputs/live-market-data/history-archive/daily/sina-none/000001.csv',[
    'date,code,open,high,low,close,volume,amount,source,adjust,volume_unit',
    '2021-12-06,000001,8,9,8,8.5,1000,,sina.history.raw,none,shares',
    '2021-12-07,000001,8.5,10,8.4,9.5,1200,,sina.history.raw,none,shares'
  ].join('\n')+'\n');
  const result=adapter.get('a-share-daily',{code:'000001'}),stock=result.symbols[0];
  assert.equal(stock.provenance.adjust,'qfq');assert.equal(stock.day.length,3);assert.equal(stock.day[0].d,'2022-01-04');
  assert.deepEqual(stock.provenance.historySources,['test']);
}));

test('fresh complete 2026 data wins over a longer archive frozen in August, without joining adjustment bases',()=>fixture(({adapter,write})=>{
  const header='date,code,open,high,low,close,volume,amount,source,adjust,volume_unit';
  const oldDays=Array.from({length:40},(_,i)=>new Date(Date.UTC(2025,0,1+i)).toISOString().slice(0,10));
  const newDays=Array.from({length:25},(_,i)=>new Date(Date.UTC(2026,0,1+i)).toISOString().slice(0,10));
  write('outputs/sources/akshare/raw/a_share_daily/000001.csv',[header,...oldDays.map(d=>d+',000001,5,6,4,5,100,50000,old.qfq,qfq,hands'),
    '2026-08-31,000001,5,6,4,5,100,50000,old.qfq,qfq,hands'].join('\n')+'\n');
  write('outputs/live-market-data/history-archive/daily/tencent-none/000001.csv',[header,...newDays.map(d=>d+',000001,10,11,9,10,10000,100000,tencent.history.raw,none,shares'),
    '2026-12-04,000001,11,12,10,11,10000,110000,tencent.history.raw,none,shares'].join('\n')+'\n');
  const result=adapter.get('a-share-daily',{code:'000001'}),stock=result.symbols[0];
  assert.equal(stock.provenance.adjust,'none');assert.equal(stock.day.at(-1).d,'2026-12-04');
  assert.equal(stock.day.length,26);assert.equal(stock.day[0].c,10);assert.equal(stock.provenance.historyComplete,false);
},'2026-12-05T12:00:00+08:00'));

test('five-year history skips same-basis providers when overlapping OHLCV disagrees',()=>fixture(({adapter,write})=>{
  const folder='outputs/live-market-data/history-archive/daily/';
  write(folder+'sina-none/000001.csv',[
    'date,code,open,high,low,close,volume,amount,source,adjust,volume_unit',
    '2021-12-06,000001,8,9,8,8.5,1000,,sina.history.raw,none,shares',
    '2021-12-07,000001,8.5,10,8.4,9.5,1200,,sina.history.raw,none,shares'
  ].join('\n')+'\n');
  write(folder+'tencent-none/000001.csv',[
    'date,code,open,high,low,close,volume,amount,source,adjust,volume_unit',
    '2021-12-06,000001,8,9,8,8.5,10,80000,tencent.history.raw,none,hands',
    '2021-12-07,000001,8.5,10,8.4,9.6,12,95000,tencent.history.raw,none,hands',
    '2022-01-04,000001,9.6,12,9.5,11,13,140000,tencent.history.raw,none,hands'
  ].join('\n')+'\n');
  const result=adapter.get('a-share-daily',{code:'000001'}),stock=result.symbols[0];
  assert.equal(stock.day.length,3);assert.deepEqual(stock.provenance.historySources,['tencent.history.raw']);
  assert.match(result.meta.warnings.join(' '),/重叠OHLCV不一致，未合并 sina.history.raw/);
}));

test('five-year history follows the existing daily auto-refresh cache without mixing changed adjustment bases',()=>fixture(({adapter,write})=>{
  write('outputs/sources/akshare/raw/a_share_daily/000001.csv',[
    'date,code,open,high,low,close,volume,amount,source,adjust',
    '2022-01-04,000001,9,12,9,11,1300,140000,akshare.stock_zh_a_hist,qfq',
    '2022-01-05,000001,11,13,10,12,1400,160000,akshare.stock_zh_a_hist,qfq'
  ].join('\n')+'\n');
  write('outputs/live-market-data/cache/000001.csv',[
    'date,code,name,open,close,high,low,volume,amount,amplitude,change_pct,change_amount,turnover,security,source,adjust',
    '2022-01-04,000001,测试股票,9.1,11.1,12.1,9.1,1300,140000,,,,1.2,000001.XSHE,sina.daily.qfq,qfq',
    '2022-01-05,000001,测试股票,11.1,12.1,13.1,10.1,1400,160000,,,,1.3,000001.XSHE,sina.daily.qfq,qfq',
    '2022-01-06,000001,测试股票,12.1,13.1,14.1,11.1,1500,170000,,,,1.4,000001.XSHE,sina.daily.qfq,qfq'
  ].join('\n')+'\n');
  const result=adapter.get('a-share-daily',{code:'000001'}),stock=result.symbols[0];
  assert.equal(stock.day.length,3);assert.equal(stock.day.at(-1).d,'2022-01-06');assert.equal(stock.day[0].c,11.1);
  assert.equal(stock.provenance.daily,'sina.daily.qfq');assert.deepEqual(stock.provenance.historySources,['sina.daily.qfq']);
  assert.match(result.meta.warnings.join(' '),/重叠OHLCV不一致，未合并 akshare.stock_zh_a_hist/);
}));

test('2026 full-library cache supplies missing history and fills amount/turnover across adjustment bases by matching volume',()=>fixture(({adapter,write,cfg,root})=>{
  const lib=JSON.parse(readFileSync(join(root,cfg,'stock-library.json'),'utf8'));lib.stocks.push({code:'600519',name:'有2026本地缓存'});write(cfg+'stock-library.json',lib);
  write('outputs/sources/akshare/raw/a_share_daily/000001.csv',[
    'date,code,open,close,high,low,volume,amount,turnover,source,adjust',
    '2026-12-01,000001,9,9.5,10,8.5,10,,,akshare.stock_zh_a_hist_tx,qfq',
    '2026-12-02,000001,9.5,10,10.5,9,12,,,akshare.stock_zh_a_hist_tx,qfq',
    '2026-12-03,000001,10,10.5,11,9.5,15,,,akshare.stock_zh_a_hist_tx,qfq'
  ].join('\n')+'\n');
  write('outputs/live-market-data/paper-universe/2026-daily-raw/000001.csv',[
    'date,code,name,open,high,low,close,volume,volume_unit,amount,turnover_rate_pct,source,adjust',
    '2026-12-01,000001,测试股票,19,20,18,19.5,1000,shares,195000,1.1,tencent.ifzq.kline.raw,none',
    '2026-12-02,000001,测试股票,19.5,20.5,19,20,1200,shares,240000,1.2,tencent.ifzq.kline.raw,none',
    '2026-12-03,000001,测试股票,20,21,19.5,20.5,1500,shares,307500,1.3,tencent.ifzq.kline.raw,none'
  ].join('\n')+'\n');
  write('outputs/live-market-data/paper-universe/2026-daily-raw/600519.csv',[
    'date,code,name,open,high,low,close,volume,volume_unit,amount,turnover_rate_pct,source,adjust',
    '2026-12-02,600519,有2026本地缓存,1500,1510,1490,1505,1000,shares,150500000,0.8,tencent.ifzq.kline.raw,none',
    '2026-12-03,600519,有2026本地缓存,1505,1520,1500,1515,1200,shares,181800000,0.9,tencent.ifzq.kline.raw,none'
  ].join('\n')+'\n');
  const history=adapter.get('a-share-daily',{code:'000001'}),symbol=history.symbols[0];
  assert.equal(symbol.provenance.adjust,'qfq');assert.equal(symbol.day.length,3);assert.equal(symbol.day[1].c,10);
  assert.equal(symbol.day[0].amount,195000);assert.equal(symbol.day[1].turnoverRate,1.2);
  assert.deepEqual(symbol.provenance.historyFieldSources,['tencent.ifzq.kline.raw']);
  assert.match(history.meta.warnings.join(' '),/字段由本地来源按同日成交量匹配补充/);
  const noArchive=adapter.dailyUniverse({query:'600519'});assert.equal(noArchive.records[0].hasLocalHistory,true);
  const recent=adapter.get('a-share-daily',{code:'600519'}).symbols[0];assert.equal(recent.provenance.adjust,'none');
  assert.equal(recent.day[0].d,'2026-12-02');assert.equal(recent.day.length,2);
},'2026-12-04T18:00:00+08:00'));

test('legacy Tencent STAR history uses its native shares without changing other daily cache units',()=>fixture(({adapter,write,cfg})=>{
  write(cfg+'stock-library.json',{version:3,stocks:[{code:'688063',name:'科创历史样本'}]});
  write('outputs/sources/akshare/raw/a_share_daily/688063.csv',[
    'date,code,open,close,high,low,volume,amount,turnover,source,adjust',
    '2025-01-02,688063,40,39,41,38,3770951,148778100,1.54,akshare.stock_zh_a_hist_tx,qfq',
    '2025-01-03,688063,39,38,40,37,3708050,144074200,1.51,tencent.ifzq.fqkline,qfq'
  ].join('\n')+'\n');
  const s=adapter.get('a-share-daily',{code:'688063'}).symbols[0];
  assert.equal(s.day[0].v,37709.51);assert.equal(s.day[1].v,37080.5);assert.equal(s.day[0].turnoverRate,1.54);
}));

test('2026 A-share source indexes the whole library and displays saved daily and monthly chart data only',()=>fixture(({adapter,write,cfg,root})=>{
  const lib=JSON.parse(readFileSync(join(root,cfg,'stock-library.json'),'utf8'));lib.stocks.push({code:'600519',name:'无缓存但可搜索'});write(cfg+'stock-library.json',lib);
  const runtime='outputs/live-market-data/paper-universe/2026-daily-raw/';
  write(runtime+'000001.csv',[
    'date,code,name,open,high,low,close,volume,volume_unit,amount,turnover_rate_pct,source,adjust',
    '2026-01-05,000001,测试股票,10,11,9,10.5,100,hands,100000,1,tencent.ifzq.kline.raw,none',
    '2026-01-06,000001,测试股票,10.5,12,10,11,200,hands,220000,2,tencent.ifzq.kline.raw,none',
    '2026-12-02,000001,测试股票,11,12,10,11.5,300,hands,330000,3,tencent.ifzq.kline.raw,none',
    '2026-12-03,000001,测试股票,11.5,13,11,12,400,hands,480000,3.5,tencent.ifzq.kline.raw,none'
  ].join('\n')+'\n');
  write(runtime+'manifest.json',{schema:'paper.a-share-2026-universe.v1',end:'2026-12-03',stocks:[
    {code:'000001',dailyBars:4,months:2,completedMonths:1,firstDate:'2026-01-05',lastDate:'2026-12-03',state:'ready'},
    {code:'600519',dailyBars:0,months:0,completedMonths:0,state:'missing'}
  ]});
  write(runtime+'monthly/000001.json',{schema:'paper.a-share-2026-monthly.v1',code:'000001',name:'测试股票',adjust:'none',provider:'tencent',bars:[
    {month:'2026-01',d:'2026-01-05',o:10,h:12,l:9,c:11,v:3,amount:320000,turnoverRate:3,days:2,source:'tencent.ifzq.kline.raw'},
    {month:'2026-12',d:'2026-12-03',o:11,h:13,l:10,c:12,v:7,amount:810000,turnoverRate:6.5,days:2,source:'tencent.ifzq.kline.raw'}
  ]});
  const index=adapter.dailyUniverse({query:'600519'});assert.equal(index.total,1);assert.equal(index.records[0].hasLocalHistory,false);assert.equal(index.records[0].year2026.state,'missing');
  const result=adapter.get('a-share-2026',{code:'000001'}),symbol=result.symbols[0];
  assert.equal(result.meta.defaultTimeframe,'月');assert.equal(symbol.day.length,4);assert.equal(symbol.monthly.length,2);
  assert.equal(symbol.monthly[0].d,'2026-01-05');assert.equal(symbol.monthly[0].h,12);assert.equal(symbol.monthly[0].v,3);
  assert.equal(symbol.monthly[1].c,12);assert.equal(symbol.provenance.completedMonthlyBars,1);assert.equal(symbol.provenance.partialCurrentMonth,true);
  assert.deepEqual(symbol.provenance.dailyProviders,['tencent.ifzq.kline.raw']);assert.equal(symbol.provenance.strategyEligible,false);assert.equal(symbol.provenance.adjust,'none');assert.equal(symbol.provenance.daily,'mquant.a-share.2026.daily');
  assert.throws(()=>adapter.get('a-share-2026',{code:'600519'}),/无本机日线缓存|没有2026年/);
}, '2026-12-04T18:00:00+08:00'));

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


test('full-market picker exposes publication coverage and per-stock synchronization outside the working list',()=>fixture(({adapter,write,out,cfg})=>{
  const stocks=Array.from({length:500},(_,i)=>({code:String(i+1).padStart(6,'0'),name:'published-'+i,daily:false,quote:false}));
  write(cfg+'stock-library.json',{version:4,stocks});
  const codes=Object.fromEntries(stocks.map(s=>[s.code,{run_id:'run500',checked_through:'2026-12-04',rows:1212}]));
  write(out+'paper-market/daily-records.json',{schema:'mquant.paper-daily-records.v1',last_run:'run500',target:'2026-12-04',last_codes:stocks.map(s=>s.code),codes});
  const page=adapter.dailyUniverse({query:'000500',limit:24});assert.equal(page.publication.stocks,500);assert.equal(page.total,1);
  assert.equal(page.records[0].code,'000500');assert.equal(page.records[0].dailyCollection.runId,'run500');assert.equal(page.records[0].hasLocalHistory,true);
  assert.equal(page.records[0].dailyCollection.rows,1212);
}));
