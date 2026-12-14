import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperDesk, paperDeskRoot} from '../paper-desk.mjs';
import {createPaperAccountSetup} from '../paper-account-setup.mjs';
import {makeBatch} from './paper-quote-fixtures.mjs';

function sample(t, action='TARGET_PORTFOLIO'){
  const root=mkdtempSync(join(tmpdir(),'paper-isolated-'));
  let clock=Date.parse('2026-12-02T05:40:00Z');
  const now=()=>new Date(clock);
  const open=namespace=>createPaperDesk({projectRoot:root,namespace,timers:false,now});
  const main=open(),ai=open('ai'),strategy=open('strategy');
  t.after(()=>{
    main.dispose();ai.dispose();strategy.dispose();
    rmSync(root,{recursive:true,force:true});
  });
  const binding=createPaperAccountSetup({desk:main,now,signalProvider:()=>({
    schema_version:'signal.v1',signal_id:'selection-1',strategy_id:'daily',strategy_version:'v1',
    action,gate_status:action==='RECORD_ONLY'?'watch_only':'ready_controlled_paper_watch',
    signal_date:'2026-12-02',effective_at:'2026-12-02T09:30:00+08:00',expires_at:'2026-12-02T15:00:00+08:00',
    portfolio:[{symbol:'000001',asset_type:'stock',target_weight:0.1}]
  })});
  const draft=binding.preview({strategy_id:'daily',mode:'external',initial_cash:200000,account_name:'来源'});
  binding.create({request_id:'main-create',preview_id:draft.previewId});
  function batch(volume){
    const b=makeBatch(now().toISOString(),volume);
    b.codes.push('600036');
    for(const feed of b.providers)feed.data.push({...feed.data[0],code:'600036'});
    return b;
  }
  function send(desk,b){
    return desk.acceptSnapshots({account_id:desk.status().id,batch:b,provider:'sina',calendar:['2026-12-02']});
  }
  return {main,ai,strategy,root,open,send,batch,advance:ms=>clock+=ms};
}
const change=(desk,action,extra={})=>{
  const {id,revision}=desk.status();
  return desk.action({action,request_id:action+'-'+revision,account_id:id,expected_revision:revision,...extra});
};
function submit(desk){
  const {id,revision,sourceBinding,quotes}=desk.status();
  return desk.applyStrategySignals({
    request_id:'batch-1',account_id:id,expected_revision:revision,strategy_id:'daily',signal_id:'entry',
    signal_identity_hash:'1'.repeat(64),signal_hash:'2'.repeat(64),
    intents:[{intent_id:'intent-1',code:'000001',side:'buy',type:'market',tif:'IOC',qty:500,
      source_binding:sourceBinding,signal_time:quotes[0].sourceTime,quote_sequence:quotes[0].sequence,
      expires_at:'2026-12-02T06:00:00Z'}]
  });
}

test('same quote batch can serve three distinct ledgers with isolated receipts, funding and fill evidence',t=>{
  const {main,ai,strategy,root,send,batch,advance}=sample(t);
  const source=main.status();
  const request={request_id:'create-1',initial_cash:100000};
  const a=ai.beginConfigured(request,source),s=strategy.beginConfigured({...request,initial_cash:300000},source);
  assert.deepEqual([a.cash,s.cash,source.cash],[100000,300000,200000]);
  assert.deepEqual(a.accountSetup,source.accountSetup);
  assert.equal(a.sourceBinding,source.sourceBinding);
  assert.equal(a.tradingEnabled,false);
  assert.equal(a.signalsEnabled,false);
  assert.equal(new Set([source.id,s.id,a.id]).size,3);
  advance(2000);
  assert.equal(ai.beginConfigured(request,source).duplicate,true);
  assert.throws(()=>ai.beginConfigured({...request,initial_cash:200000},source),/冲突/);
  const first=batch(100000),original=structuredClone(first);
  assert.throws(()=>ai.acceptSnapshots({account_id:s.id,batch:first,provider:'sina',calendar:['2026-12-02']}),/切换/);
  assert.throws(()=>ai.acceptSnapshots({account_id:a.id,batch:first,provider:'tencent',calendar:['2026-12-02']}),/未绑定/);
  assert.throws(()=>change(ai,'snapshot-batch',{batch:first,provider:'sina',calendar:['2026-12-02']}),/手动注入/);
  for(const desk of [main,ai,strategy])assert.equal(send(desk,first).lastSnapshot.accepted,1);
  assert.deepEqual(first,original);
  const originalAccount=main.status();
  for(const desk of [ai,strategy]){
    change(desk,'resume-trading');
    change(desk,'signals',{enabled:true});
    assert.equal(submit(desk).orders.length,1);
    assert.equal(submit(desk).duplicate,true);
    assert.equal(desk.status().trades.length,0);
  }
  advance(3000);
  const later=batch(130000);
  const filled=send(ai,later);
  assert.equal(filled.integrity.ok,true);
  assert.equal(filled.trades.length,1);
  assert.equal(filled.trades[0].qty,300);
  assert.equal(filled.brokerExecutionAllowed,false);
  assert.equal(strategy.status().cash,300000);
  assert.equal(strategy.status().trades.length,0);
  assert.deepEqual(main.status(),originalAccount);
  const proof=JSON.parse(readFileSync(join(paperDeskRoot(root,'ai'),'trade-evidence',filled.trades[0].id+'.json'),'utf8'));
  assert.equal(proof.accountId,a.id);
  assert.deepEqual(proof.batch.codes,['000001']);
  assert.ok(proof.batch.providers.every(p=>p.data.length===1&&p.data[0].code==='000001'));
  assert.equal(proof.trade.eventEvidence.deltaVolume,30000);
  assert.equal(proof.brokerExecutionAllowed,false);
  assert.equal(existsSync(join(paperDeskRoot(root,'strategy'),'trade-evidence')),false);
  assert.equal(send(ai,later).trades.length,1);
  assert.equal(send(strategy,later).trades.length,1);
  assert.deepEqual(main.receipt({request_id:'batch-1'}),{processed:false});
  for(const [desk,created] of [[ai,a],[strategy,s]]){
    assert.equal(desk.receipt({request_id:'batch-1'}).accountId,created.id);
    const receipt=desk.strategyReceipt({account_id:created.id,strategy_id:'daily',signal_id:'entry'});
    assert.deepEqual(receipt.orderIds,[desk.status().orders[0].id]);
    assert.deepEqual(desk.accounts().accounts.map(row=>row.id),[created.id]);
  }
});

