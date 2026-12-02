import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {terminal} from './paper-terminal-harness.mjs';
import {createPaperReplay} from '../paper-replay.mjs';
async function fixture(run) {
  const root=mkdtempSync(join(tmpdir(),'paper-overview-'));
  const symbol={code:'000001',name:'平安银行',provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:40},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10,h:11,l:9,c:10,v:100000,amount:100000000}))};
  const api=createPaperReplay({projectRoot:root,market:{get:()=>({symbols:[symbol]})},now:()=>new Date('2026-12-01T04:00:00Z')});
  let view=api.begin({source:'tdx-history',code:'000001',start_date:'2026-10-21'});
  view=api.action({id:view.id,expected_revision:view.revision,action:'order',side:'buy',price:10,qty:100});
  const t=terminal(),requests=[];t.context.view=view;t.context.saved=view;
  t.load({meta:{mode:'tdx-history'},symbols:[symbol],defaultSymbol:symbol.code});
  t.context.fetch=async(url,opts)=>{
    requests.push({url,method:opts?.method||'GET'});assert.equal(opts?.method||'GET','GET','Overview must not mutate accounts');
    return {ok:true,json:async()=>url.endsWith('/accounts')?api.accounts():api.status()};
  };
  try{await run({...t,api,requests,view});}finally{rmSync(root,{recursive:true,force:true});}
}
test('persistent overview shows saved history separately while observation trading stays hidden',()=>fixture(async t=>{
  t.run('bindReplayUI()');await new Promise(r=>setImmediate(r));
  assert.match(t.nodes.get('overviewAccount').textContent,/平安银行/);assert.match(t.nodes.get('overviewScope').textContent,/行情观察.*已保存历史/);
  assert.equal(t.nodes.get('overviewOrders').textContent,'1 笔待处理');assert.match(t.nodes.get('overviewIntegrity').textContent,/核对通过/);assert.equal(t.nodes.get('overviewInstructions').textContent,'接收已关闭');
  assert.equal(t.nodes.get('executionDock').hidden,true);assert.equal(t.nodes.get('replayWorkflow').hidden,true);assert.equal(t.nodes.get('overviewContinue').disabled,false);assert.equal(t.api.status().revision,t.view.revision);assert.equal(t.stored.size,0);
}));
test('overview entry opens the selected instruction and order panels without posting or advancing',()=>fixture(async t=>{
  await t.run('refreshPaperOverview()');await t.run("openPaperFeature('instructions')");
  assert.equal(t.nodes.get('externalInstructions').open,true);assert.equal(t.nodes.get('externalInstructions').hidden,false);assert.equal(t.nodes.get('instructionToggle').textContent,'开启外部指令接收');
  await t.run("openPaperFeature('orders')");assert.equal(t.run('state.tab'),'ord');assert.equal(t.nodes.get('executionDock').hidden,false);assert.equal(t.api.status().revision,t.view.revision);assert.equal(t.api.status().trades.length,0);assert.equal(t.stored.size,0);
}));
test('overview account management opens archive controls with read-only requests',()=>fixture(async t=>{
  await t.run("openPaperFeature('management')");assert.equal(t.nodes.get('accountManagement').open,true);assert.equal(t.nodes.get('replayWorkflow').hidden,false);assert.match(t.nodes.get('accountSelect').innerHTML,/平安银行/);
  assert.equal(t.api.status().revision,t.view.revision);assert.equal(t.run('replayUI.active'),false);assert.ok(t.requests.every(r=>r.method==='GET'));
}));
test('read failure preserves cached counts but removes healthy mark and offers refresh',()=>fixture(async t=>{
  await t.run('refreshPaperOverview()');t.context.fetch=async()=>{throw Error('连接中断');};await t.run('refreshPaperOverview()');
  assert.equal(t.nodes.get('overviewOrders').textContent,'1 笔待处理');assert.equal(t.nodes.get('overviewIntegrity').textContent,'状态待刷新');assert.equal(t.nodes.get('overviewIntegrityCard').dataset.tone,'warn');assert.match(t.nodes.get('overviewScope').textContent,/上次读取/);assert.equal(t.nodes.get('overviewContinue').disabled,true);assert.equal(t.nodes.get('overviewRefresh').disabled,false);
}));
test('empty accounts and integrity/recovery states use real server evidence without fake zeroes',()=>fixture(async t=>{
  t.context.fetch=async()=>({ok:true,json:async()=>({available:false})});await t.run('refreshPaperOverview()');assert.equal(t.nodes.get('overviewAccount').textContent,'尚未创建');assert.equal(t.nodes.get('overviewOrders').textContent,'—');assert.equal(t.nodes.get('overviewContinue').disabled,true);
  t.run("replayUI.saved={...saved,integrity:{ok:false,errors:['余额异常']}};renderPaperOverview()");assert.equal(t.nodes.get('overviewIntegrityCard').dataset.tone,'error');assert.match(t.nodes.get('overviewNotice').textContent,/异常/);
  t.run("replayUI.saved={...saved,recovery:{fromAccountId:'original'}};renderPaperOverview()");assert.match(t.nodes.get('overviewNotice').textContent,/修复副本.*1 笔/);
}));
test('late overview GET cannot overwrite a newer action response',()=>fixture(async t=>{
  let resolve;t.context.fetch=()=>new Promise(r=>{resolve=r;});const pending=t.run('refreshPaperOverview()');
  t.context.newer={...t.view,revision:t.view.revision+1};t.run('applyReplay(newer)');resolve({ok:true,json:async()=>t.view});await pending;
  assert.equal(t.run('replayUI.saved.revision'),t.view.revision+1);assert.equal(t.nodes.get('overviewRefresh').disabled,false);
}));
