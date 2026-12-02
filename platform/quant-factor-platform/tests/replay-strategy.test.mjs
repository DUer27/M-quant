import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {newReplay,replayOrder,replayFee,reserved,stepReplay,createPaperReplay,replayView} from '../paper-replay.mjs';
import {EXAMPLE_STRATEGY,configureReplayStrategy,evaluateReplayStrategy,strategySignal} from '../replay-strategy.mjs';
function symbol() {
  return {code:'000001',name:'fixture',provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:50},(_,i)=>{
    const c=i<24?10+i*.1:9.6-(i-24)*.01,prior=i===0?10:i<=24?10+(i-1)*.1:9.6-(i-25)*.01;
    return {d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:Number(prior.toFixed(2)),h:Number((Math.max(prior,c)+.1).toFixed(2)),l:Number((Math.min(prior,c)-.1).toFixed(2)),c:Number(c.toFixed(2)),v:100000,amount:100000000};
  })};
}
const create=()=>newReplay(symbol(),{today:'2026-12-01',startDate:'2026-10-21',id:'11111111-1111-4111-8111-111111111111'});
const enable=s=>configureReplayStrategy(s,{strategy_id:EXAMPLE_STRATEGY.id,enabled:true});
const evaluate=s=>evaluateReplayStrategy(s,{order:replayOrder,reserved,fee:replayFee});

