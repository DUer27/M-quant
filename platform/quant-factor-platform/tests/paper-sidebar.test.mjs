import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mountPaperSidebar} from '../assets/paper-sidebar.js';
const status=()=>({state:'synced',pool_version:3,stocks:[{code:'000001'}],can_start:true,current_config:true,report:{requested_count:250,coverage:{ready:1,total:1,processed:1,failed:0,limited:0},results:[{code:'000001',name:'fixture',state:'synced',count:250,returned_count:250,first_date:'2025-11-20',as_of:'2026-12-01',changes:{added:250,revised:0,unchanged:0},date_review:{state:'dates_match'}}]}});
async function fixture(run) {
  const old=globalThis.document,fields=new Map(),calls=[],timers=[];
  const node=()=>({textContent:'',children:[],handlers:{},disabled:false,append(...nodes){this.children.push(...nodes);},replaceChildren(){this.children=[];},addEventListener(name,fn){this.handlers[name]=fn;}});
  const root={querySelector:s=>{const key=s.match(/"([^"]+)"/)[1];if(!fields.has(key))fields.set(key,node());return fields.get(key);}};
  globalThis.document={querySelector:()=>root,createElement:node,addEventListener(){},hidden:false};
  let fail=false;
  const fetcher=async(url,options)=>{calls.push({url,options});if(fail)throw Error('offline');return{ok:true,json:async()=>url.endsWith('/sync')?{accepted:true,reason:'started'}:status()};};
  try{const ui=mountPaperSidebar({fetcher,setTimer:fn=>{timers.push(fn);return 0;}});await new Promise(r=>setImmediate(r));await run({ui,fields,calls,timers,fail:()=>fail=true});}finally{globalThis.document=old;}
}
test('paper lives in left navigation and collection controls no longer occupy a right rail',()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8'),css=readFileSync(new URL('../assets/styles.css',import.meta.url),'utf8');
  const top=html.slice(html.indexOf('<header'),html.indexOf('</header>'));assert.doesNotMatch(top,/href="\/paper\//);assert.doesNotMatch(html,/<aside class="paper-side-column"/);assert.match(html,/<a class="paper-nav-link" href="\/paper\/"/);assert.match(html,/id="collection-source-controls"/);
});
test('right sidebar shows actual coverage/dates and escaped per-stock results without triggering downloads',()=>fixture(async({fields,calls})=>{
  assert.equal(fields.get('ready').textContent,'1/1');assert.match(fields.get('summary').textContent,/目标每股250根/);assert.equal(calls.length,1);assert.equal(calls[0].url,'/market-data-api/tdx/history/status');assert.equal(fields.get('results').children.length,1);
}));
test('manual sync sends only saved pool version and failed reads cannot display a new success',()=>fixture(async({fields,calls,fail})=>{
  await fields.get('sync').handlers.click();assert.ok(calls.some(c=>c.url.endsWith('/sync') && c.options.method==='POST' && JSON.parse(c.options.body).expected_library_version===3));
  fail();await fields.get('reload').handlers.click();assert.match(fields.get('state').textContent,/读取失败/);assert.ok(fields.get('sync').disabled);assert.match(fields.get('message').textContent,/上次显示/);
}));
