import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {terminal} from './paper-terminal-harness.mjs';
import {createPaperReplay} from '../paper-replay.mjs';
const plain=value=>JSON.parse(JSON.stringify(value));
async function fixture(fn,{portfolio=false}={}) {
  const root=mkdtempSync(join(tmpdir(),'paper-order-close-'));
  const symbols=['000001','600036'].map((code,k)=>({code,name:'股票'+k,provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:45},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10+k*10,h:11+k*10,l:9+k*10,c:10+k*10,v:1000000,amount:100000000}))}));
  const options={projectRoot:root,market:{get:()=>({symbols})},now:()=>new Date('2026-12-01T04:00:00Z')},api=createPaperReplay(options);
  const view=api.begin({source:'tdx-history',...(portfolio?{codes:['000001','600036']}:{code:'000001'}),start_date:'2026-10-21'}),act=b=>api.action({...b,id:api.status().id,expected_revision:api.status().revision});
  const t=terminal();t.context.view=view;t.context.fetch=async(url,opts)=>{try{const value=url.endsWith('/state')?api.status():api.action(JSON.parse(opts.body));return {ok:true,json:async()=>value};}catch(e){return {ok:false,json:async()=>({error:e.message})};}};
  try{t.run('applyReplay(view);setTab("ord")');await fn({...t,api,act,options,root});}finally{rmSync(root,{recursive:true,force:true});}
}
const samples=()=>[
  {id:'manual-1',code:'000001',name:'平安银行',side:'buy',price:10,qty:100,status:'已成交',submittedDate:'2026-10-21',reserve:0},
  {id:'strategy-1',code:'000001',name:'平安银行',side:'sell',price:11,qty:100,status:'待成交',submittedDate:'2026-10-22',strategyId:'ma5-20.v1',reserve:0},
  {id:'external-1',code:'600036',name:'招商银行',side:'buy',price:20,qty:100,status:'已撤单',submittedDate:'2026-10-23',strategyId:'other',instructionId:'signal-abc',reserve:0,archived:true},
];
test('date range is inclusive and source/search filters compose without mutating records',()=>{
  const t=terminal(),orders=samples();t.context.rows=orders;const before=JSON.stringify(orders);
  t.run("globalThis.filtered=filterReplayOrderRows(rows,{...defaultOrderFilter(),from:'2026-10-21',to:'2026-10-22',source:'manual',query:'平安'},false)");assert.equal(t.run('filtered.length'),1);assert.equal(t.run('filtered[0].id'),'manual-1');
  assert.equal(t.run("filterReplayOrderRows(rows,{...defaultOrderFilter(),source:'external',query:'SIGNAL-ABC'},true).length"),1);assert.equal(JSON.stringify(orders),before);
});
test('invalid dates and reversed ranges produce clear empty/filter/export errors',()=>fixture(t=>{
  for(const value of [{from:'2026-02-30'},{from:'2026-10-22',to:'2026-10-21'},{to:'wrong'}]) {
    t.context.filter=value;t.run('replayUI.orderFilter={...defaultOrderFilter(),...filter};renderRecords()');assert.match(t.nodes.get('tableWrap').innerHTML,/日期/);assert.equal(t.nodes.get('orderExportJson').disabled,true);assert.throws(()=>t.run("currentReplayOrderReport('json')"),/日期/);
  }
}));
test('deleted-only filter includes archived records even with include-deleted unchecked',()=>{
  const t=terminal();t.context.rows=samples();assert.equal(t.run("filterReplayOrderRows(rows,{...defaultOrderFilter(),status:'archived'},false)[0].id"),'external-1');assert.equal(t.run('filterReplayOrderRows(rows,defaultOrderFilter(),false).length'),2);
});
test('JSON report matches selected orders, preserves codes and excludes future bars and unmatched orders',()=>{
  const t=terminal();t.context.value={id:'account',revision:5,date:'2026-10-23',orders:samples(),trades:[{id:'manual-1',qty:100}],orderOperations:[],feed:{future:'DO NOT EXPORT'}};
  const report=plain(t.run("buildReplayOrderReport(value,{...defaultOrderFilter(),source:'manual'},false)")),data=JSON.parse(report.content);
  assert.equal(report.count,1);assert.equal(data.orders[0].code,'000001');assert.equal(data.trades.length,1);assert.equal(data.account.revision,5);assert.equal(data.feed,undefined);assert.equal(data.liveExecutionAllowed,false);assert.equal(report.content.includes('DO NOT EXPORT'),false);assert.equal(report.content.includes('external-1'),false);
});
test('CSV escapes commas, quotes, newlines and formula-like text without changing numeric price values',()=>{
  const t=terminal();const order={...samples()[0],name:'=SUM(1,2)',note:'line "one"\nnext',price:10.25};t.context.value={id:'account',revision:1,date:'2026-10-21',orders:[order],trades:[]};
  const result=plain(t.run("buildReplayOrderReport(value,defaultOrderFilter(),false,{format:'csv'})"));assert.ok(result.content.startsWith('\uFEFF'));assert.ok(result.content.includes('"\'=SUM(1,2)"'));assert.ok(result.content.includes('"line ""one""\nnext"'));assert.ok(result.content.includes('"10.25"'));assert.ok(result.content.includes('"000001"'));
});
test('filtered operation export identifies whole-batch impact and excludes unmatched row details',()=>{
  const t=terminal();t.context.value={id:'account',revision:5,date:'2026-10-23',orders:samples(),trades:[],orderOperations:[{id:'log',operation:'cancel',at:'2026-12-01T04:00:00Z',date:'2026-10-23',resultRevision:5,count:2,orderIds:['manual-1','external-1'],rows:samples().filter(o=>o.id!=='strategy-1'),releasedCash:3000}]};
  const report=JSON.parse(t.run("buildReplayOrderReport(value,{...defaultOrderFilter(),source:'manual'},false).content"));assert.deepEqual(report.operations[0].matchingOrderIds,['manual-1']);assert.equal(report.operations[0].matchingRows.length,1);assert.equal(report.operations[0].originalOperationCount,2);assert.equal(report.operations[0].releasedCashForWholeOperation,3000);assert.match(report.operations[0].financialImpactScope,/整次/);assert.equal(JSON.stringify(report).includes('external-1'),false);
});
test('details trace multiple amendments with original quantities and fill, without modifying account',()=>fixture(t=>{
  let v=t.act({action:'order',side:'buy',price:10,qty:100}),original=v.orders[0].id;v=t.act({action:'amend-order',order_id:original,price:10,qty:200});v=t.act({action:'amend-order',order_id:v.orders[0].id,price:10,qty:300});v=t.act({action:'step'});t.context.updated=v;t.context.oid=original;t.run('applyReplay(updated);viewReplayOrderDetail(oid)');
  const detail=plain(t.run('buildReplayOrderDetails(replayUI.current,oid)'));assert.deepEqual(detail.chain.map(o=>o.qty),[100,200,300]);assert.equal(detail.trades.length,1);assert.equal(detail.trades[0].qty,300);assert.match(t.nodes.get('orderDetailsContent').innerHTML,/100股/);assert.match(t.nodes.get('orderDetailsContent').innerHTML,/300股/);assert.equal(t.api.status().revision,v.revision);assert.equal(t.nodes.get('orderDetailsPanel').open,true);
}));
test('downloading uses the current filter and local file data without an API write',()=>fixture(async t=>{
  let v=t.act({action:'order',side:'buy',price:10,qty:100});t.context.updated=v;t.run('applyReplay(updated);setTab("ord")');const revision=v.revision,blobs=[],links=[];
  t.context.Blob=Blob;t.context.URL={createObjectURL:blob=>{blobs.push(blob);return 'blob:local-report';},revokeObjectURL(){}};
  t.context.document.createElement=()=>({click(){links.push({href:this.href,download:this.download});}});
  assert.equal(t.run("downloadReplayOrderReport('json')"),true);assert.equal(links.length,1);assert.match(links[0].download,/paper-orders-.*\.json/);assert.equal(JSON.parse(await blobs[0].text()).orders.length,1);assert.equal(t.api.status().revision,revision);assert.match(t.nodes.get('orderManagementStatus').textContent,/仅导出，不修改/);assert.equal(t.stored.size,0);
}));
test('old operation-free history has honest detail state, and observation mode cannot export',()=>fixture(t=>{
  const v=t.act({action:'order',side:'buy',price:10,qty:100});t.context.updated={...v,orderOperations:[]};t.context.oid=v.orders[0].id;t.run('applyReplay(updated);viewReplayOrderDetail(oid)');assert.match(t.nodes.get('orderDetailsContent').innerHTML,/旧历史不补造/);
  t.run("replayUI.active=false;paperUX.intent='observe';renderReplayControls()");assert.equal(t.nodes.get('orderDetailsPanel').hidden,true);assert.throws(()=>t.run("currentReplayOrderReport('json')"),/先进入/);assert.equal(t.run('viewReplayOrderDetail(oid)'),false);
}));
test('amend cycles or backward creation links fail ledger checks',()=>fixture(t=>{
  let v=t.act({action:'order',side:'buy',price:10,qty:100});v=t.act({action:'amend-order',order_id:v.orders[0].id,price:10,qty:200});
  const file=join(t.root,'outputs/live-market-data/paper-replay',v.id+'.json'),raw=JSON.parse(readFileSync(file,'utf8'));raw.orders[0].status='已撤单';raw.orders[0].reserve=0;raw.orders[0].replacementOrderId=raw.orders[1].id;raw.orders[1].replacesOrderId=raw.orders[0].id;writeFileSync(file,JSON.stringify(raw));assert.equal(t.api.status().integrity.ok,false);assert.throws(()=>t.act({action:'step'}),/核对失败/);
}));
for(const portfolio of [false,true])test((portfolio?'portfolio':'single')+' complete manual order lifecycle and final report reconcile after restart',()=>fixture(async t=>{
  t.run('newReplayOrderDraft()');t.nodes.get('inpQty').value='100';assert.equal(await t.run('submitReplayOrder()'),true);const original=t.api.status().orders[0].id;t.context.oid=original;t.run('editReplayOrder(oid)');t.nodes.get('inpQty').value='200';assert.equal(await t.run('submitReplayOrder()'),true);
  const amended=t.api.status().orders[0].id;t.context.amended=amended;assert.equal(await t.run("manageReplayOrderRecord('archive-order',amended)"),true);assert.equal(await t.run("manageReplayOrderRecord('restore-order',amended)"),true);assert.equal(t.api.status().orders[0].status,'已撤单');
  t.run('newReplayOrderDraft(amended)');assert.equal(await t.run('submitReplayOrder()'),true);const cancelId=t.api.status().orders[0].id;assert.equal(await t.run("replayAction({action:'cancel',order_id:replayUI.current.orders[0].id})"),true);
  t.run('newReplayOrderDraft()');assert.equal(await t.run('submitReplayOrder()'),true);t.run('replayUI.selectedOrderIds=[replayUI.current.orders[0].id];renderRecords()');assert.equal(await t.run("previewOrderBatch('archive')"),true);assert.equal(await t.run('submitOrderBatch()'),true);
  t.run("replayUI.showArchivedOrders=true;replayUI.orderFilter=defaultOrderFilter();renderRecords()");const report=JSON.parse(t.run("currentReplayOrderReport('json').content")),final=t.api.status();assert.equal(report.orders.length,final.orders.length);assert.equal(final.orders.find(o=>o.id===cancelId).status,'已撤单');assert.equal(final.reservedCash,0);assert.equal(final.cash,final.initialCash);assert.equal(final.trades.length,0);assert.equal(final.integrity.ok,true);assert.deepEqual(createPaperReplay(t.options).status(),final);assert.equal(t.stored.size,0);t.flush();t.balanced();
},{portfolio}));