test('strategy is opt-in and only a whitelisted version can run inside unadjusted historical replay',()=>{
  const s=create();assert.equal(s.strategy.enabled,false);assert.deepEqual(evaluate(s),s);
  for(const body of [{strategy_id:'eval-js',enabled:true},{strategy_id:EXAMPLE_STRATEGY.id,enabled:'true'}])assert.throws(()=>configureReplayStrategy(s,body));
  assert.throws(()=>enable({...s,mode:'live'}),/仅允许/);assert.throws(()=>enable({...s,adjust:'qfq'}),/仅允许/);
});
test('signal decision receives only visible closes; changing unseen future cannot change orders or logged inputs',()=>{
  const s=enable(create()),changed=structuredClone(s);for(let i=s.cursor+1;i<changed.bars.length;i++)changed.bars[i].c=999999;
  const a=evaluate(s),b=evaluate(changed);assert.deepEqual(a.strategy.logs,b.strategy.logs);assert.deepEqual(a.orders,b.orders);assert.equal(a.strategy.logs[0].visibleBars,s.cursor+1);assert.equal(a.strategy.logs[0].date,s.bars[s.cursor].d);
});
test('a buy signal passes through normal order reservation and stays within 20 percent equity including fees',()=>{
  const s=evaluate(enable(create())),log=s.strategy.logs[0],o=s.orders[0];assert.equal(log.signal,'BUY');assert.equal(log.status,'queued');assert.equal(s.trades.length,0);assert.equal(o.strategyId,EXAMPLE_STRATEGY.id);assert.equal(o.signalId,log.id);assert.ok(reserved(s).cash<=s.initialCash*.2);assert.ok(o.qty%100===0);assert.equal(o.price,s.bars[s.cursor].c);
});
test('repeated evaluation of same data day is idempotent, including after cancel/pause/re-enable',()=>{
  let s=evaluate(enable(create()));const first=structuredClone(s);s=evaluate(s);assert.deepEqual(s,first);
  s=configureReplayStrategy(s,{strategy_id:EXAMPLE_STRATEGY.id,enabled:false});assert.equal(s.orders[0].status,'已撤单');assert.equal(reserved(s).cash,0);
  s=evaluate(enable(s));assert.equal(s.orders.length,1);assert.equal(s.strategy.logs.length,1);
});
test('manual pending orders block strategy order creation; pause preserves manual reservations and existing holdings',()=>{
  let s=enable(create());s=replayOrder(s,{side:'buy',price:12,qty:100,id:'manual'});s=evaluate(s);assert.equal(s.orders.length,1);assert.equal(s.strategy.logs[0].status,'blocked');assert.match(s.strategy.logs[0].reason,/手工/);
  const held=reserved(s).cash;s=configureReplayStrategy(s,{strategy_id:EXAMPLE_STRATEGY.id,enabled:false});assert.equal(s.orders[0].status,'待成交');assert.equal(reserved(s).cash,held);
});
test('insufficient one-lot budget is recorded as blocked, never a negative-cash order',()=>{
  const s=enable(create());s.cash=1000;const next=evaluate(s);assert.equal(next.orders.length,0);assert.equal(next.strategy.logs[0].status,'blocked');assert.match(next.strategy.logs[0].reason,/预算/);assert.equal(next.cash,1000);
});
test('normal next-day execution carries signal and strategy identity into fills; current-day reevaluation cannot fill itself',()=>{
  let s=evaluate(enable(create()));const signalDate=s.strategy.logs[0].date;s=stepReplay(s);assert.equal(s.trades.length,1);assert.ok(s.trades[0].date>signalDate);assert.equal(s.trades[0].signalId,s.strategy.logs[0].id);assert.equal(replayView(s).strategy.logs[0].orderStatus,'已成交');assert.equal(replayView(s).strategy.logs[0].fillDate,s.trades[0].date);
});
test('expired limit is visible in trace, and holdings/market regime cause HOLD instead of duplicate buys',()=>{
  let s=evaluate(enable(create()));s.bars[s.cursor+1].o+=1;s=stepReplay(s);assert.equal(replayView(s).strategy.logs[0].orderStatus,'已失效');assert.equal(s.trades.length,0);
  s=evaluate(s);assert.equal(s.strategy.logs.length,2);
  const p=strategySignal({bars:create().bars.slice(0,21),positionQty:100});assert.equal(p.signal,'HOLD');
});
test('historical service connects configure, evaluate, step and risk without weakening optimistic revision checks',()=>{
  const root=mkdtempSync(join(tmpdir(),'replay-strategy-'));
  try{
    const api=createPaperReplay({projectRoot:root,market:{get:()=>({symbols:[symbol()]})},now:()=>new Date('2026-12-01T20:00:00+08:00')});
    let v=api.begin({source:'tdx-history',code:'000001',start_date:'2026-10-21'});
    assert.equal(v.strategy.enabled,false);
    const action=body=>v=api.action({...body,id:v.id,expected_revision:v.revision});
    action({action:'strategy-config',strategy_id:EXAMPLE_STRATEGY.id,enabled:true});assert.equal(v.orders.length,0);
    const stale={id:v.id,expected_revision:v.revision,action:'strategy-evaluate'};action({action:'step'});assert.equal(v.strategy.logs.length,1);assert.equal(v.trades.length,1);assert.throws(()=>api.action(stale),/状态已变化/);
    while(v.remaining>0)action({action:'step'});
    assert.ok(v.trades.some(t=>t.side==='buy'));assert.ok(v.trades.some(t=>t.side==='sell'));assert.ok(v.trades.every(t=>t.strategyId===EXAMPLE_STRATEGY.id));
    assert.equal(new Set(v.strategy.logs.map(l=>l.date)).size,v.strategy.logs.length);assert.equal(v.liveExecutionAllowed,false);assert.ok(v.cash>=0);
    const restarted=createPaperReplay({projectRoot:root,market:{get(){throw Error('must use pinned snapshot');}}});assert.equal(restarted.status().strategy.logs.length,v.strategy.logs.length);assert.equal(restarted.status().dataHash,v.dataHash);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('old sessions with no strategy stay manual until explicitly configured',()=>{
  const s=create();delete s.strategy;assert.deepEqual(evaluate(s),s);assert.equal(replayView(s).strategy.enabled,false);const configured=enable(s);assert.equal(configured.strategy.logs.length,0);
});
