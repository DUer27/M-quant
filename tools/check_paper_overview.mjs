// Read-only production UI verification. No account actions or market acquisition.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,writeFileSync,mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/paper-overview');mkdirSync(out,{recursive:true});
const digest=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const snapshot=()=>{
  const rows={};
  for(const dir of ['outputs/live-market-data/paper-replay','platform/quant-factor-platform/config'])for(const name of readdirSync(join(root,dir))){if(name.endsWith('.json')){const p=join(dir,name);rows[p]=digest(join(root,p));}}
  return rows;
};
const get=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r;};
const before=snapshot(),v=await(await get('/paper/api/replay/state')).json(),automatic=await(await get('/market-data-api/intraday/status?light=1')).json();
const html=await(await get('/paper/')).text();
for(const id of ['paperOverview','overviewAccount','overviewOrders','overviewInstructions','overviewIntegrity','overviewContinue','overviewViewInstructions','overviewViewAccounts'])assert.match(html,new RegExp('id="'+id+'"'));
const css=await(await get('/paper/assets/css/main.css')).text();assert.match(css,/\.overview-grid\{display:grid/);assert.match(css,/@media\(max-width:620px\)/);
const js=await(await get('/paper/assets/js/replay-ui.js')).text();assert.match(js,/function renderPaperOverview/);
const feed=await(await get('/paper/api/market?source=tdx-history')).json(),t=terminal(),requests=[];assert.equal(t.load(feed),true);
t.context.fetch=async(url,options)=>{assert.equal(options?.method||'GET','GET','UI overview must be read-only');requests.push(url);return get(url);};
t.run('bindReplayUI()');
while(t.run('replayUI.overviewLoading'))await new Promise(r=>setTimeout(r,5));
assert.match(t.nodes.get('overviewScope').textContent,/行情观察.*已保存历史账户/);assert.equal(t.nodes.get('executionDock').hidden,true);
assert.equal(t.nodes.get('overviewOrders').textContent,v.orders.filter(o=>o.status==='待成交').length+' 笔待处理');
assert.equal(t.nodes.get('overviewIntegrity').textContent,v.integrity.ok?'核对通过':'发现账本异常');
await t.run("openPaperFeature('instructions')");assert.equal(t.nodes.get('externalInstructions').open,true);assert.equal(t.nodes.get('externalInstructions').hidden,false);
await t.run("openPaperFeature('orders')");assert.equal(t.run('state.tab'),'ord');
await t.run("openPaperFeature('management')");assert.equal(t.nodes.get('accountManagement').open,true);assert.equal(t.nodes.get('accountExport').hidden,false);
t.flush();t.balanced();assert.equal(t.stored.size,0);assert.deepEqual(await(await get('/paper/api/replay/state')).json(),v);assert.deepEqual(snapshot(),before);
assert.equal((await(await get('/market-data-api/intraday/status?light=1')).json()).automatic_enabled,automatic.automatic_enabled);
const result={ok:true,checkedAt:new Date().toISOString(),account:v.code,pendingOrders:v.orders.filter(o=>o.status==='待成交').length,integrity:v.integrity.ok,
  panels:['always-visible overview','instruction entry','order records','account management and export'],readOnlyUiRequests:requests.length,protectedFiles:Object.keys(before).length,accountWrites:0,collectionRequests:0,automaticEnabled:automatic.automatic_enabled,visualAcceptance:false};
writeFileSync(join(out,'selfcheck.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
