// Test on a copy of the existing user's pending orders, never the live ledger.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperReplay} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/order-management');mkdirSync(out,{recursive:true});
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
function protect(){const result={};const walk=dir=>{if(!existsSync(dir))return;for(const entry of readdirSync(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory())walk(path);else result[relative(root,path)]=hash(path);}};for(const p of ['outputs/live-market-data/paper-replay','platform/quant-factor-platform/config','outputs/live-market-data/tdx-history/cache','outputs/live-market-data/tdx-local','outputs/live-market-data/intraday-trial/validation'])walk(join(root,p));return result;}
if(process.argv.includes('--snapshot')){const before=protect();writeFileSync(join(out,'before.json'),JSON.stringify(before,null,2));console.log(JSON.stringify({protectedFiles:Object.keys(before).length}));process.exit(0);}
const get=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.json();};
const before=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));assert.deepEqual(protect(),before);
const original=await get('/paper/api/replay/state'),automatic=await get('/market-data-api/intraday/status?light=1'),market=await get('/paper/api/market?source=tdx-history');
const html=await(await fetch(base+'/paper/')).text();for(const id of ['orderNew','orderShowRemoved','orderEditorStatus','orderEditCancel'])assert.match(html,new RegExp('id="'+id+'"'));
const invalid=await fetch(base+'/paper/api/replay/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:original.id,expected_revision:original.revision,action:'amend-order',order_id:'not-an-order',price:10,qty:100})});assert.equal(invalid.status,400);
const temporary=mkdtempSync(join(tmpdir(),'mquant-order-copy-')),results=[];
try {
  const runtime=join(temporary,'outputs/live-market-data/paper-replay');mkdirSync(runtime,{recursive:true});
  writeFileSync(join(runtime,'active.json'),JSON.stringify({id:original.id}));
  writeFileSync(join(runtime,original.id+'.json'),readFileSync(join(root,'outputs/live-market-data/paper-replay',original.id+'.json')));
  const api=createPaperReplay({projectRoot:temporary,market:{get:()=>market}});
  const pending=api.status().orders.filter(o=>o.status==='待成交'&&!o.strategyId&&!o.instructionId);assert.ok(pending.length>=2,'Need two copied manual pending orders');
  const t=terminal();t.context.view=api.status();t.context.fetch=async(url,opts)=>{
    try{const value=url.endsWith('/state')?api.status():api.action(JSON.parse(opts.body));return{ok:true,json:async()=>value};}catch(e){return{ok:false,json:async()=>({error:e.message})};}
  };
  t.run('applyReplay(view);setTab("ord")');t.context.orderId=pending[0].id;const version=api.status().revision;
  assert.equal(t.run('editReplayOrder(orderId)'),true);assert.equal(api.status().revision,version);
  t.nodes.get('inpQty').value=String(pending[0].qty+100);assert.equal(await t.run('submitReplayOrder()'),true);
  const amended=api.status().orders[0];assert.equal(api.status().orders.find(o=>o.id===pending[0].id).status,'已撤单');assert.equal(amended.qty,pending[0].qty+100);
  t.context.removedId=pending[1].id;assert.equal(await t.run("manageReplayOrderRecord('archive-order',removedId)"),true);assert.equal(api.status().orders.find(o=>o.id===pending[1].id).archived,true);
  t.run('replayUI.showArchivedOrders=true;renderRecords()');assert.match(t.nodes.get('tableWrap').innerHTML,/恢复记录/);
  assert.equal(await t.run("manageReplayOrderRecord('restore-order',removedId)"),true);assert.equal(api.status().orders.find(o=>o.id===pending[1].id).status,'已撤单');
  const beforeDraft=api.status().revision;t.run('newReplayOrderDraft(removedId)');assert.equal(api.status().revision,beforeDraft);assert.equal(await t.run('submitReplayOrder()'),true);
  const v=api.status();assert.equal(v.integrity.ok,true);assert.equal(v.cash,original.cash);assert.deepEqual(v.trades,original.trades);assert.deepEqual(v.flows,original.flows);assert.equal(api.exportAccount().integrity.ok,true);t.flush();t.balanced();assert.equal(t.stored.size,0);
  results.push({mode:'existing-account-copy',originalPending:pending.length,amended:1,archived:1,restored:1,newOrders:1,integrity:v.integrity.ok,modelFillsAdded:0,cashUnchanged:true});
  let p=api.begin({source:'tdx-history',codes:['000001','600036','600519'],expected_id:v.id,expected_revision:v.revision});
  const act=body=>p=api.action({...body,id:p.id,expected_revision:p.revision});
  for(const code of p.codes){const stock=p.feed.symbols.find(s=>s.code===code);act({action:'order',code,side:'buy',price:stock.quote.last,qty:100});}
  const first=p.orders.find(o=>o.code==='000001');act({action:'amend-order',order_id:first.id,price:first.price,qty:200});const next=p.orders[0];act({action:'archive-order',order_id:next.id});act({action:'restore-order',order_id:next.id});assert.equal(p.integrity.ok,true);assert.equal(api.exportAccount().integrity.ok,true);
  assert.deepEqual(createPaperReplay({projectRoot:temporary,market:{get(){throw Error('pinned data only');}}}).status(),p);
  results.push({mode:'three-stock-portfolio',amended:1,archived:1,restored:1,integrity:p.integrity.ok,reservedCash:p.reservedCash});
}finally{rmSync(temporary,{recursive:true,force:true});}
assert.deepEqual(protect(),before);assert.deepEqual(await get('/paper/api/replay/state'),original);assert.equal((await get('/market-data-api/intraday/status?light=1')).automatic_enabled,automatic.automatic_enabled);
const report={ok:true,checkedAt:new Date().toISOString(),results,protectedFiles:Object.keys(before).length,userAccountWrites:0,newCollectionRequests:0,automaticEnabled:automatic.automatic_enabled,liveExecutionAllowed:false,visualAcceptance:false};writeFileSync(join(out,'selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
