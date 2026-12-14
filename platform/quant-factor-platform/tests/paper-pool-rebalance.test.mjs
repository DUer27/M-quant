import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createPaperDesk,paperDeskRoot} from '../paper-desk.mjs';
import {newPaperExecution,paperHash,paperDay} from '../paper-execution.mjs';
import {makeBatch} from './paper-quote-fixtures.mjs';

function setup(t,namespace='strategy'){
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant-dyn-account-'));
  let clock=Date.parse('2026-12-02T05:40:00Z');
  const now=()=>new Date(clock);
  const desk=createPaperDesk({projectRoot,namespace,now,timers:false});
  const main=createPaperDesk({projectRoot,now,timers:false});
  t.after(()=>{desk.dispose();main.dispose();rmSync(projectRoot,{force:true,recursive:true});});
  const create={request_id:'init',account_name:'独立账户',initial_cash:100000,
    strategy_id:'daily',strategy_version:'v1',provider:'sina',source_kind:'platform'};
  const start=desk.beginDynamic(create);
  const root=paperDeskRoot(projectRoot,namespace);
  const file=join(root,'paper-desk',start.id+'.json');
  const signal=(code,id=randomUUID())=>{
    const date=paperDay(now());
    return {schema_version:'signal.v1',strategy_id:'daily',strategy_version:'v1',signal_id:id,signal_date:date,
      action:'TARGET_PORTFOLIO',gate_status:'ready_controlled_paper_watch',generated_at:now().toISOString(),
      effective_at:date+'T09:30:00+08:00',expires_at:date+'T15:00:00+08:00',
      portfolio:[{symbol:code,target_weight:'0.2',target_quantity:null,asset_type:'stock'}]};
  };
  const params=()=>({request_id:randomUUID(),account_id:start.id,expected_revision:desk.status().revision});
  const sync=(s,extra)=>desk.syncUniverse({...params(),signal:s,...extra});
  const change=(action,extra)=>desk.action({...params(),action,...extra});
  const next=(volume,ms=3000)=>{
    clock+=ms;
    const b=makeBatch(now().toISOString(),volume);
    b.codes=['000001','600036'];
    for(const feed of b.providers)feed.data.push({...feed.data[0],code:'600036'});
    return desk.acceptSnapshots({account_id:start.id,batch:b,provider:'sina',calendar:['2026-12-02','2026-12-03']});
  };
  const submit=(code,side,qty=300,extra={})=>{
    const a=desk.status(),q=a.quotes.find(q=>q.code===code);
    return desk.applyStrategySignals({...params(),signal_id:randomUUID(),strategy_id:'daily',
      signal_identity_hash:a.accountSetup.signalIdentityHash,signal_hash:a.accountSetup.sourceHash,
      intents:[{intent_id:randomUUID(),code,side,type:'market',qty,tif:'IOC',source_binding:a.sourceBinding,
        signal_time:q.sourceTime,quote_sequence:q.sequence,expires_at:a.accountSetup.expiresAt}],...extra});
  };
  return {projectRoot,desk,main,create,start,root,file,signal,params,sync,change,submit,next,now,advance:ms=>clock+=ms};
}

test('dynamic templates start empty and paused in each independent namespace only',t=>{
  for(const mode of ['strategy','ai']){
    const {desk,main,start,create,change}=setup(t,mode);
    assert.equal(start.accountSetup.dynamic,true);
    assert.equal(start.accountSetup.strategyId,'daily');
    assert.equal(start.sourceBinding,'external.public-snapshot.sina.v1');
    assert.equal(start.initialCash,100000);
    assert.equal(start.cash,100000);
    assert.deepEqual(start.quotes,[]);
    assert.deepEqual(start.positions,[]);
    assert.equal(start.integrity.ok,true);
    assert.equal(start.tradingEnabled,false);
    assert.equal(start.signalsEnabled,false);
    assert.equal(start.brokerExecutionAllowed,false);
    assert.throws(()=>change('resume-trading'),/行情/);
    assert.equal(desk.beginDynamic(create).duplicate,true);
    assert.throws(()=>desk.beginDynamic({...create,initial_cash:210000}),/冲突/);
    assert.throws(()=>main.beginDynamic(create),/独立/);
    assert.throws(()=>main.syncUniverse({}),/独立/);
    assert.throws(()=>main.begin({...create,source:'external',codes:[],emptyDynamic:true}),/1—50/);
    assert.throws(()=>newPaperExecution({source:'external',executionPolicy:'snapshot-delta-paper.v1',codes:[],emptyDynamic:true}),/1—50/);
    assert.equal(main.status().available,false);
  }
});

