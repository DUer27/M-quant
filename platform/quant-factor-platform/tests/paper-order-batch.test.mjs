import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperReplay} from '../paper-replay.mjs';
import {terminal} from './paper-terminal-harness.mjs';
async function fixture(fn,{portfolio=true}={}) {
  const root=mkdtempSync(join(tmpdir(),'paper-batch-'));
  const symbols=['000001','600036'].map((code,k)=>({code,name:'股票'+k,provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:45},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10+k*10,h:11+k*10,l:9+k*10,c:10+k*10,v:1000000,amount:100000000}))}));
  const options={projectRoot:root,market:{get:()=>({symbols})},now:()=>new Date('2026-12-01T04:00:00Z')},api=createPaperReplay(options);
  let view=api.begin({source:'tdx-history',...(portfolio?{codes:['000001','600036']}:{code:'000001'}),start_date:'2026-10-21'});
  const act=b=>api.action({...b,id:api.status().id,expected_revision:api.status().revision});
  for(const [code,price] of portfolio?[['000001',10],['600036',20],['000001',10]]:[['000001',10],['000001',10],['000001',10]])view=act({action:'order',code,side:'buy',price,qty:100});
  const file=()=>join(root,'outputs/live-market-data/paper-replay',view.id+'.json'),t=terminal();t.context.view=view;t.context.fetch=async(url,opts)=>{try{return{ok:true,json:async()=>url.endsWith('/state')?api.status():api.action(JSON.parse(opts.body))};}catch(e){return{ok:false,json:async()=>({error:e.message})};}};
  try{t.run('applyReplay(view);setTab("ord")');await fn({...t,api,act,file,options,view});}finally{rmSync(root,{recursive:true,force:true});}
}
test('batch cancellation releases shared cash once and preserves unrelated pending order',()=>fixture(f=>{
  const v=f.api.status(),ids=v.orders.slice(0,2).map(o=>o.id),remaining=v.orders[2];
  const after=f.act({action:'batch-orders',operation:'cancel',order_ids:ids});assert.equal(after.revision,v.revision+1);assert.equal(after.reservedCash,remaining.reserve);assert.equal(after.orders.filter(o=>o.status==='已撤单').length,2);assert.equal(after.cash,v.cash);assert.equal(after.integrity.ok,true);
}));
test('invalid batch members and duplicate IDs never partially mutate the ledger',()=>fixture(f=>{
  const ids=f.api.status().orders.map(o=>o.id);f.act({action:'cancel',order_id:ids[1]});const before=readFileSync(f.file(),'utf8');
  for(const body of [{operation:'cancel',order_ids:[ids[0],ids[1]]},{operation:'archive',order_ids:[ids[0],'missing']},{operation:'cancel',order_ids:[ids[0],ids[0]]},{operation:'cancel',order_ids:[]},{operation:'bad',order_ids:[ids[0]]},{operation:'archive',order_ids:Array.from({length:101},(_,i)=>'id-'+i)}]){assert.throws(()=>f.act({action:'batch-orders',...body}));assert.equal(readFileSync(f.file(),'utf8'),before);}
}));
test('bulk archive/restoration preserve cash, trades and holdings and do not rehang orders',()=>fixture(f=>{
  let v=f.act({action:'step'});f.act({action:'order',code:'000001',side:'sell',price:10,qty:100});v=f.api.status();const ids=v.orders.map(o=>o.id),cash=v.cash,trades=v.trades,positions=v.positions;
  v=f.act({action:'batch-orders',operation:'archive',order_ids:ids});assert.equal(v.orders.every(o=>o.archived),true);assert.equal(v.orders.some(o=>o.status==='待成交'),false);assert.equal(v.cash,cash);for(const code of v.codes){assert.equal(v.positions[code].qty,positions[code].qty);assert.equal(v.positions[code].cost,positions[code].cost);assert.equal(v.positions[code].reservedShares,0);}assert.deepEqual(v.trades,trades);assert.equal(v.integrity.ok,true);
  v=f.act({action:'batch-orders',operation:'restore',order_ids:ids});assert.equal(v.orders.some(o=>o.archived),false);assert.equal(v.orders.some(o=>o.status==='待成交'),false);assert.equal(v.integrity.ok,true);
}));
test('batch selling releases reservations per symbol and is guarded by account version',()=>fixture(f=>{
  f.act({action:'step'});let v=f.act({action:'order',code:'000001',side:'sell',price:10,qty:100});v=f.act({action:'order',code:'600036',side:'sell',price:20,qty:100});const ids=v.orders.filter(o=>o.status==='待成交').map(o=>o.id),old={id:v.id,expected_revision:v.revision,action:'batch-orders',operation:'cancel',order_ids:ids};
  v=f.act({action:'batch-orders',operation:'cancel',order_ids:ids});assert.equal(v.positions['000001'].reservedShares,0);assert.equal(v.positions['600036'].reservedShares,0);assert.throws(()=>f.api.action(old),/状态已变化/);assert.equal(v.integrity.ok,true);
}));
test('single-stock batch cancelling existing pending orders works without touching fills',()=>fixture(f=>{
  const before=f.api.status(),v=f.act({action:'batch-orders',operation:'cancel',order_ids:before.orders.map(o=>o.id)});assert.equal(v.reservedCash,0);assert.equal(v.orders.length,3);assert.equal(v.trades.length,0);assert.equal(v.integrity.ok,true);
},{portfolio:false}));
test('UI filtering narrows order rows and clearing filters never changes account',()=>fixture(f=>{
  const revision=f.api.status().revision;f.run("replayUI.orderFilter.symbol='600036';renderRecords()");assert.equal(f.run('visibleReplayOrders().length'),1);assert.match(f.nodes.get('tableWrap').innerHTML,/600036/);assert.doesNotMatch(f.nodes.get('tableWrap').innerHTML,/000001/);
  f.run("replayUI.orderFilter.status='已成交';renderRecords()");assert.match(f.nodes.get('tableWrap').innerHTML,/当前筛选无匹配/);f.run("replayUI.orderFilter={status:'all',symbol:'all',side:'all'};clearOrderSelection()");assert.equal(f.run('visibleReplayOrders().length'),3);assert.equal(f.api.status().revision,revision);assert.equal(f.stored.size,0);
}));
test('selected rows are confined to visible results and reset after version change',()=>fixture(f=>{
  f.context.ids=f.view.orders.map(o=>o.id);f.run("replayUI.selectedOrderIds=ids;replayUI.orderFilter.symbol='600036';renderRecords()");assert.equal(f.run('replayUI.selectedOrderIds.length'),1);assert.equal(f.nodes.get('orderSelectVisible').checked,true);assert.equal(f.nodes.get('orderBatchCancel').disabled,false);
  const v=f.act({action:'step'});f.context.newView=v;f.run('applyReplay(newView)');assert.equal(f.run('replayUI.selectedOrderIds.length'),0);assert.equal(f.nodes.get('orderBatchCancel').disabled,true);
}));

