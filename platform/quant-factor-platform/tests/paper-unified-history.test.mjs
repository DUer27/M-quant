import test from 'node:test';
import assert from 'node:assert/strict';
import {validateUnifiedHistory,aggregateUnifiedMonths,UNIFIED_PROVIDER,createUnifiedHistory} from '../paper-unified-history.mjs';
import {validateReplaySymbol} from '../paper-replay.mjs';
import {terminal} from './paper-terminal-harness.mjs';
import {createPaperReplay} from '../paper-replay.mjs';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const row=(d,extra={})=>({d,o:10,h:11,l:9,c:10,volume_shares:28639,amount:286390,turnoverRate:1.2,source:'test',...extra});
const saved=()=>({schema:'mquant.unified-history.v1',provider:UNIFIED_PROVIDER,code:'000001',adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:'2026-01-01',as_of:'2026-12-04',count:2,rows:[row('2026-01-05'),row('2026-01-06')]});

test('published securities outside the observation pool load after restart, and a changed fingerprint stays blocked',()=>{
  const root=mkdtempSync(join(tmpdir(),'published-history-')),runtime=join(root,'outputs/live-market-data');
  const write=(relative,data)=>{const file=join(root,relative);mkdirSync(join(file,'..'),{recursive:true});const text=JSON.stringify(data);writeFileSync(file,text);return createHash('sha256').update(text).digest('hex');};
  try{
    write('platform/quant-factor-platform/config/stock-library.json',{version:1,stocks:[{code:'000001',name:'未勾选样本',daily:false,quote:false}]});
    const base=write('outputs/live-market-data/unified-history/000001.json',saved());
    write('outputs/live-market-data/daily-updates/index.json',{schema:'mquant.daily-update-index.v1',codes:{}});
    const publication={schema:'mquant.paper-daily-records.v1',last_run:'published-run',target:'2026-12-04',last_codes:['000001'],codes:{'000001':{run_id:'published-run',checked_through:'2026-12-04',fingerprint:{base,overlay:null}}}};
    write('outputs/live-market-data/paper-market/daily-records.json',publication);
    const reader=createUnifiedHistory({projectRoot:root,runtimeRoot:runtime,now:()=>new Date('2026-12-05T12:00:00+08:00')});
    assert.equal(reader.get().symbols[0].code,'000001');assert.equal(reader.get().meta.publication.stocks,1);
    assert.equal(reader.get('000001').symbols[0].provenance.dailyCollection.runId,'published-run');
    publication.codes['000001'].fingerprint.base='0'.repeat(64);write('outputs/live-market-data/paper-market/daily-records.json',publication);
    assert.throws(()=>reader.get('000001'),/指纹不一致/);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('unified history converts shares once and refuses duplicate dates or wrong unit declarations',()=>{
  const data=saved();assert.equal(validateUnifiedHistory(data,'000001','2026-12-05')[0].v,286.39);
  data.rows[1].d=data.rows[0].d;assert.throws(()=>validateUnifiedHistory(data,'000001','2026-12-05'),/日期/);
  data.volume_unit='hands';assert.throws(()=>validateUnifiedHistory(data,'000001','2026-12-05'),/单位/);
});
test('months use precisely the same daily set and propagate missing extras',()=>{
  const bars=validateUnifiedHistory(saved(),'000001','2026-12-05');
  bars[0].afterHoursVolume=0;bars[0].afterHoursAmount=0;
  const monthly=aggregateUnifiedMonths(bars);assert.equal(monthly.length,1);assert.equal(monthly[0].v,572.78);
  assert.equal(monthly[0].amount,572780);assert.equal(monthly[0].afterHoursVolume,null);assert.equal(monthly[0].afterHoursAmount,null);
});
test('signed changes reach the first candle and monthly percentages use the period reference close',()=>{
  const data=saved();data.target_start='2023-01-01';data.rows[0]={...row('2023-01-03'),o:10,h:11,l:9,c:9,previous_close:10,change_amount:-1,change_pct:-10,amplitude_pct:20};
  data.rows[1]={...row('2023-01-04'),o:9,h:12,l:9,c:12,previous_close:9,change_amount:3,change_pct:100/3,amplitude_pct:100/3};
  const bars=validateUnifiedHistory(data,'000001','2026-12-05'),months=aggregateUnifiedMonths(bars);
  assert.equal(bars[0].changeAmount,-1);assert.equal(months[0].changeAmount,2);assert.ok(Math.abs(months[0].changePct-20)<1e-8);
  assert.equal(months[0].turnoverRate,2.4);assert.equal(months[0].amplitudePct,30);
  const t=terminal(),feed={meta:{mode:'a-share-unified',source:'test',available:1,requested:1},defaultSymbol:'000001',symbols:[{code:'000001',name:'test',prevClose:9,quote:{last:12,open:9,high:12,low:9,volume:286.39,amount:286390},day:bars,min:[],provenance:{daily:UNIFIED_PROVIDER,adjust:'none'}}]};
  assert.equal(t.load(feed),true);t.flush();t.run('showTip({clientX:300,clientY:100},0,100)');
  assert.match(t.nodes.get('tip').innerHTML,/-10\.00%/);assert.doesNotMatch(t.nodes.get('tip').innerHTML,/缺前收|NaN/);
});
test('fixed snapshots do not lose one share to floating point truncation',()=>{
  const dates=Array.from({length:25},(_,i)=>new Date(Date.UTC(2026,0,1+i)).toISOString().slice(0,10));
  const symbol={code:'000001',name:'测试',provenance:{daily:UNIFIED_PROVIDER,adjust:'none'},day:dates.map(d=>({d,o:10,h:11,l:9,c:10,v:286.39,amount:286390}))};
  assert.ok(validateReplaySymbol(symbol,'2026-02-01').every(b=>b.volumeShares===28639));
});
test('loaded unified stocks remain available for portfolio selection without duplicating codes',()=>{
  const t=terminal(),feed=code=>({meta:{mode:'a-share-unified',poolVersion:1,source:'全A合并历史',available:1,requested:5582,executionAllowed:false},defaultSymbol:code,watchlist:[code],ticker:[],symbols:[{code,name:code,prevClose:10,quote:{last:10,open:10,high:11,low:9,volume:286.39,amount:286390},day:[{d:'2026-01-05',o:10,h:11,l:9,c:10,v:286.39,amount:286390},{d:'2026-01-06',o:10,h:11,l:9,c:10,v:286.39,amount:286390}],min:[],depth:{asks:[],bids:[]},provenance:{adjust:'none',daily:UNIFIED_PROVIDER}}]});
  assert.equal(t.load(feed('000001')),true);t.context.incoming=feed('600519');
  assert.equal(t.run('start(retainUnifiedSymbols(incoming))'),true);
  assert.equal(t.run('market.size'),2);assert.equal(t.run('start(retainUnifiedSymbols(incoming))'),true);assert.equal(t.run('market.size'),2);
});

test('unified single and portfolio creation load exactly the requested securities and pin snapshots',()=>{
  const root=mkdtempSync(join(tmpdir(),'unified-replay-')),calls=[];
  try{
    const get=(source,{code}={})=>{calls.push(code);assert.equal(source,'a-share-unified');assert.ok(code);return {symbols:[{code,name:code,provenance:{daily:UNIFIED_PROVIDER,adjust:'none'},day:Array.from({length:40},(_,i)=>({d:new Date(Date.UTC(2026,0,i+1)).toISOString().slice(0,10),o:10,h:11,l:9,c:10,v:286.39,amount:286390}))}]};};
    const api=createPaperReplay({projectRoot:root,market:{get},now:()=>new Date('2026-12-05T12:00:00+08:00')});
    const single=api.begin({source:'a-share-unified',code:'000001'});assert.equal(single.sourceId,'a-share-unified');assert.deepEqual(calls,['000001']);
    const portfolio=api.begin({source:'a-share-unified',codes:['000001','600519'],expected_id:single.id,expected_revision:single.revision});
    assert.equal(portfolio.accountType,'portfolio');assert.equal(portfolio.integrity.ok,true);assert.equal(portfolio.sourceId,'a-share-unified');
    assert.deepEqual(calls,['000001','000001','600519']);assert.equal(api.accounts().accounts.length,2);
  }finally{rmSync(root,{recursive:true,force:true});}
});