test('copy uses initial cash and a cold quote baseline, restart and restore pause only the selected namespace',t=>{
  const {main,ai,strategy,open,send,batch,advance}=sample(t);
  send(main,batch(100000));
  change(main,'resume-trading');
  change(main,'signals',{enabled:true});
  submit(main);
  advance(3000);
  send(main,batch(150000));
  const source=main.status();
  assert.ok(source.cash<source.initialCash);
  const v=ai.beginConfigured({request_id:'first'},source);
  assert.equal(v.cash,source.initialCash);
  assert.equal(v.trades.length,0);
  assert.equal(v.orders.length,0);
  assert.equal(v.strategyReceiptCount,0);
  assert.equal(v.positions[0].qty,0);
  assert.equal(v.quotes[0].sourceTime,undefined);
  assert.equal(send(ai,batch(150000)).quotes[0].availableVolume,0);
  change(ai,'resume-trading');
  change(ai,'signals',{enabled:true});
  const before=submit(ai);
  ai.dispose();
  const reboot=open('ai');
  t.after(()=>reboot.dispose());
  const paused=reboot.status();
  assert.equal(paused.id,v.id);
  assert.equal(paused.tradingEnabled,false);
  assert.equal(paused.signalsEnabled,false);
  assert.equal(paused.reservedCash,before.reservedCash);
  assert.equal(paused.strategyReceiptCount,1);
  const next=reboot.begin({request_id:'next',source:'virtual',count:5,initialCash:50000,expected_id:v.id,expected_revision:paused.revision});
  assert.equal(next.quotes.length,5);
  const restore={request_id:'restore',expected_id:next.id,expected_revision:next.revision};
  assert.throws(()=>reboot.restore({...restore,account_id:source.id}),/缺失/);
  const restored=reboot.restore({...restore,account_id:v.id});
  assert.equal(restored.id,v.id);
  assert.equal(restored.tradingEnabled,false);
  assert.equal(restored.strategyReceiptCount,1);
  assert.equal(restored.orders[0].id,before.orders[0].id);
  assert.deepEqual(main.status(),source);
  assert.equal(strategy.status().available,false);
});

test('isolated configuration keeps record-only admission and rejects missing sources or unsafe namespace values',t=>{
  const {root,main,ai,open}=sample(t,'RECORD_ONLY'),source=main.status();
  for(const name of ['../paper-desk','',false,'misc','AI',null])assert.throws(()=>open(name),/类型无效/);
  assert.throws(()=>createPaperDesk({projectRoot:root,namespace:'ai',storageDirectory:'arbitrary'}),/覆盖/);
  const request={request_id:'create'};
  assert.throws(()=>ai.beginConfigured(request,null),/缺失/);
  assert.throws(()=>ai.beginConfigured(request,{...source,integrity:{ok:false}}),/核对失败/);
  assert.throws(()=>ai.beginConfigured(request,{...source,source:'virtual'}),/双源/);
  assert.throws(()=>ai.beginConfigured(request,{...source,accountSetup:null}),/双源/);
  assert.throws(()=>main.beginConfigured(request,source),/仅适用/);
  assert.throws(()=>ai.beginConfigured({...request,initial_cash:-1},source),/资金/);
  assert.throws(()=>ai.beginConfigured({...request,account_name:'x'.repeat(41)},source),/名称/);
  const v=ai.beginConfigured(request,source);
  assert.equal(v.accountSetup.action,'RECORD_ONLY');
  assert.throws(()=>submit(ai),/仅记录/);
  assert.throws(()=>change(ai,'signal'),/仅记录/);
  assert.deepEqual(ai.status(),v);
});
