// Final manual-order acceptance: saved real data and temporary accounts only.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperReplay} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/order-closure');mkdirSync(out,{recursive:true});
function protect(){const result={};const walk=dir=>{if(!existsSync(dir))return;for(const e of readdirSync(dir,{withFileTypes:true})){const path=join(dir,e.name);if(e.isDirectory())walk(path);else result[relative(root,path)]=createHash('sha256').update(readFileSync(path)).digest('hex');}};for(const p of ['outputs/live-market-data/paper-replay','platform/quant-factor-platform/config','outputs/live-market-data/tdx-history/cache','outputs/live-market-data/tdx-local','outputs/live-market-data/intraday-trial/validation'])walk(join(root,p));return result;}
if(process.argv.includes('--snapshot')){const before=protect();writeFileSync(join(out,'before.json'),JSON.stringify(before,null,2));console.log(JSON.stringify({protectedFiles:Object.keys(before).length}));process.exit(0);}
const get=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.json();};
const before=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));assert.deepEqual(protect(),before);
const original=await get('/paper/api/replay/state'),automatic=await get('/market-data-api/intraday/status?light=1'),market=await get('/paper/api/market?source=tdx-history');
const html=await(await fetch(base+'/paper/')).text();for(const id of ['orderFilterFrom','orderFilterTo','orderFilterSource','orderFilterQuery','orderExportJson','orderExportCsv','orderDetailsPanel'])assert.match(html,new RegExp('id="'+id+'"'));
for(const [,asset] of html.matchAll(/(?:src|href)="(assets\/[^\"]+)"/g))assert.equal((await fetch(base+'/paper/'+asset)).status,200,asset);
const old=terminal();old.context.view=original;old.run('applyReplay(view);setTab("ord");replayUI.orderFilter.status="archived";renderRecords()');
const archived=original.orders.filter(o=>o.archived).length;assert.equal(old.run('visibleReplayOrders().length'),archived);const originalReport=JSON.parse(old.run("currentReplayOrderReport('json').content"));assert.equal(originalReport.orders.length,archived);
if(original.orders.length){old.context.oid=original.orders[0].id;old.run('viewReplayOrderDetail(oid)');assert.equal(old.nodes.get('orderDetailsPanel').hidden,false);}
const temp=mkdtempSync(join(tmpdir(),'mquant-order-closure-')),results=[];
try {
  const api=createPaperReplay({projectRoot:temp,market:{get:()=>market}});
  for(const codes of [['000001'],['000001','600036','600519']]) {
    const previous=api.status();let v=api.begin({source:'tdx-history',...(codes.length===1?{code:codes[0]}:{codes}),expected_id:previous.id,expected_revision:previous.revision});
    const t=terminal();t.context.view=v;t.context.fetch=async(url,opts)=>{try{const value=url.endsWith('/state')?api.status():api.action(JSON.parse(opts.body));return{ok:true,json:async()=>value};}catch(e){return{ok:false,json:async()=>({error:e.message})};}};t.run('applyReplay(view);setTab("ord")');
    t.run('newReplayOrderDraft()');assert.equal(await t.run('submitReplayOrder()'),true);const first=api.status().orders[0].id;t.context.first=first;t.run('editReplayOrder(first)');t.nodes.get('inpQty').value='200';assert.equal(await t.run('submitReplayOrder()'),true);
    const amended=api.status().orders[0].id;t.context.amended=amended;assert.equal(await t.run("manageReplayOrderRecord('archive-order',amended)"),true);assert.equal(await t.run("manageReplayOrderRecord('restore-order',amended)"),true);assert.equal(api.status().orders.find(o=>o.id===amended).status,'已撤单');
    t.run('newReplayOrderDraft(amended)');assert.equal(await t.run('submitReplayOrder()'),true);assert.equal(await t.run("replayAction({action:'cancel',order_id:replayUI.current.orders[0].id})"),true);
    t.run('newReplayOrderDraft()');assert.equal(await t.run('submitReplayOrder()'),true);t.run('replayUI.selectedOrderIds=[replayUI.current.orders[0].id];renderRecords()');const version=api.status().revision;assert.equal(await t.run("previewOrderBatch('archive')"),true);assert.equal(api.status().revision,version);assert.equal(await t.run('submitOrderBatch()'),true);
    for(const code of codes){t.context.code=code;t.run('newReplayOrderDraft();setSymbol(code);setSide("buy")');t.nodes.get('inpPrice').value=String(Math.round(api.status().feed.symbols.find(s=>s.code===code).quote.last*1.05*100)/100);t.nodes.get('inpQty').value='100';assert.equal(await t.run('submitReplayOrder()'),true);}
    assert.equal(await t.run("replayAction({action:'step'})"),true);v=api.status();assert.ok(v.trades.length>0);assert.equal(v.integrity.ok,true);
    t.run('replayUI.showArchivedOrders=true;replayUI.orderFilter=defaultOrderFilter();renderRecords();viewReplayOrderDetail(first)');assert.match(t.nodes.get('orderDetailsContent').innerHTML,/100股/);assert.match(t.nodes.get('orderDetailsContent').innerHTML,/200股/);
    const report=JSON.parse(t.run("currentReplayOrderReport('json').content")),csv=t.run("currentReplayOrderReport('csv').content"),label=codes.length===1?'single':'portfolio';assert.deepEqual(report.orders.map(o=>o.id),v.orders.map(o=>o.id));assert.equal(report.account.revision,v.revision);assert.equal(report.feed,undefined);assert.equal(report.orders.some(o=>o.submittedDate>v.date),false);
    writeFileSync(join(out,label+'.json'),JSON.stringify(report,null,2));writeFileSync(join(out,label+'.csv'),csv);
    t.run('replayUI.orderFilter.source="external";clearOrderSelection()');assert.equal(t.run('visibleReplayOrders().length'),0);assert.equal(JSON.parse(t.run("currentReplayOrderReport('json').content")).orders.length,0);
    assert.equal(Math.round(t.run('calcAccount().total')*100),Math.round(v.total*100));t.flush();t.balanced();assert.equal(t.stored.size,0);assert.deepEqual(createPaperReplay({projectRoot:temp,market:{get(){throw Error('pinned data only');}}}).status(),v);assert.equal(api.exportAccount().integrity.ok,true);
    results.push({accountType:label,stocks:codes.length,orders:v.orders.length,modelFills:v.trades.length,operationLogs:v.orderOperations.length,amendArchiveRestoreCancelBatch:true,detailChainChecked:true,filteredExportsMatch:true,restartIntegrity:true});
  }
}finally{rmSync(temp,{recursive:true,force:true});}
assert.deepEqual(protect(),before);assert.deepEqual(await get('/paper/api/replay/state'),original);assert.equal((await get('/market-data-api/intraday/status?light=1')).automatic_enabled,automatic.automatic_enabled);
const result={ok:true,checkedAt:new Date().toISOString(),smallGoal:'manual historical order management lifecycle',results,originalAccount:{pending:original.orders.filter(o=>o.status==='待成交').length,archived,integrity:original.integrity.ok},protectedFiles:Object.keys(before).length,userAccountWrites:0,newCollectionRequests:0,automaticEnabled:automatic.automatic_enabled,visualAcceptance:false};writeFileSync(join(out,'selfcheck.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
