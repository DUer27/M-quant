import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {terminal} from './paper-terminal-harness.mjs';
import {createPaperReplay} from '../paper-replay.mjs';
async function fixture(run) {
  const root=mkdtempSync(join(tmpdir(),'paper-replay-ui-'));
  const symbol={code:'000001',name:'fixture',provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:40},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10,h:11,l:9,c:10,v:100000,amount:100000000}))};
  const api=createPaperReplay({projectRoot:root,market:{get:()=>({symbols:[symbol]})},now:()=>new Date('2026-12-01T20:00:00+08:00')});
  const t=terminal();t.context.view=api.begin({source:'tdx-history',code:'000001',start_date:'2026-10-21'});
  t.context.fetch=async(url,options)=>{try{
    const routes={state:()=>api.status(),accounts:()=>api.accounts(),'instruction-preview':()=>api.previewInstruction(JSON.parse(options.body)),'instruction-submit':()=>api.submitInstruction(JSON.parse(options.body)),restore:()=>api.restore(JSON.parse(options.body)),action:()=>api.action(JSON.parse(options.body))};
    return{ok:true,json:async()=>routes[url.split('/').at(-1)]()};
  }catch(e){return{ok:false,json:async()=>({error:e.message})};}};
  try{t.run('applyReplay(view)');await run({...t,api});}finally{rmSync(root,{recursive:true,force:true});}
}
test('UI activates historical orders only, dispatches to server, displays fills and preserves browser observation ledger',()=>fixture(async t=>{
  assert.equal(t.nodes.get('btnSubmit').disabled,false);assert.match(t.nodes.get('btnSubmit').textContent,/次日模拟/);assert.match(t.nodes.get('replayStatus').textContent,/2026-10-21/);
  assert.equal(Number(t.nodes.get('inpPrice').value),10);
  t.nodes.get('inpPrice').value='10';t.nodes.get('inpQty').value='100';await t.run('submitOrder()');assert.equal(t.api.status().orders.length,1);assert.equal(t.api.status().trades.length,0);assert.ok(t.api.status().reservedCash>1000);
  await t.run("replayAction({action:'step'})");assert.equal(t.api.status().trades.length,1);assert.equal(t.run('acc.positions["000001"].qty'),100);assert.equal(t.stored.size,0);t.flush();t.balanced();
  const before=t.api.status().revision;t.run("executeFill({code:'000001'},.01,100,'fake');matchOrders();flatAll();");assert.equal(t.api.status().revision,before);
}));
test('UI cancel releases server reservation, restore survives page reload, source observation disables orders',()=>fixture(async t=>{
  t.nodes.get('inpPrice').value='10';t.nodes.get('inpQty').value='100';await t.run('submitOrder()');t.context.oid=t.api.status().orders[0].id;await t.run('cancelOrder(oid)');assert.equal(t.api.status().reservedCash,0);
  await t.run('restoreReplay()');assert.equal(t.run('replayUI.current.revision'),t.api.status().revision);assert.equal(t.stored.size,0);
  t.context.feed={meta:{mode:'network'},symbols:[{code:'000001',name:'test',prevClose:10,quote:{last:10},day:[],min:[]}]};t.run("replayUI.active=false;bridge.source='network';start(feed);");assert.equal(t.nodes.get('btnSubmit').disabled,true);
}));
test('stale server revisions do not duplicate a UI order or fabricate fill records',()=>fixture(async t=>{
  const v=t.api.status();t.api.action({id:v.id,expected_revision:v.revision,action:'order',side:'buy',price:10,qty:100});
  t.nodes.get('inpPrice').value='10';t.nodes.get('inpQty').value='100';await t.run('submitOrder()');assert.equal(t.api.status().orders.length,1);assert.equal(t.run('acc.trades.length'),0);assert.equal(t.stored.size,0);
}));


