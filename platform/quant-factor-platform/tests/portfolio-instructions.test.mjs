import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperReplay} from '../paper-replay.mjs';
import {terminal} from './paper-terminal-harness.mjs';
async function fixture(fn,{edit=()=>{}}={}) {
  const root=mkdtempSync(join(tmpdir(),'portfolio-external-'));
  const symbols=['000001','600036','600519'].map((code,k)=>({code,name:'股票'+k,provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:45},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10+k*10,h:11+k*10,l:9+k*10,c:10+k*10,v:1000000,amount:100000000}))}));edit(symbols);
  const options={projectRoot:root,market:{get:()=>({symbols})},now:()=>new Date('2026-12-02T04:00:00Z')},api=createPaperReplay(options);
  const start=api.begin({source:'tdx-history',codes:symbols.map(s=>s.code),start_date:'2026-10-21'}),act=body=>api.action({...body,id:api.status().id,expected_revision:api.status().revision});
  let serial=0;
  const instruction=(code='000001',override={})=>({schema:'paper.order.v1',instruction_id:'instruction-'+(++serial),strategy_id:'external-example',strategy_version:'v1',signal_id:'signal-'+serial,mode:'historical',code,signal_date:api.status().date,data_hash:api.status().dataHash,side:'buy',order_type:'limit',limit_price:api.status().feed.symbols.find(s=>s.code===code)?.quote.last||10,quantity:100,...override});
  const body=input=>({account_id:api.status().id,expected_revision:api.status().revision,instruction:input||instruction()});
  const file=()=>join(root,'outputs/live-market-data/paper-replay',start.id+'.json');
  const t=terminal();t.context.view=start;t.context.fetch=async(url,opts)=>{try{const value=url.endsWith('/state')?api.status():url.endsWith('/instruction-preview')?api.previewInstruction(JSON.parse(opts.body)):url.endsWith('/instruction-submit')?api.submitInstruction(JSON.parse(opts.body)):api.action(JSON.parse(opts.body));return{ok:true,json:async()=>value};}catch(e){return{ok:false,json:async()=>({error:e.message})};}};
  try{t.run('applyReplay(view)');await fn({...t,root,api,options,act,instruction,body,file});}finally{rmSync(root,{recursive:true,force:true});}
}
test('portfolio external channel is opt-in, read-only previews and separate symbols reserve common cash',()=>fixture(f=>{
  assert.equal(f.api.status().instructions.enabled,false);f.act({action:'instruction-config',enabled:true});
  const before=readFileSync(f.file(),'utf8'),p=f.api.previewInstruction(f.body(f.instruction('600036')));assert.equal(p.instructionReceipt.accepted,true);assert.equal(readFileSync(f.file(),'utf8'),before);
  let v=f.api.submitInstruction(f.body(f.instruction('000001')));v=f.api.submitInstruction(f.body(f.instruction('600036')));assert.equal(v.orders.length,2);assert.equal(v.trades.length,0);assert.equal(v.instructions.receipts.length,2);assert.equal(Math.round(v.reservedCash*100),v.orders.reduce((n,o)=>n+Math.round(o.reserve*100),0));assert.equal(v.integrity.ok,true);
}));
test('same-symbol hand/strategy orders conflict while other symbols can still queue',()=>fixture(f=>{
  f.act({action:'order',code:'000001',side:'buy',price:10,qty:100});f.act({action:'instruction-config',enabled:true});
  assert.equal(f.api.submitInstruction(f.body(f.instruction('000001'))).instructionReceipt.code,'pending_order');
  assert.equal(f.api.submitInstruction(f.body(f.instruction('600036'))).instructionReceipt.accepted,true);
  assert.equal(f.api.submitInstruction(f.body(f.instruction('600036'))).instructionReceipt.code,'pending_order');assert.equal(f.api.status().orders.length,2);
}));
test('common available cash and per-entry twenty percent budget include reserved fees',()=>fixture(f=>{
  f.act({action:'order',code:'600036',side:'buy',price:20,qty:48000});f.act({action:'instruction-config',enabled:true});
  const r=f.api.submitInstruction(f.body(f.instruction('000001',{quantity:5000})));assert.equal(r.instructionReceipt.accepted,false);assert.equal(r.instructionReceipt.code,'order_rejected');assert.match(r.instructionReceipt.reason,/资金不足/);assert.ok(r.instructionReceipt.risk.availableCash<50000);
  const large=f.api.submitInstruction(f.body(f.instruction('600519',{quantity:10000})));assert.equal(large.instructionReceipt.code,'budget_exceeded');assert.equal(large.orders.length,1);assert.equal(large.integrity.ok,true);
}));
test('lost-response retry is idempotent across restart, fill and channel close; cross-stock ID conflicts fail',()=>fixture(f=>{
  f.act({action:'instruction-config',enabled:true});const request=f.body(f.instruction('600036'));const queued=f.api.submitInstruction(request);f.act({action:'step'});f.act({action:'instruction-config',enabled:false});
  const restarted=createPaperReplay(f.options),retry=restarted.submitInstruction(request);assert.equal(retry.duplicate,true);assert.equal(retry.instructionReceipt.orderStatus,'已成交');assert.equal(retry.trades.length,1);assert.equal(retry.trades[0].instructionId,request.instruction.instruction_id);assert.equal(retry.trades[0].id,queued.orders[0].id);assert.equal(retry.integrity.ok,true);
  assert.throws(()=>restarted.submitInstruction({...request,instruction:{...request.instruction,code:'000001'}}),/不同内容/);
}));
test('date, pool membership and fixed snapshot mismatches create rejection receipts without orders',()=>fixture(f=>{
  f.act({action:'instruction-config',enabled:true});
  for(const [override,expected] of [[{signal_date:'2026-10-20'},'date_mismatch'],[{signal_date:'2026-10-22'},'date_mismatch'],[{code:'600000'},'symbol_mismatch'],[{data_hash:'a'.repeat(64)},'data_mismatch']]){const v=f.api.submitInstruction(f.body(f.instruction('000001',override)));assert.equal(v.instructionReceipt.code,expected);assert.equal(v.orders.length,0);assert.equal(v.integrity.ok,true);}
}));
test('missing current stock data rejects that instruction; missing next day expires it without chasing later open',()=>fixture(f=>{
  f.act({action:'instruction-config',enabled:true});f.api.submitInstruction(f.body(f.instruction('000001')));let v=f.act({action:'step'});assert.equal(v.instructions.receipts[0].orderStatus,'已失效');assert.equal(v.trades.length,0);assert.match(v.instructions.receipts[0].orderNote,/缺少/);
  v=f.api.submitInstruction(f.body(f.instruction('000001')));assert.equal(v.instructionReceipt.code,'missing_current_bar');assert.equal(v.orders.length,1);assert.equal(v.integrity.ok,true);
},{edit:rows=>{rows[0].day=rows[0].day.filter(b=>b.d!=='2026-10-22');}}));
test('stale held valuation blocks new strategy buys yet permits selling fresh stock holdings',()=>fixture(f=>{
  for(const [code,price] of [['000001',10],['600036',20]])f.act({action:'order',code,side:'buy',price,qty:100});f.act({action:'step'});f.act({action:'step'});f.act({action:'instruction-config',enabled:true});
  const blocked=f.api.submitInstruction(f.body(f.instruction('600519')));assert.equal(blocked.instructionReceipt.code,'stale_portfolio_valuation');assert.deepEqual(blocked.instructionReceipt.risk.staleHeldCodes,['000001']);
  const sell=f.api.submitInstruction(f.body(f.instruction('600036',{side:'sell'})));assert.equal(sell.instructionReceipt.accepted,true);assert.equal(sell.integrity.ok,true);
},{edit:rows=>{rows[0].day=rows[0].day.filter(b=>b.d!=='2026-10-23');}}));
test('close external channel cancels all its queued symbols but leaves manual orders and holdings',()=>fixture(f=>{
  f.act({action:'order',code:'600519',side:'buy',price:30,qty:100});f.act({action:'instruction-config',enabled:true});for(const code of ['000001','600036'])f.api.submitInstruction(f.body(f.instruction(code)));
  const v=f.act({action:'instruction-config',enabled:false});assert.equal(v.orders.filter(o=>o.status==='待成交').length,1);assert.equal(v.orders.find(o=>o.status==='待成交').code,'600519');assert.equal(v.reservedCash,v.orders.find(o=>o.status==='待成交').reserve);assert.ok(v.instructions.receipts.every(r=>r.orderStatus==='已撤单'));assert.equal(v.integrity.ok,true);
}));
test('pausing builtin example does not cancel an external strategy with the same displayed strategy ID',()=>fixture(f=>{
  f.act({action:'instruction-config',enabled:true});const v=f.api.submitInstruction(f.body(f.instruction('000001',{strategy_id:'ma5-20.v1'})));const next=f.act({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:false});assert.equal(next.orders[0].status,'待成交');assert.equal(next.reservedCash,v.reservedCash);assert.equal(next.instructions.enabled,true);
}));
test('restoring portfolio pauses external reception, retains receipts and exports complete origin tags',()=>fixture(f=>{
  f.act({action:'instruction-config',enabled:true});let v=f.api.submitInstruction(f.body(f.instruction('000001')));const index=f.api.accounts();v=f.api.restore({account_id:v.id,expected_id:index.activeId,expected_revision:index.activeRevision});assert.equal(v.instructions.enabled,false);assert.equal(v.instructions.receipts[0].orderStatus,'已撤单');assert.equal(v.reservedCash,0);assert.equal(v.integrity.ok,true);assert.equal(f.api.exportAccount().account.instructions.receipts[0].instruction.code,'000001');assert.equal(f.api.exportAccount().account.orders[0].instructionId,v.instructions.receipts[0].id);
}));
test('receipt/order cross-stock and original instruction tampering stop further execution',()=>fixture(f=>{
  f.act({action:'instruction-config',enabled:true});f.api.submitInstruction(f.body(f.instruction('000001')));const file=f.file(),before=JSON.parse(readFileSync(file,'utf8'));
  for(const edit of [s=>s.orders[0].signalId='changed',s=>s.instructions.receipts[0].orderId='missing',s=>s.instructions.receipts[0].instruction.code='600036',s=>s.instructions.receipts=[]]){const copy=structuredClone(before);edit(copy);writeFileSync(file,JSON.stringify(copy));assert.equal(f.api.status().integrity.ok,false);assert.throws(()=>f.act({action:'step'}),/核对失败/);writeFileSync(file,JSON.stringify(before));}
}));
test('UI generates selected-symbol instruction, previews, submits and displays stock and budget',()=>fixture(async f=>{
  await f.run("replayAction({action:'instruction-config',enabled:true})");f.run("setSymbol('600036');fillInstructionTemplate()");const draft=JSON.parse(f.nodes.get('instructionInput').value);assert.equal(draft.code,'600036');assert.equal(draft.limit_price,20);assert.equal(f.nodes.get('instructionSymbol').value,'600036');
  assert.equal(await f.run('sendExternalInstruction(true)'),true);assert.equal(f.api.status().orders.length,0);assert.match(f.nodes.get('instructionStatus').textContent,/600036.*上限/);assert.equal(await f.run('sendExternalInstruction(false)'),true);assert.match(f.nodes.get('instructionReceipts').innerHTML,/600036/);assert.match(f.nodes.get('instructionReceipts').innerHTML,/20.00/);assert.equal(f.api.status().orders[0].code,'600036');assert.equal(f.stored.size,0);
}));
test('UI keeps per-stock trace through common next-day step and only external close releases its orders',()=>fixture(async f=>{
  await f.run("replayAction({action:'instruction-config',enabled:true})");for(const code of ['000001','600036']){f.context.code=code;f.run('setSymbol(code);fillInstructionTemplate()');assert.equal(await f.run('sendExternalInstruction(true)'),true);assert.equal(await f.run('sendExternalInstruction(false)'),true);}
  assert.equal(f.api.status().orders.length,2);assert.equal(f.nodes.get('overviewViewInstructions').disabled,false);await f.run("replayAction({action:'step'})");assert.equal(f.api.status().trades.length,2);assert.match(f.nodes.get('instructionReceipts').innerHTML,/已成交/);assert.equal(f.api.status().integrity.ok,true);f.flush();f.balanced();
}));

