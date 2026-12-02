import test from 'node:test';
import assert from 'node:assert/strict';
import {mountSourceRefresh} from '../assets/source-refresh.js';
async function fixture(run,overrides={}) {
  const old=globalThis.document,fields=new Map(),timers=[],calls=[];
  const node=()=>({value:'',textContent:'',children:[],handlers:{},disabled:false,append(...v){this.children.push(...v);},replaceChildren(...v){this.children=[...v];},addEventListener(k,fn){this.handlers[k]=fn;}});
  const root={querySelector:s=>{const key=s.match(/"([^"]+)"/)[1];if(!fields.has(key))fields.set(key,node());return fields.get(key);}};
  globalThis.document={createElement:node};let active=false,runId='old',fail=false;
  const config={pool_version:3,source_revision:2,sources:[{id:'tdx-history',name:'tdx',count:50,note:'fixture'},{id:'network',name:'sina',count:50,note:'same pipeline'}]};
  const data={meta:{available:1,requested:1,unavailable:[]},symbols:[{code:'000001',name:'test',quote:{last:10},provenance:{sourceDate:'2026-12-01'},day:[{}],min:[]}]};
  const fetcher=async(url,options)=>{calls.push({url,options});if(fail)throw Error('offline');return{ok:true,json:async()=>url.endsWith('source-options')?config:url.includes('source-data')?data:options?.method==='POST'?(active=true,{accepted:true,reason:'started'}):{active,run:runId,state:active?'running':'synced'}};};
  try{const ui=mountSourceRefresh({root,fetcher,setTimer:fn=>timers.push(fn),...overrides});await new Promise(r=>setImmediate(r));await run({ui,fields,calls,timers,finish:()=>{active=false;runId='new';},fail:()=>fail=true});}finally{globalThis.document=old;}
}
test('collection source selection reads cache without downloading and shows actual coverage',()=>fixture(async({fields,calls})=>{
  assert.match(fields.get('status').textContent,/未发起取数/);assert.equal(calls.filter(c=>c.options?.method==='POST').length,0);assert.equal(fields.get('preview').children.length,1);
}));
test('both screens shared refresh contract submits selected source and versions, then awaits new run',()=>fixture(async({ui,fields,calls,timers,finish})=>{
  fields.get('select').value='network';await ui.acquire();assert.equal(fields.get('select').disabled,true);
  const post=calls.find(c=>c.options?.method==='POST');assert.deepEqual(JSON.parse(post.options.body),{source:'network',expected_pool_version:3,expected_source_revision:2});
  finish();await timers.shift()();assert.match(fields.get('status').textContent,/新取数轮次已结束/);assert.equal(fields.get('select').disabled,false);
}));
test('network/read failures keep prior data visible and never claim a completed new refresh',()=>fixture(async({ui,fields,fail})=>{
  const old=fields.get('preview').children[0];fail();await ui.cache();assert.match(fields.get('status').textContent,/读取失败/);assert.equal(fields.get('preview').children[0],old);await ui.acquire();assert.match(fields.get('status').textContent,/未开始新取数/);assert.equal(fields.get('select').disabled,false);
}));


test('coverage overview is compact and data table has a sticky-ready semantic header without empty daily columns',()=>fixture(async({fields})=>{
  assert.equal(fields.get('overview').children.length,4);
  const table=fields.get('preview').children[0],thead=table.children[0];
  const labels=thead.children[0].children.map(n=>n.textContent);
  assert.deepEqual(labels,['股票','收盘/最新价','源时间/日期','日线条数']);
  fields.get('filter').value='does-not-exist';fields.get('filter').handlers.input();
  assert.equal(fields.get('preview').children[0].children[1].children[0].children[0].textContent,'没有匹配的股票');
}));


test('source acquisition lock is released after a confirmed completion',async()=>{
  const events=[];
  await fixture(async({ui,timers,finish})=>{
    await ui.acquire();assert.deepEqual(events,[true]);finish();await timers.shift()();assert.deepEqual(events,[true,false]);
  },{onBusy:value=>events.push(value)});
});