test('strategy controls are opt-in, show no-trade HOLD traces, and pause only through the server',()=>fixture(async t=>{
  assert.equal(t.nodes.get('replayStrategy').hidden,false);assert.match(t.nodes.get('strategyState').textContent,/未启用/);assert.equal(t.nodes.get('strategyEvaluate').disabled,true);
  await t.run("replayAction({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:true})");assert.equal(t.nodes.get('strategyEvaluate').disabled,false);assert.match(t.nodes.get('strategyToggle').textContent,/暂停/);
  await t.run("replayAction({action:'strategy-evaluate'})");assert.match(t.nodes.get('strategyLogs').innerHTML,/保持/);assert.match(t.nodes.get('strategyLogs').innerHTML,/无需委托/);assert.equal(t.api.status().trades.length,0);assert.equal(t.stored.size,0);
  await t.run("replayAction({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:false})");assert.equal(t.nodes.get('strategyEvaluate').disabled,true);assert.match(t.nodes.get('strategyToggle').textContent,/启用/);
}));

test('strategy actions cannot run from an observation screen',()=>fixture(async t=>{
  t.run("replayUI.active=false;paperUX.intent='observe';renderReplayControls()");assert.equal(t.nodes.get('replayStrategy').hidden,true);const revision=t.api.status().revision;
  assert.equal(await t.run("replayAction({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:true})"),false);assert.equal(t.api.status().revision,revision);
}));

test('external UI requires unchanged successful preview before submit and shows receipt and fill',()=>fixture(async t=>{
  await t.run("replayAction({action:'instruction-config',enabled:true})");t.run('fillInstructionTemplate()');
  assert.equal(t.nodes.get('instructionSubmit').disabled,true);assert.equal(await t.run('sendExternalInstruction(true)'),true);assert.equal(t.nodes.get('instructionSubmit').disabled,false);assert.equal(t.api.status().orders.length,0);
  assert.equal(await t.run('sendExternalInstruction(false)'),true);assert.equal(t.api.status().orders.length,1);assert.equal(t.nodes.get('instructionSubmit').disabled,true);assert.match(t.nodes.get('instructionReceipts').innerHTML,/已接收/);
  await t.run("replayAction({action:'step'})");assert.match(t.nodes.get('instructionReceipts').innerHTML,/已成交/);assert.equal(t.api.status().integrity.ok,true);assert.equal(t.stored.size,0);
}));
test('edited input or changed account revision invalidates UI preview and cannot submit',()=>fixture(async t=>{
  await t.run("replayAction({action:'instruction-config',enabled:true})");t.run('fillInstructionTemplate()');await t.run('sendExternalInstruction(true)');
  t.nodes.get('instructionInput').value+=' ';assert.equal(await t.run('sendExternalInstruction(false)'),false);assert.equal(t.api.status().orders.length,0);
  await t.run('sendExternalInstruction(true)');await t.run("replayAction({action:'step'})");assert.equal(await t.run('sendExternalInstruction(false)'),false);assert.equal(t.api.status().orders.length,0);
}));
test('account management lists archives and restores selected one with automation paused',()=>fixture(async t=>{
  await t.run("replayAction({action:'instruction-config',enabled:true})");const old=t.api.status();
  const next=t.api.begin({source:'tdx-history',code:'000001',expected_id:old.id,expected_revision:old.revision});t.context.next=next;t.run('applyReplay(next)');
  await t.run('loadAccountList()');assert.match(t.nodes.get('accountSelect').innerHTML,/fixture/);t.nodes.get('accountSelect').value=old.id;await t.run('restoreSelectedAccount()');
  assert.equal(t.api.status().id,old.id);assert.equal(t.api.status().instructions.enabled,false);assert.equal(t.nodes.get('accountExport').hidden,false);assert.match(t.nodes.get('accountIntegrity').textContent,/核对通过/);assert.equal(t.stored.size,0);
}));
test('integrity failure disables orders, strategies and external submission visibly',()=>fixture(async t=>{
  t.context.bad={...t.api.status(),integrity:{ok:false,errors:['余额异常']}};t.run('applyReplay(bad)');
  for(const id of ['btnSubmit','replayStep','strategyToggle','instructionToggle','instructionSubmit'])assert.equal(t.nodes.get(id).disabled,true,id);
  assert.match(t.nodes.get('accountIntegrity').textContent,/余额异常/);
}));