test('invalid and stale signals never change subscriptions, receipts or cash',t=>{
  const {desk,start,signal,sync,params,root}=setup(t,'ai');
  const valid=signal('000001');
  const changes=[
    {strategy_id:'other'},{strategy_version:'other'},{gate_status:'unknown'},{schema_version:'signal.v2'},
    {signal_date:'2026-12-01'},{effective_at:'2026-12-02T14:00:00+08:00'},
    {expires_at:'2026-12-02T12:00:00+08:00'},{expires_at:null},{action:'RECORD_ONLY'},
    {portfolio:[]},{portfolio:[{symbol:'000001',target_weight:0}]},
    {portfolio:[{symbol:'000001',target_weight:1,target_quantity:0}]},
    {portfolio:[{symbol:'000001',target_weight:0.4,target_quantity:101}]},
    {portfolio:[{symbol:'600036',target_weight:.3,asset_type:'etf'}]},
    {portfolio:[...valid.portfolio,...valid.portfolio]},{cash_target_weight:1}
  ];
  for(const change of changes)assert.throws(()=>sync({...valid,...change}));
  assert.throws(()=>sync(valid,{expected_revision:0}),/版本/);
  assert.deepEqual(desk.status(),start);
  const request=params();
  const first=sync(valid,request);
  assert.deepEqual(first.quotes.map(q=>q.code),['000001']);
  assert.deepEqual(first.accountSetup.targets,first.accountSetup.originalTargets);
  assert.deepEqual(first.accountSetup.mapping,[{code:'000001',symbol:'000001'}]);
  assert.equal(first.accountSetup.sourceHash,paperHash(valid));
  const evidence=join(root,'universe-evidence',first.id,paperHash(valid)+'.json');
  assert.deepEqual(JSON.parse(readFileSync(evidence,'utf8')),valid);
  assert.equal(sync(valid,request).duplicate,true);
  assert.equal(sync({...valid,generated_at:'2026-12-02T05:40:01Z'}).duplicate,true);
  assert.throws(()=>sync(signal('600036',valid.signal_id)),/发生变化/);
  assert.throws(()=>sync(signal('600036'),request),/冲突/);
  assert.equal(desk.status().revision,first.revision);
  sync(signal('600036'));
  assert.throws(()=>sync(valid),/旧股票池/);
  assert.deepEqual(desk.status().quotes.map(q=>q.code),['600036']);
});

