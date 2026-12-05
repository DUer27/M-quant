import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {newReplay,replayOrder,cancelReplay,stepReplay,replayView,reserved,replayFee,createPaperReplay,validateReplaySymbol} from '../paper-replay.mjs';
function symbol() {
  return {code:'000001',name:'fixture',provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:40},(_,i)=>({d:new Date(Date.UTC(2026,9,1+i)).toISOString().slice(0,10),o:10,h:11,l:9,c:10,v:100000,amount:100000000}))};
}
const create=()=>newReplay(symbol(),{today:'2026-12-01',startDate:'2026-10-21',id:'11111111-1111-4111-8111-111111111111',timestamp:'fixture'});
test('historical session pins bars and exposes only data through cursor, never next open/high/low',()=>{
  const s=create(),v=replayView(s);assert.equal(v.date,'2026-10-21');assert.equal(v.feed.symbols[0].day.length,21);assert.equal(v.feed.symbols[0].day.at(-1).d,v.date);assert.equal(v.liveExecutionAllowed,false);assert.equal(v.feed.meta.executionAllowed,false);assert.equal(v.bars,undefined);
});

test('replay labels its pinned date range without changing progress, accounting or revealing future prices',()=>{
  const state=create(),before=JSON.stringify(state),view=replayView(state),provenance=view.feed.symbols[0].provenance;
  assert.equal(provenance.snapshotStart,state.bars[0].d);assert.equal(provenance.snapshotEnd,state.bars.at(-1).d);
  assert.notEqual(provenance.sourceDate,provenance.snapshotEnd);assert.equal(view.feed.symbols[0].day.at(-1).d,view.date);
  assert.equal(JSON.stringify(state),before);
});
test('today is excluded, adjusted data/ST/non-stock/invalid bars and insufficient warmup cannot trade',()=>{
  const src=symbol();assert.equal(validateReplaySymbol(src,'2026-10-30').at(-1).d,'2026-10-29');
  for(const bad of [s=>s.provenance.adjust='qfq',s=>s.name='*ST fixture',s=>s.code='../../path',s=>s.day[0].h=1,s=>s.day[1].d=s.day[0].d,s=>s.day[0].o=NaN]){const v=symbol();bad(v);assert.throws(()=>newReplay(v,{today:'2026-12-01'}));}
  assert.throws(()=>newReplay(src,{today:'2026-12-01',startDate:'2026-10-05'}),/起始日/);
});
test('the isolated 2026 A-share source can seed a pinned unadjusted local paper replay',()=>{
  const src=symbol();src.provenance={daily:'mquant.a-share.2026.daily',adjust:'none'};
  const account=newReplay(src,{today:'2026-12-01',startDate:'2026-10-21',id:'22222222-2222-4222-8222-222222222222',timestamp:'fixture'});
  const view=replayView(account);
  assert.equal(view.sourceId,'a-share-2026');assert.equal(view.adjust,'none');assert.equal(view.liveExecutionAllowed,false);
  assert.equal(view.feed.symbols[0].day.at(-1).d,view.date);
});
test('submitting reserves cash, does not fill on current close, refuses double spending',()=>{
  const s=create(),o=replayOrder(s,{side:'buy',price:10,qty:90000,id:'one'});
  assert.equal(o.cash,s.cash);assert.equal(o.trades.length,0);assert.ok(reserved(o).cash>90000000);
  assert.throws(()=>replayOrder(o,{side:'buy',price:10,qty:20000}),/资金不足/);assert.equal(s.orders.length,0);
});
test('cancel releases reservation once; invalid limits, lots and side never mutate old state',()=>{
  const o=replayOrder(create(),{side:'buy',price:10,qty:100,id:'one'}),cancelled=cancelReplay(o,'one');assert.equal(reserved(cancelled).cash,0);assert.equal(cancelled.cash,o.cash);assert.throws(()=>cancelReplay(cancelled,'one'),/已结束/);
  for(const body of [{side:'buy',price:10,qty:99},{side:'buy',price:10.001,qty:100},{side:'x',price:10,qty:100},{side:'buy',price:20,qty:100}])assert.throws(()=>replayOrder(create(),body));
});
test('next observed open crossing fills at source open with fee components and immutable origin',()=>{
  let s=create();s.bars[s.cursor+1].o=990;s=replayOrder(s,{side:'buy',price:10,qty:100,id:'one'});const before=JSON.stringify(s),next=stepReplay(s);
  assert.equal(JSON.stringify(s),before);assert.equal(next.trades[0].price,990);assert.equal(next.trades[0].date,'2026-10-22');assert.equal(next.cash,100000000-99000-replayFee('buy',99000).total);assert.equal(next.position.qty,100);assert.equal(reserved(next).cash,0);
});
test('T+1 locks acquired shares on fill day, sell queues only for a later date',()=>{
  let s=stepReplay(replayOrder(create(),{side:'buy',price:10,qty:100}));let v=replayView(s);assert.equal(v.position.availableToday,0);assert.equal(v.position.nextDayOrderable,100);
  s=replayOrder(s,{side:'sell',price:10,qty:100,id:'sell'});assert.equal(s.trades.length,1);assert.equal(reserved(s).shares,100);assert.throws(()=>replayOrder(s,{side:'sell',price:10,qty:100}),/持仓不足/);
  s=stepReplay(s);assert.equal(s.position.qty,0);assert.equal(s.trades[0].side,'sell');assert.equal(s.trades[0].date,'2026-10-23');assert.ok(s.trades[0].fees.stamp>0);assert.equal(reserved(s).shares,0);
});
test('duplicate step cannot fill an order twice and unfilled limit expires rather than using day high/low',()=>{
  let s=replayOrder(create(),{side:'buy',price:9.5,qty:100});s=stepReplay(s);assert.equal(s.trades.length,0);assert.equal(s.orders[0].status,'已失效');assert.equal(reserved(s).cash,0);assert.equal(stepReplay(s).trades.length,0);
});
test('one-price, no-volume, abnormal-gap and daily-volume capacity cases fail conservatively',()=>{
  for(const mutate of [b=>{b.o=b.h=b.l=b.c=1000;},b=>b.volumeShares=0,b=>{b.o=1200;b.h=1300;},b=>b.volumeShares=100]) {
    let s=create();mutate(s.bars[s.cursor+1]);s=stepReplay(replayOrder(s,{side:'buy',price:11,qty:100}));assert.equal(s.trades.length,0);assert.equal(s.orders[0].status,'已失效');assert.equal(reserved(s).cash,0);
  }
});
test('FIFO orders share volume capacity and held shares are not oversold',()=>{
  let s=create();s.bars[s.cursor+1].volumeShares=10000;
  s=replayOrder(s,{side:'buy',price:10,qty:100,id:'first'});s=replayOrder(s,{side:'buy',price:10,qty:100,id:'second'});s=stepReplay(s);
  assert.equal(s.trades.length,1);assert.equal(s.trades[0].id,'first');assert.equal(s.orders.find(o=>o.id==='second').status,'已失效');
});
test('server state persists revision, rejects duplicated/stale commands and retains old sessions',()=>{
  const root=mkdtempSync(join(tmpdir(),'paper-replay-test-')),market={get:()=>({symbols:[symbol()]})};
  try{
    let api=createPaperReplay({projectRoot:root,market,now:()=>new Date('2026-12-01T20:00:00+08:00')});assert.equal(api.status().available,false);
    let v=api.begin({source:'tdx-history',code:'000001',start_date:'2026-10-21'}),body={id:v.id,expected_revision:v.revision,action:'order',side:'buy',price:10,qty:100};v=api.action(body);assert.throws(()=>api.action(body),/状态已变化/);
    api=createPaperReplay({projectRoot:root,market});assert.equal(api.status().reservedCash,v.reservedCash);
    v=api.action({id:v.id,expected_revision:v.revision,action:'step'});assert.equal(v.trades.length,1);
    const oldId=v.id;assert.throws(()=>api.begin({source:'tdx-history',code:'000001'}),/状态变化/);
    v=api.begin({source:'tdx-history',code:'000001',expected_id:v.id,expected_revision:v.revision});assert.notEqual(v.id,oldId);assert.equal(v.trades.length,0);assert.ok(readFileSync(join(root,'outputs/live-market-data/paper-replay',oldId+'.json')).length);assert.equal(readdirSync(join(root,'outputs/live-market-data/paper-replay')).length,3);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('current cache edits cannot alter pinned replay, and replay API never accepts caller-supplied prices for fills',()=>{
  const root=mkdtempSync(join(tmpdir(),'paper-replay-pin-'));const data=symbol();
  try{
    const api=createPaperReplay({projectRoot:root,market:{get:()=>({symbols:[data]})},now:()=>new Date('2026-12-01T20:00:00+08:00')});
    const v=api.begin({source:'tdx-history',code:'000001',start_date:'2026-10-21'}),hash=v.dataHash;data.day[21].o=999;
    assert.equal(api.status().dataHash,hash);assert.throws(()=>api.action({id:v.id,expected_revision:v.revision,action:'fill',price:.01}),/不支持/);assert.throws(()=>api.begin({source:'network',code:'000001'}),/通达信/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
