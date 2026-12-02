import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperReplay} from '../paper-replay.mjs';
import {normalizeInstruction} from '../paper-instructions.mjs';

export function fixture() {
  const root=mkdtempSync(join(tmpdir(),'paper-instruction-'));
  const symbol={code:'000001',name:'fixture',provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:45},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10,h:11,l:9,c:10,v:100000,amount:100000000}))};
  const options={projectRoot:root,market:{get:()=>({symbols:[symbol]})},now:()=>new Date('2026-12-01T04:00:00Z')};
  const api=createPaperReplay(options);let v=api.begin({source:'tdx-history',code:'000001',start_date:'2026-10-21'});
  const act=body=>api.action({...body,id:api.status().id,expected_revision:api.status().revision});
  const instruction=(overrides={})=>({schema:'paper.order.v1',instruction_id:'i-1',strategy_id:'test-strategy',strategy_version:'v1',signal_id:'s-1',mode:'historical',code:'000001',signal_date:api.status().date,data_hash:v.dataHash,side:'buy',order_type:'limit',limit_price:10,quantity:100,...overrides});
  const body=input=>({account_id:api.status().id,expected_revision:api.status().revision,instruction:input||instruction()});
  const file=()=>join(root,'outputs/live-market-data/paper-replay',api.status().id+'.json');
  return {root,api,options,act,instruction,body,file,cleanup:()=>rmSync(root,{recursive:true,force:true})};
}
function run(fn){const f=fixture();try{return fn(f);}finally{f.cleanup();}}

test('external channel defaults off; rejected submissions are persisted and consume ID once',()=>run(f=>{
  const body=f.body(),r=f.api.submitInstruction(body);assert.equal(r.instructionReceipt.code,'channel_disabled');assert.equal(r.orders.length,0);
  const retry=f.api.submitInstruction(body);assert.equal(retry.duplicate,true);assert.equal(retry.revision,r.revision);assert.equal(retry.instructions.receipts.length,1);
  f.act({action:'instruction-config',enabled:true});assert.equal(f.api.submitInstruction(body).instructionReceipt.accepted,false);
}));
test('preview never writes, reserves or creates order; accepted submit persists receipt and reservation together',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});const before=readFileSync(f.file(),'utf8'),body=f.body();
  const p=f.api.previewInstruction(body);assert.equal(p.instructionReceipt.accepted,true);assert.equal(readFileSync(f.file(),'utf8'),before);assert.equal(p.orders.length,0);assert.equal(p.reservedCash,0);
  const r=f.api.submitInstruction(body);assert.equal(r.orders.length,1);assert.equal(r.trades.length,0);assert.ok(r.reservedCash>1000);assert.equal(r.integrity.ok,true);
}));
test('lost-response retry survives restart and advancement, while ID content conflicts fail',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});const body=f.body();const first=f.api.submitInstruction(body);f.act({action:'step'});
  const restart=createPaperReplay(f.options),retry=restart.submitInstruction(body);assert.equal(retry.duplicate,true);assert.equal(retry.orders.length,1);assert.equal(retry.trades.length,1);assert.equal(retry.instructionReceipt.orderStatus,'已成交');assert.ok(retry.date>body.instruction.signal_date);
  assert.throws(()=>restart.submitInstruction({...body,instruction:{...body.instruction,quantity:200}}),/不同内容/);
  assert.equal(first.instructionReceipt.orderId,retry.trades[0].id);assert.equal(retry.trades[0].instructionId,'i-1');assert.equal(retry.trades[0].strategyVersion,'v1');
}));
test('new instructions require current account revision; cannot enter another account or stale snapshot',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});const b=f.body();f.act({action:'step'});assert.throws(()=>f.api.submitInstruction(b),/状态已变化/);
  assert.throws(()=>f.api.submitInstruction({...f.body(),account_id:'wrong'}),/不是当前账户/);
  const r=f.api.submitInstruction(f.body(f.instruction({data_hash:'a'.repeat(64)})));assert.equal(r.instructionReceipt.code,'data_mismatch');assert.equal(r.orders.length,0);
}));
test('wrong code, old day, future day and final day are rejected without orders',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});
  for(const [i,override] of [{code:'600519'},{signal_date:'2026-10-20'},{signal_date:'2026-10-22'}].entries()) {
    const r=f.api.submitInstruction(f.body(f.instruction({instruction_id:'bad-'+i,...override})));assert.equal(r.instructionReceipt.accepted,false);assert.equal(r.orders.length,0);
  }
  while(f.api.status().remaining)f.act({action:'step'});
  assert.equal(f.api.submitInstruction(f.body()).instructionReceipt.code,'end_of_replay');
}));
test('external orders respect budget, cash, lots, pending exclusivity and holdings',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});
  assert.equal(f.api.submitInstruction(f.body(f.instruction({quantity:20100}))).instructionReceipt.code,'budget_exceeded');
  assert.equal(f.api.submitInstruction(f.body(f.instruction({instruction_id:'sell',side:'sell'}))).instructionReceipt.code,'order_rejected');
  f.api.submitInstruction(f.body(f.instruction({instruction_id:'ok'})));
  assert.equal(f.api.submitInstruction(f.body(f.instruction({instruction_id:'second'}))).instructionReceipt.code,'pending_order');
  assert.throws(()=>normalizeInstruction(f.instruction({quantity:101})),/数量/);
}));
test('disabling channel cancels its queued order; manual pending orders remain',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});f.api.submitInstruction(f.body());
  let v=f.act({action:'instruction-config',enabled:false});assert.equal(v.reservedCash,0);assert.equal(v.instructions.receipts[0].orderStatus,'已撤单');
  f.act({action:'order',side:'buy',price:10,qty:100});v=f.act({action:'instruction-config',enabled:false});assert.equal(v.orders[0].status,'待成交');assert.ok(v.reservedCash>0);
}));
test('external and example strategy control are mutually exclusive',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});assert.throws(()=>f.act({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:true}),/先关闭/);
  f.act({action:'instruction-config',enabled:false});f.act({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:true});assert.throws(()=>f.act({action:'instruction-config',enabled:true}),/先暂停/);
}));
test('unknown fields, executable payloads, target portfolios and invalid field types fail before write',()=>run(f=>{
  const before=readFileSync(f.file(),'utf8');
  for(const changes of [{mode:'live'},{schema:'signal.v1'},{order_type:'market'},{limit_price:'10'},{signal_date:'2026-02-30'},{strategy_id:'<script>'},{run:'code'}])assert.throws(()=>f.api.submitInstruction(f.body(f.instruction(changes))));
  assert.equal(readFileSync(f.file(),'utf8'),before);
}));
test('corrupt ledger blocks external instruction and current account actions without repairing it',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});const b=f.body(),file=f.file();const raw=JSON.parse(readFileSync(file,'utf8'));raw.cash-=1;writeFileSync(file,JSON.stringify(raw));
  assert.equal(f.api.status().integrity.ok,false);assert.throws(()=>f.api.submitInstruction(b),/核对失败/);assert.throws(()=>f.act({action:'step'}),/核对失败/);assert.equal(JSON.parse(readFileSync(file,'utf8')).cash,raw.cash);
}));