test('pending orders and holdings stay subscribed after a switch, T+1 sale retires the stock without losing evidence',t=>{
  const f=setup(t);
  const {sync,signal,change,submit,next,desk,now,projectRoot}=f;
  sync(signal('000001'));
  next(100000);
  change('resume-trading');
  change('signals',{enabled:true});
  assert.throws(()=>change('order',{code:'000001',side:'buy',qty:100,type:'market'}),/策略批次/);
  assert.throws(()=>change('signal',{code:'000001'}),/策略批次/);
  assert.throws(()=>submit('000001','buy',300,{signal_identity_hash:'a'.repeat(64)}),/不匹配/);
  const reserved=submit('000001','buy');
  const switched=sync(signal('600036'));
  assert.equal(switched.availableCash,reserved.availableCash);
  assert.deepEqual(switched.quotes.map(q=>q.code),['600036','000001']);
  const filled=next(130000);
  assert.equal(filled.trades.length,1);
  assert.equal(filled.positions.find(p=>p.code==='000001').sellable,0);
  assert.throws(()=>submit('000001','sell'),/T\+1/);
  assert.throws(()=>submit('000001','buy'),/组合外/);
  f.advance(86400000);
  const tomorrow=signal('600036');
  sync(tomorrow);
  const ready=next(100000);
  assert.equal(ready.positions.find(p=>p.code==='000001').sellable,300);
  submit('000001','sell');
  const exit=next(130000);
  const previous=exit.quotes.find(q=>q.code==='000001');
  assert.equal(exit.trades.length,2);
  const retired=sync(tomorrow);
  assert.deepEqual(retired.quotes.map(q=>q.code),['600036']);
  assert.equal(retired.positions.length,1);
  assert.deepEqual(retired.trades,exit.trades);
  assert.deepEqual(retired.flows,exit.flows);
  assert.equal(retired.cash,exit.cash);
  assert.equal(retired.integrity.ok,true);
  const restored=sync(signal('000001'));
  assert.equal(restored.quotes[0].sourceTime,undefined);
  const first=next(180000);
  assert.equal(first.quotes[0].sequence,previous.sequence+1);
  assert.equal(first.quotes[0].availableVolume,0);
  assert.equal(first.quotes[0].baselineReset,true);
  submit('000001','buy');
  const final=next(210000);
  assert.equal(final.trades.length,3);
  assert.equal(final.strategyReceiptCount,3);
  assert.equal(final.integrity.ok,true);
  assert.equal(final.positions[0].qty,300);
  assert.equal(final.positions[0].sellable,0);
  const restart=createPaperDesk({projectRoot,namespace:'strategy',timers:false,now});
  t.after(()=>restart.dispose());
  assert.equal(restart.status().tradingEnabled,false);
  assert.equal(restart.status().integrity.ok,true);
  assert.deepEqual(restart.status().trades,final.trades);
});

test('bad peer times, wrong source and partial dual-source coverage do not admit orders',t=>{
  const f=setup(t);
  const {sync,signal,desk,start,now,advance,change,submit,next}=f;
  sync(signal('000001'));
  next(100000);
  change('resume-trading');
  change('signals',{enabled:true});
  const valid=signal('000001');
  valid.portfolio.push({...valid.portfolio[0],symbol:'600036'});
  sync(valid);
  assert.throws(()=>submit('000001','buy'),/完整/);
  for(const mutate of [
    p=>p.provider='third',
    p=>p.data[0].source_time='invalid-time',
    p=>p.data[0].source_time=new Date(+now()+2600).toISOString(),
    p=>delete p.data[0].last,
  ]){
    advance(1000);
    const batch=makeBatch(now().toISOString(),150000);
    mutate(batch.providers[1]);
    const rejected=desk.acceptSnapshots({account_id:start.id,batch,provider:'sina',calendar:['2026-12-02']});
    assert.equal(rejected.lastSnapshot.accepted,0);
  }
  advance(1000);
  const batch=makeBatch(now().toISOString(),160000);
  const partial=desk.acceptSnapshots({account_id:start.id,batch,provider:'sina',calendar:['2026-12-02']});
  assert.equal(partial.lastSnapshot.accepted,1);
  assert.throws(()=>submit('000001','buy'),/完整/);
  assert.equal(desk.status().orders.length,0);
  next(180000);
  assert.equal(submit('000001','buy').orders.length,1);
});

test('dynamic pool audit catches tampered history and blocks subsequent updates',t=>{
  const {sync,signal,file,desk}=setup(t);
  sync(signal('000001'));
  sync(signal('600036'));
  const stored=JSON.parse(readFileSync(file,'utf8'));
  stored.requests[0].sourceHash='0'.repeat(64);
  writeFileSync(file,JSON.stringify(stored));
  assert.equal(desk.status().integrity.ok,false);
  assert.throws(()=>sync(signal('600036')),/核对失败/);
});
