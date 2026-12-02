// Read live local APIs, exercise model only in a temporary isolated account.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createPaperReplay} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/unified-paper');
const get=async(path,status=200,options)=>{const r=await fetch(base+path,options);assert.equal(r.status,status,path);return r;};
const page=await(await get('/')).text();assert.match(page,/<a class="paper-nav-link" href="\/paper\/"/);assert.doesNotMatch(page,/<aside class="paper-side-column"/);assert.match(page,/id="collection-source-controls"/);
for(const path of ['/assets/source-refresh.js','/assets/paper-sidebar.js','/paper/','/paper/assets/js/replay-ui.js'])await get(path);
const configs=await(await get('/market-data-api/source-options')).json();assert.equal(configs.sources.length,3);
const summary=[],feeds={};
for(const source of configs.sources) {
  const data=await(await get('/market-data-api/source-data?source='+source.id)).json();feeds[source.id]=data;
  const state=await(await get('/market-data-api/source-refresh?source='+source.id)).json();assert.equal(state.active,false);
  const t=terminal();assert.equal(t.load(data),true);t.flush();t.balanced();assert.equal(t.stored.size,0);assert.equal(t.nodes.get('btnSubmit').disabled,true);
  summary.push({id:source.id,available:data.meta.available,requested:data.meta.requested,daily:data.symbols.reduce((n,s)=>n+s.day.length,0),minutes:data.symbols.reduce((n,s)=>n+s.min.length,0),state:state.state,run:state.run});
}
const beforeLedger=await(await get('/paper/api/replay/state')).json();
await get('/paper/api/replay/begin',403,{method:'POST',headers:{Origin:'https://example.invalid','Content-Type':'application/json'},body:'{}'});
await get('/paper/api/replay/action',400,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'fill',id:'invalid',expected_revision:0})});
await get('/market-data-api/source-refresh',400,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:'tdx',expected_pool_version:0,expected_source_revision:0})});
await get('/market-data-api/source-refresh',403,{method:'POST',headers:{Origin:'https://example.invalid','Content-Type':'application/json'},body:'{}'});
assert.deepEqual(await(await get('/paper/api/replay/state')).json(),beforeLedger);
const temp=mkdtempSync(join(tmpdir(),'mquant-real-paper-selfcheck-'));let replay;
try {
  const api=createPaperReplay({projectRoot:temp,market:{get:()=>feeds['tdx-history']}});
  const stock=feeds['tdx-history'].symbols.find(s=>s.code==='000001'),date=stock.day[40].d;
  let v=api.begin({source:'tdx-history',code:stock.code,start_date:date});
  const hash=v.dataHash,originalSource=JSON.stringify(stock),run=(action)=>{v=api.action({id:v.id,expected_revision:v.revision,...action});return v;};
  run({action:'order',side:'buy',price:Math.round(v.feed.symbols[0].quote.last*1.09*100)/100,qty:100});
  assert.equal(v.trades.length,0);assert.ok(v.reservedCash>0);run({action:'step'});assert.equal(v.trades.length,1);assert.equal(v.position.availableToday,0);
  const bought=v.trades[0],firstLedger=v.id;
  run({action:'order',side:'sell',price:Math.round(v.feed.symbols[0].quote.last*.91*100)/100,qty:100});
  assert.equal(v.trades.length,1);run({action:'step'});assert.equal(v.trades.length,2);assert.equal(v.position.qty,0);assert.ok(v.trades[0].date>bought.date);assert.equal(v.dataHash,hash);
  assert.equal(v.feed.symbols[0].day.at(-1).d,v.date);assert.equal(JSON.stringify(stock),originalSource);
  const t=terminal();t.context.view=v;t.run('applyReplay(view)');t.flush();t.balanced();assert.equal(t.stored.size,0);assert.equal(t.nodes.get('btnSubmit').disabled,false);
  replay={mode:'historical',source:'actual.tdx.daily',buyDate:bought.date,sellDate:v.trades[0].date,trades:v.trades.length,pnl:v.pnl,sourceHashPinned:true,futureBarsOmitted:true,userAccountWrites:0};
}finally{rmSync(temp,{recursive:true,force:true});}
const protectedFiles=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));
for(const [path,hash] of Object.entries(protectedFiles))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),hash,path);
const status=await(await get('/market-data-api/intraday/status?light=1')).json();assert.equal(status.automatic_enabled,false);
const live={quote:{run:status.lanes.quote.run_id,coverage:status.lanes.quote.coverage,seconds:status.lanes.quote.elapsed_seconds},minute:{run:status.lanes.minute.run_id,coverage:status.lanes.minute.coverage,seconds:status.lanes.minute.elapsed_seconds}};
const report={ok:true,checkedAt:new Date().toISOString(),summary,manualNetworkRefresh:live,tdxInterfacePreserved:true,replay,protectedFiles:Object.keys(protectedFiles).length,automaticEnabled:false,visualAcceptance:false};
writeFileSync(join(out,'selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