test('batch impact preview is read only and matches the final reservation release',()=>fixture(f=>{
  const before=f.api.status(),ids=before.orders.slice(0,2).map(o=>o.id),bytes=readFileSync(f.file(),'utf8');
  const result=f.act({action:'preview-batch-orders',operation:'cancel',order_ids:ids});assert.equal(readFileSync(f.file(),'utf8'),bytes);assert.equal(result.revision,before.revision);assert.equal(result.batchPreview.count,2);assert.equal(result.batchPreview.pendingCount,2);assert.equal(result.batchPreview.endedCount,0);
  const after=f.act({action:'batch-orders',operation:'cancel',order_ids:ids});assert.equal(Math.round(result.batchPreview.releasedCash*100),Math.round(before.reservedCash*100)-Math.round(after.reservedCash*100));assert.equal(result.batchPreview.afterAvailableCash,after.availableCash);assert.equal(after.orderOperations.at(-1).count,2);assert.equal(after.orderOperations.at(-1).operation,'cancel');
}));
test('preview reports sell reservation release by code, and restore never locks cash',()=>fixture(f=>{
  f.act({action:'step'});for(const [code,price] of [['000001',10],['600036',20]])f.act({action:'order',code,side:'sell',price,qty:100});
  let v=f.api.status(),ids=v.orders.filter(o=>o.status==='待成交').map(o=>o.id);const p=f.act({action:'preview-batch-orders',operation:'archive',order_ids:ids}).batchPreview;assert.deepEqual(p.releasedShares,{'600036':100,'000001':100});assert.equal(p.releasedCash,0);
  f.act({action:'batch-orders',operation:'archive',order_ids:ids});const restore=f.act({action:'preview-batch-orders',operation:'restore',order_ids:ids}).batchPreview;assert.equal(restore.releasedCash,0);assert.deepEqual(restore.releasedShares,{});v=f.act({action:'batch-orders',operation:'restore',order_ids:ids});assert.equal(v.orders.some(o=>o.status==='待成交'),false);assert.equal(v.integrity.ok,true);
}));
test('operation history persists, exports and refuses corrupt associations',()=>fixture(f=>{
  let v=f.api.status();assert.equal(v.orderOperations.length,3);assert.ok(v.orderOperations.every(l=>l.operation==='new'));const ids=v.orders.map(o=>o.id);v=f.act({action:'batch-orders',operation:'cancel',order_ids:ids});
  assert.equal(v.orderOperations.length,4);assert.equal(v.orderOperations.at(-1).resultRevision,v.revision);assert.deepEqual(createPaperReplay(f.options).status().orderOperations,v.orderOperations);assert.deepEqual(f.api.exportAccount().account.orderOperations,v.orderOperations);
  const file=f.file(),raw=JSON.parse(readFileSync(file,'utf8'));raw.orderOperations.at(-1).orderIds=['missing'];writeFileSync(file,JSON.stringify(raw));assert.equal(f.api.status().integrity.ok,false);assert.throws(()=>f.act({action:'step'}),/核对失败/);
}));
test('batch UI preview has no side effects; execute commits once and adds visible history',()=>fixture(async f=>{
  f.context.ids=f.view.orders.slice(0,2).map(o=>o.id);f.run('replayUI.selectedOrderIds=ids;renderRecords()');const revision=f.api.status().revision;
  assert.equal(await f.run("previewOrderBatch('cancel')"),true);assert.equal(f.api.status().revision,revision);assert.equal(f.nodes.get('orderBatchReview').hidden,false);assert.match(f.nodes.get('orderBatchImpact').textContent,/预计释放资金/);assert.equal(f.nodes.get('orderBatchExecute').disabled,false);
  assert.equal(await f.run('submitOrderBatch()'),true);assert.equal(f.api.status().orders.filter(o=>o.status==='已撤单').length,2);assert.equal(f.api.status().revision,revision+1);assert.equal(f.run('replayUI.selectedOrderIds.length'),0);assert.equal(f.nodes.get('orderBatchReview').hidden,true);assert.match(f.nodes.get('orderOperationsLog').innerHTML,/撤单/);assert.equal(await f.run('submitOrderBatch()'),false);assert.equal(f.api.status().revision,revision+1);
}));
test('changed selection or revised account invalidates batch preview and blocks stale execute',()=>fixture(async f=>{
  f.context.ids=f.view.orders.map(o=>o.id);f.run('replayUI.selectedOrderIds=ids;renderRecords()');await f.run("previewOrderBatch('archive')");f.run('replayUI.selectedOrderIds=ids.slice(0,1);renderRecords()');assert.equal(f.nodes.get('orderBatchExecute').disabled,true);assert.equal(await f.run('submitOrderBatch()'),false);
  await f.run("previewOrderBatch('archive')");await f.run("replayAction({action:'step'})");assert.equal(f.nodes.get('orderBatchReview').hidden,true);assert.equal(await f.run('submitOrderBatch()'),false);assert.equal(f.api.status().orders.some(o=>o.archived),false);
}));
test('archived selection allows only restore preview; canceling preview never restores records',()=>fixture(async f=>{
  const ids=f.view.orders.map(o=>o.id);f.act({action:'batch-orders',operation:'archive',order_ids:ids});f.context.updated=f.api.status();f.context.ids=ids;f.run('applyReplay(updated);replayUI.showArchivedOrders=true;replayUI.selectedOrderIds=ids;setTab("ord")');
  assert.equal(f.nodes.get('orderBatchRestore').disabled,false);assert.equal(f.nodes.get('orderBatchCancel').disabled,true);assert.equal(f.nodes.get('orderBatchArchive').disabled,true);const revision=f.api.status().revision;
  assert.equal(await f.run("previewOrderBatch('restore')"),true);assert.match(f.nodes.get('orderBatchImpact').textContent,/不重新挂单/);f.run('replayUI.batchPreview=null;renderOrderBatchControls()');assert.equal(f.api.status().revision,revision);assert.equal(f.api.status().orders.every(o=>o.archived),true);
  await f.run("previewOrderBatch('restore')");assert.equal(await f.run('submitOrderBatch()'),true);assert.equal(f.api.status().orders.some(o=>o.archived),false);assert.equal(f.api.status().orders.some(o=>o.status==='待成交'),false);
}));
test('batch controls stay closed outside historical replay',()=>fixture(async f=>{
  f.context.ids=f.view.orders.map(o=>o.id);f.run('replayUI.selectedOrderIds=ids;replayUI.active=false;renderReplayControls();renderRecords()');const revision=f.api.status().revision;assert.equal(f.nodes.get('orderBatchControls').hidden,true);assert.equal(f.nodes.get('orderBatchReview').hidden,true);assert.equal(await f.run("previewOrderBatch('cancel')"),false);assert.equal(await f.run('submitOrderBatch()'),false);assert.equal(f.api.status().revision,revision);assert.equal(f.stored.size,0);
}));
