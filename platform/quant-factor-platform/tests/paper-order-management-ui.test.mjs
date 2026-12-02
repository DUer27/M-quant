import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {terminal} from './paper-terminal-harness.mjs';
import {createPaperReplay} from '../paper-replay.mjs';
async function fixture(fn,{portfolio=false}={}) {
  const root=mkdtempSync(join(tmpdir(),'paper-manage-ui-'));
  const symbols=['000001','600036'].map((code,k)=>({code,name:'股票'+k,provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:45},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10+k*10,h:11+k*10,l:9+k*10,c:10+k*10,v:1000000,amount:100000000}))}));
  const api=createPaperReplay({projectRoot:root,market:{get:()=>({symbols})},now:()=>new Date('2026-12-01T04:00:00Z')});
  let view=api.begin({source:'tdx-history',...(portfolio?{codes:['000001','600036']}:{code:'000001'}),start_date:'2026-10-21'});view=api.action({id:view.id,expected_revision:view.revision,action:'order',code:'000001',side:'buy',price:10,qty:100});
  const t=terminal();t.context.view=view;t.context.fetch=async(url,options)=>{
    try{const value=url.endsWith('/state')?api.status():api.action(JSON.parse(options.body));return{ok:true,json:async()=>value};}catch(e){return{ok:false,json:async()=>({error:e.message})};}
  };
  try{t.run('applyReplay(view);setTab("ord")');await fn({...t,api,view});}finally{rmSync(root,{recursive:true,force:true});}
}
test('order rows expose amend/delete/copy, and editor saves atomic amendment through server',()=>fixture(async t=>{
  assert.equal(t.nodes.get('orderManagement').hidden,false);assert.match(t.nodes.get('tableWrap').innerHTML,/data-act="amend-order"/);assert.match(t.nodes.get('tableWrap').innerHTML,/删除挂单/);
  t.context.oid=t.view.orders[0].id;assert.equal(t.run('editReplayOrder(oid)'),true);assert.match(t.nodes.get('btnSubmit').textContent,/保存修改/);t.nodes.get('inpQty').value='200';
  assert.equal(await t.run('submitReplayOrder()'),true);assert.equal(t.api.status().orders[0].qty,200);assert.equal(t.api.status().orders[1].qty,100);assert.equal(t.api.status().orders[1].status,'已撤单');assert.equal(t.run('replayUI.orderEditor'),null);assert.equal(t.nodes.get('orderEditCancel').hidden,true);assert.equal(t.stored.size,0);
}));
test('invalid amendment keeps editing draft and original pending reservation',()=>fixture(async t=>{
  t.context.oid=t.view.orders[0].id;t.run('editReplayOrder(oid)');t.nodes.get('inpQty').value='1000000';
  assert.equal(await t.run('submitReplayOrder()'),false);assert.equal(t.api.status().orders.length,1);assert.equal(t.api.status().orders[0].status,'待成交');assert.equal(t.run('replayUI.orderEditor.orderId'),t.view.orders[0].id);assert.match(t.nodes.get('replayStatus').textContent,/资金不足/);
}));
test('delete hides pending row and releases reserve; checkbox and restore do not recreate a pending order',()=>fixture(async t=>{
  t.context.oid=t.view.orders[0].id;assert.equal(await t.run("manageReplayOrderRecord('archive-order',oid)"),true);
  assert.equal(t.api.status().reservedCash,0);assert.match(t.nodes.get('tableWrap').innerHTML,/没有可见委托/);assert.match(t.nodes.get('overviewOrders').textContent,/0 笔待处理/);
  t.run('replayUI.showArchivedOrders=true;renderRecords()');assert.match(t.nodes.get('tableWrap').innerHTML,/data-act="restore-order"/);assert.match(t.nodes.get('tableWrap').innerHTML,/已删除/);
  assert.equal(await t.run("manageReplayOrderRecord('restore-order',oid)"),true);assert.equal(t.api.status().orders[0].status,'已撤单');assert.equal(t.api.status().orders[0].archived,false);assert.equal(t.api.status().trades.length,0);
}));
test('new-order and copy buttons only prefill until explicit submit',()=>fixture(async t=>{
  const revision=t.api.status().revision;t.context.oid=t.view.orders[0].id;assert.equal(t.run('newReplayOrderDraft(oid)'),true);assert.equal(t.nodes.get('inpQty').value,'100');assert.equal(t.api.status().revision,revision);assert.equal(t.api.status().orders.length,1);
  assert.equal(await t.run('submitReplayOrder()'),true);assert.equal(t.api.status().orders.length,2);assert.notEqual(t.api.status().orders[0].id,t.api.status().orders[1].id);
  t.run('newReplayOrderDraft()');assert.match(t.nodes.get('orderEditorStatus').textContent,/新建挂单/);assert.equal(t.api.status().orders.length,2);
}));
test('changed account revision or selected security blocks stale amendment draft',()=>fixture(async t=>{
  t.context.oid=t.view.orders[0].id;t.run('editReplayOrder(oid)');await t.run("replayAction({action:'step'})");assert.equal(t.nodes.get('btnSubmit').disabled,true);assert.match(t.nodes.get('orderEditorStatus').textContent,/已变化/);assert.equal(await t.run('submitReplayOrder()'),false);
}));
test('portfolio edit selects original stock and switching away cannot change its direction or code',()=>fixture(async t=>{
  t.run("setSymbol('600036')");t.context.oid=t.view.orders[0].id;t.run('editReplayOrder(oid)');assert.equal(t.run('state.code'),'000001');
  t.run("setSymbol('600036')");assert.equal(t.nodes.get('btnSubmit').disabled,true);assert.equal(await t.run('submitReplayOrder()'),false);assert.equal(t.api.status().orders.length,1);
  t.run("newReplayOrderDraft();setSide('buy')");t.nodes.get('inpQty').value='100';assert.equal(await t.run('submitReplayOrder()'),true);assert.equal(t.api.status().orders[0].code,'600036');
},{portfolio:true}));
test('new management helpers cannot operate from observation mode',()=>fixture(async t=>{
  t.run("replayUI.active=false;paperUX.intent='observe';renderRecords()");const revision=t.api.status().revision;t.context.oid=t.view.orders[0].id;
  assert.equal(t.nodes.get('orderManagement').hidden,true);assert.equal(t.run('editReplayOrder(oid)'),false);assert.equal(t.run('newReplayOrderDraft()'),false);assert.equal(await t.run("manageReplayOrderRecord('archive-order',oid)"),false);assert.equal(t.api.status().revision,revision);assert.equal(t.stored.size,0);
}));
