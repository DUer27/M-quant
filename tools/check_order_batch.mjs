// Production files are read-only; all batch actions run on disposable copies.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperReplay} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/order-batch');mkdirSync(out,{recursive:true});
function protect(){const result={};const walk=dir=>{if(!existsSync(dir))return;for(const entry of readdirSync(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory())walk(path);else result[relative(root,path)]=createHash('sha256').update(readFileSync(path)).digest('hex');}};for(const p of ['outputs/live-market-data/paper-replay','platform/quant-factor-platform/config','outputs/live-market-data/tdx-history/cache','outputs/live-market-data/tdx-local','outputs/live-market-data/intraday-trial/validation'])walk(join(root,p));return result;}
if(process.argv.includes('--snapshot')){const before=protect();writeFileSync(join(out,'before.json'),JSON.stringify(before,null,2));console.log(JSON.stringify({protectedFiles:Object.keys(before).length}));process.exit(0);}
const get=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.json();};
const before=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));assert.deepEqual(protect(),before);
const original=await get('/paper/api/replay/state'),automatic=await get('/market-data-api/intraday/status?light=1'),market=await get('/paper/api/market?source=tdx-history');
const html=await(await fetch(base+'/paper/')).text();for(const id of ['orderFilterStatus','orderFilterSymbol','orderFilterSide','orderBatchCancel','orderBatchArchive','orderBatchRestore','orderBatchReview','orderOperationsLog'])assert.match(html,new RegExp('id="'+id+'"'));
for(const action of ['batch-orders','preview-batch-orders']) {
  const r=await fetch(base+'/paper/api/replay/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,id:original.id,expected_revision:original.revision,operation:'cancel',order_ids:['not-a-real-order']})});assert.equal(r.status,400);
}
const temp=mkdtempSync(join(tmpdir(),'mquant-batch-copy-')),results=[];
try {
  const runtime=join(temp,'outputs/live-market-data/paper-replay');mkdirSync(runtime,{recursive:true});
  writeFileSync(join(runtime,'active.json'),JSON.stringify({id:original.id}));writeFileSync(join(runtime,original.id+'.json'),readFileSync(join(root,'outputs/live-market-data/paper-replay',original.id+'.json')));
  const api=createPaperReplay({projectRoot:temp,market:{get:()=>market}}),t=terminal();let account=api.status();
  const copyAction=body=>api.action({...body,id:api.status().id,expected_revision:api.status().revision});
  const archived=account.orders.filter(o=>o.archived).slice(0,3).map(o=>o.id),sourcePending=account.orders.filter(o=>o.status==='待成交').length;
  if(archived.length) {
    const p=copyAction({action:'preview-batch-orders',operation:'restore',order_ids:archived});assert.equal(p.batchPreview.releasedCash,0);
    const restored=copyAction({action:'batch-orders',operation:'restore',order_ids:archived});assert.equal(restored.orders.filter(o=>o.status==='待成交').length,sourcePending);
    copyAction({action:'batch-orders',operation:'archive',order_ids:archived});
  }
  let seededPending=0;
  while(api.status().orders.filter(o=>o.status==='待成交'&&!o.archived).length<5) {
    const current=api.status(),stock=current.feed.symbols.find(s=>!current.valuations?.find(v=>v.code===s.code)?.stale);
    copyAction({action:'order',code:stock.code,side:'buy',price:stock.quote.last,qty:100});seededPending++;
  }
  account=api.status();const pending=account.orders.filter(o=>o.status==='待成交'&&!o.archived),baselineLogCount=account.orderOperations.length;
  t.context.view=account;t.context.fetch=async(url,opts)=>{try{const value=url.endsWith('/state')?api.status():api.action(JSON.parse(opts.body));return{ok:true,json:async()=>value};}catch(e){return{ok:false,json:async()=>({error:e.message})};}};
  t.run('applyReplay(view);setTab("ord");bindReplayUI()');await new Promise(r=>setImmediate(r));
  async function batch(ids,operation) {
    t.context.ids=ids;t.run('replayUI.selectedOrderIds=ids;renderRecords()');const file=join(runtime,api.status().id+'.json'),bytes=readFileSync(file,'utf8'),revision=api.status().revision;
    assert.equal(await t.run(`previewOrderBatch('${operation}')`),true);assert.equal(readFileSync(file,'utf8'),bytes);assert.equal(api.status().revision,revision);assert.equal(t.nodes.get('orderBatchReview').hidden,false);
    assert.equal(await t.run('submitOrderBatch()'),true);assert.equal(api.status().revision,revision+1);assert.equal(api.status().integrity.ok,true);
  }
  await batch(pending.slice(0,3).map(o=>o.id),'cancel');await batch(pending.slice(3,5).map(o=>o.id),'archive');
  t.run('replayUI.showArchivedOrders=true;renderRecords()');await batch(pending.slice(3,5).map(o=>o.id),'restore');
  account=api.status();assert.equal(account.orders.filter(o=>o.status==='待成交').length,pending.length-5);assert.equal(account.cash,original.cash);assert.deepEqual(account.trades,original.trades);assert.equal(account.orderOperations.length-baselineLogCount,3);assert.match(t.nodes.get('orderOperationsLog').innerHTML,/恢复显示/);t.flush();t.balanced();assert.equal(t.stored.size,0);
  results.push({mode:'existing-account-copy',productionPending:sourcePending,existingArchivedRestoredForCheck:archived.length,temporaryPendingCreated:seededPending,startingTestPending:pending.length,cancelled:3,archivedThenRestored:2,endingPending:account.orders.filter(o=>o.status==='待成交').length,readOnlyPreviews:3,operationLogsAdded:3,integrity:true});
  let v=api.begin({source:'tdx-history',codes:['000001','600036','600519'],expected_id:account.id,expected_revision:account.revision});const act=body=>v=api.action({...body,id:v.id,expected_revision:v.revision});
  for(const code of v.codes){const stock=v.feed.symbols.find(s=>s.code===code);act({action:'order',code,side:'buy',price:Math.round(stock.quote.last*1.05*100)/100,qty:100});}
  const bids=v.orders.map(o=>o.id),preview=act({action:'preview-batch-orders',operation:'cancel',order_ids:bids}).batchPreview;assert.equal(preview.count,3);assert.equal(preview.afterReservedCash,0);assert.equal(api.status().orders.filter(o=>o.status==='待成交').length,3);
  act({action:'step'});const filled=v.trades.length;assert.ok(filled>0);
  for(const p of Object.values(v.positions).filter(p=>p.qty>=100)){const stock=v.feed.symbols.find(s=>s.code===p.code);act({action:'order',code:p.code,side:'sell',price:stock.quote.last,qty:100});}
  const ids=v.orders.filter(o=>o.status==='待成交').map(o=>o.id),impact=act({action:'preview-batch-orders',operation:'archive',order_ids:ids}).batchPreview;
  assert.equal(Object.values(impact.releasedShares).reduce((n,qty)=>n+qty,0),ids.length*100);act({action:'batch-orders',operation:'archive',order_ids:ids});assert.ok(Object.values(v.positions).every(p=>p.reservedShares===0));
  const ledger=api.exportAccount();assert.deepEqual(ledger.account.orderOperations,v.orderOperations);assert.equal(ledger.integrity.ok,true);assert.deepEqual(createPaperReplay({projectRoot:temp,market:{get(){throw Error('pinned snapshot only');}}}).status(),v);
  results.push({mode:'three-stock-portfolio',buyOrders:3,modelFills:filled,sellReservationsReleased:ids.length*100,operationLogs:v.orderOperations.length,exportAndRestartChecked:true,integrity:true});
}finally{rmSync(temp,{recursive:true,force:true});}
assert.deepEqual(protect(),before);assert.deepEqual(await get('/paper/api/replay/state'),original);assert.equal((await get('/market-data-api/intraday/status?light=1')).automatic_enabled,automatic.automatic_enabled);
const report={ok:true,checkedAt:new Date().toISOString(),results,protectedFiles:Object.keys(before).length,userAccountWrites:0,newCollectionRequests:0,automaticEnabled:automatic.automatic_enabled,liveExecutionAllowed:false,visualAcceptance:false};writeFileSync(join(out,'selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