test('separate-stock concurrent requests still require updated version and never execute stale budget',()=>fixture(f=>{
  f.act({action:'instruction-config',enabled:true});const first=f.body(f.instruction('000001')),second=f.body(f.instruction('600036'));
  f.api.submitInstruction(first);const bytes=readFileSync(f.file(),'utf8');assert.throws(()=>f.api.submitInstruction(second),/状态已变化/);assert.equal(readFileSync(f.file(),'utf8'),bytes);
  const retried=f.api.submitInstruction({...second,expected_revision:f.api.status().revision});assert.equal(retried.instructionReceipt.accepted,true);assert.equal(retried.orders.length,2);assert.ok(retried.availableCash>=0);
}));
test('soft deletion and restoration keep receipt identity and never reexecute a consumed instruction',()=>fixture(f=>{
  f.act({action:'instruction-config',enabled:true});const request=f.body(f.instruction('000001'));let v=f.api.submitInstruction(request),id=v.orders[0].id;
  assert.throws(()=>f.act({action:'amend-order',order_id:id,price:10,qty:200}),/策略委托/);
  f.act({action:'archive-order',order_id:id});f.act({action:'restore-order',order_id:id});v=f.api.submitInstruction(request);assert.equal(v.duplicate,true);assert.equal(v.instructionReceipt.orderStatus,'已撤单');assert.equal(v.orders.length,1);assert.equal(v.reservedCash,0);assert.equal(v.integrity.ok,true);
}));
test('contract advertises portfolio support while rejected realtime intent stays non-executable',()=>fixture(f=>{
  assert.deepEqual(f.api.instructionContract().accountTypes,['single','portfolio']);assert.equal(f.api.instructionContract().liveExecutionAllowed,false);
  f.act({action:'instruction-config',enabled:true});const bytes=readFileSync(f.file(),'utf8');assert.throws(()=>f.api.submitInstruction(f.body(f.instruction('000001',{mode:'live'}))),/历史模拟/);assert.equal(readFileSync(f.file(),'utf8'),bytes);assert.equal(f.api.status().liveExecutionAllowed,false);
}));

test('switching chart symbol after an external preview requires another UI preview',()=>fixture(async f=>{
  await f.run("replayAction({action:'instruction-config',enabled:true})");f.run("setSymbol('000001');fillInstructionTemplate()");assert.equal(await f.run('sendExternalInstruction(true)'),true);
  f.run("setSymbol('600036')");assert.equal(f.nodes.get('instructionSubmit').disabled,true);assert.equal(await f.run('sendExternalInstruction(false)'),false);assert.equal(f.api.status().orders.length,0);assert.match(f.nodes.get('instructionStatus').textContent,/所选股票/);
}));
