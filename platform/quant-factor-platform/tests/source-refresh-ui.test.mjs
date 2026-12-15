import test from 'node:test';
import assert from 'node:assert/strict';
import {mountSourceRefresh} from '../assets/source-refresh.js';
async function fixture(run,overrides={}) {
  const old=globalThis.document,fields=new Map(),timers=[],calls=[];
  const node=()=>({value:'',textContent:'',children:[],handlers:{},disabled:false,append(...v){this.children.push(...v);},replaceChildren(...v){this.children=[...v];},addEventListener(k,fn){this.handlers[k]=fn;}});
  const root={querySelector:s=>{const key=s.match(/"([^"]+)"/)[1];if(!fields.has(key))fields.set(key,node());return fields.get(key);}};
  globalThis.document={createElement:node};let active=false,runId='old',fail=false;
  const config=overrides.config||{pool_version:3,source_revision:2,sources:[{id:'tdx-history',name:'tdx',count:50,note:'fixture'},{id:'network',name:'sina',count:50,note:'same pipeline'}]};
  const data=overrides.data||{meta:{available:1,requested:1,unavailable:[]},symbols:[{code:'000001',name:'test',quote:{last:10},provenance:{sourceDate:'2026-12-01'},day:[{}],min:[]}]};
  const fetcher=async(url,options)=>{
    calls.push({url,options});if(fail)throw Error('offline');
    const intercepted=overrides.intercept?.(url,options);
    if(intercepted)return intercepted;
    return{ok:true,json:async()=>url.endsWith('source-options')?config:url.includes('source-data')?data:options?.method==='POST'?(active=true,{accepted:true,reason:'started'}):{active,run:runId,state:active?'running':'synced',...(!active&&config.sources.some(s=>s.id==='a-share-unified')?{paper_publication:{state:'published',run_id:runId,stocks:overrides.publicationStocks||100,target:'2026-12-04'}}:{})}};
  };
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
test('strategy source refresh carries the exact account binding and remains disabled until following is enabled',()=>fixture(async({ui,fields,calls})=>{
  assert.equal(fields.get('fetch').disabled,false);await ui.acquire();
  assert.deepEqual(JSON.parse(calls.find(c=>c.options?.method==='POST').options.body),{source:'strategy-collection',expected_pool_version:3,expected_source_revision:2,expected_account_id:'one',expected_strategy_pool:'v1'});
},{config:{pool_version:3,source_revision:2,sources:[{id:'strategy-collection',name:'策略采集',count:2,note:'follow',enabled:true,ready:true,accountId:'one',poolRevision:'v1'}]}}));


test('unified simulation acquisition is enabled and reloads the published records on completion',()=>fixture(async({ui,fields,calls,timers,finish})=>{
  assert.equal(fields.get('select').value,'a-share-unified');assert.equal(fields.get('fetch').disabled,false);
  await ui.acquire();assert.equal(JSON.parse(calls.find(c=>c.options?.method==='POST').options.body).source,'a-share-unified');
  finish();await timers.shift()();assert.match(fields.get('status').textContent,/已合并到模拟盘 100 只/);assert.equal(fields.get('fetch').disabled,false);
},{config:{pool_version:3,source_revision:2,sources:[{id:'a-share-unified',name:'unified',count:100,note:'published records'}]}}));


test('a 500-stock publication is reported separately from the 100-stock display window',()=>fixture(async({ui,fields,timers,finish})=>{
  assert.equal(fields.get('overview').children[1].children[0].textContent,'模拟盘已同步');
  assert.equal(fields.get('overview').children[1].children[1].textContent,'500只');
  assert.match(fields.get('status').textContent,/已同步500只.*当前载入100只/);
  await ui.acquire();finish();await timers.shift()();assert.match(fields.get('status').textContent,/已合并到模拟盘 500 只.*当前载入 100 只/);
},{publicationStocks:500,config:{pool_version:3,source_revision:2,sources:[{id:'a-share-unified',name:'unified',count:500,note:'records'}]},data:{meta:{available:100,requested:5583,acquisitionRequested:500,publication:{stocks:500},unavailable:[]},symbols:[{code:'000001',name:'test',quote:{last:10},day:[{}],min:[],provenance:{sourceDate:'2026-12-04'}}]}}));

test('unified preview displays summary counts and requests no candle arrays',()=>fixture(async({fields,calls})=>{
  assert.ok(calls.some(c=>c.url.endsWith('source-data?source=a-share-unified&view=summary')));
  const rows=fields.get('preview').children[0].children[1].children;
  assert.equal(rows[0].children[3].textContent,'1217');
},{config:{sources:[{id:'a-share-unified',name:'unified'}]},data:{meta:{summary:true,available:1,requested:5582},
  symbols:[{code:'000001',name:'示例',quote:{last:10},dailyCount:1217,minuteCount:0}]}}));

function terminalOptions(onCache){
  const sources=[{id:'a-share-unified',name:'unified',count:5575},{id:'sina',name:'sina',count:100}];
  return {
    config:{pool_version:3,source_revision:2,sources},publicationStocks:5575,
    select:{value:sources[0].id,options:sources.map(s=>({value:s.id})),addEventListener(key,handler){this[key]=handler;}},
    onCache,onData:()=>assert.fail('the terminal has already rendered its feed')
  };
}
test('paper manual and post-acquisition refreshes reuse the same symbol loader, never the full source preview',async()=>{
  let loads=0;
  const options=terminalOptions(async()=>{loads++;return {meta:{available:1,publication:{runId:'new',stocks:5575}}};});
  await fixture(async({ui,calls,timers,finish,fields})=>{
    await fields.get('cache').handlers.click();assert.equal(loads,1);
    await ui.acquire();await timers.shift()();assert.equal(loads,1);
    finish();await timers.shift()();assert.equal(loads,2);
    assert.match(fields.get('status').textContent,/已合并到模拟盘 5575 只.*当前载入 1 只/);
    assert.equal(calls.some(c=>c.url.includes('source-data')),false);
    assert.equal(options.select.disabled,false);
  },options);
});
test('paper loader failure releases the controls without reporting a new successful display',()=>fixture(async({ui,calls,timers,finish,fields})=>{
  await ui.acquire();finish();await timers.shift()();
  assert.match(fields.get('status').textContent,/读取失败/);
  assert.equal(calls.some(c=>c.url.includes('source-data')),false);
  assert.equal(fields.get('fetch').disabled,false);
},terminalOptions(async()=>null)));
test('an unchanged publication does not count as a newly completed run',async()=>{
  const options=terminalOptions(async()=>({meta:{available:1,publication:{runId:'old'}}}));
  options.intercept=url=>url.includes('source-refresh?')?{ok:true,json:async()=>({active:false,run:'old',paper_publication:{run_id:'old',state:'published',stocks:5575}})}:null;
  await fixture(async({ui,timers,fields})=>{
    await ui.acquire();
    for(let attempt=0;attempt<3;attempt++)await timers.shift()();
    assert.match(fields.get('status').textContent,/未确认新的完成轮次/);
    assert.equal(fields.get('fetch').disabled,false);
  },options);
});
test('a different loaded publication is not presented as a successful synchronization',()=>fixture(async({ui,timers,finish,fields})=>{
  await ui.acquire();finish();await timers.shift()();
  assert.match(fields.get('status').textContent,/批次与本轮发布不一致/);
  assert.equal(fields.get('fetch').disabled,false);
},terminalOptions(async()=>({meta:{available:1,publication:{runId:'old'}}}))));
test('a late paper load cannot overwrite or unlock a newer source acquisition',async()=>{
  let resolve,start;
  const pending=new Promise(r=>resolve=r),started=new Promise(r=>start=r);
  const options=terminalOptions(()=>{start();return pending;});
  await fixture(async({ui,timers,finish,fields})=>{
    await ui.acquire();finish();const oldPoll=timers.shift()();await started;
    options.select.value='sina';options.select.change();await ui.acquire();
    resolve({meta:{available:1}});await oldPoll;
    assert.equal(fields.get('status').textContent,'started');
    assert.equal(options.select.disabled,true);
  },options);
});
test('switching away and back during the preflight prevents a stale POST',async()=>{
  let resolve;
  const pending=new Promise(r=>resolve=r),options=terminalOptions(()=>assert.fail());
  options.intercept=url=>url.includes('source-refresh?')?pending:null;
  await fixture(async({ui,calls})=>{
    const oldRequest=ui.acquire();
    options.select.value='sina';options.select.change();
    options.select.value='a-share-unified';options.select.change();
    resolve({ok:true,json:async()=>({run:'old'})});await oldRequest;
    assert.equal(calls.some(c=>c.options?.method==='POST'),false);
    assert.equal(options.select.disabled,false);
  },options);
});
const stalled=signal=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
test('acceptance timeout leaves server execution unconfirmed and does not resubmit',()=>fixture(async({ui,fields,calls,timers})=>{
  await ui.acquire();
  assert.equal(calls.filter(c=>c.options?.method==='POST').length,1);
  assert.equal(timers.length,0);
  assert.match(fields.get('status').textContent,/未确认新任务是否启动.*超时/);
  assert.equal(fields.get('fetch').disabled,false);
},{requestTimeoutMs:10,intercept:(url,{method,signal})=>method==='POST'?stalled(signal):null}));
test('a stalled poll is aborted and unlocks the controls without claiming task completion',async()=>{
  let wait=false;
  await fixture(async({ui,timers,fields,calls})=>{
    await ui.acquire();wait=true;await timers.shift()();
    assert.equal(calls.at(-1).options.signal.aborted,true);
    assert.match(fields.get('status').textContent,/同步状态读取失败.*超时.*未确认/);
    assert.equal(fields.get('select').disabled,false);
    assert.equal(fields.get('cache').disabled,false);
  },{requestTimeoutMs:10,intercept:(url,{signal})=>wait&&url.includes('source-refresh?')?stalled(signal):null});
});
test('standalone collection timeout covers reading the response body and retains the previous preview',async()=>{
  let wait=false;
  await fixture(async({ui,fields,calls})=>{
    const previous=fields.get('preview').children[0];wait=true;
    assert.equal(await ui.cache(),false);
    assert.equal(calls.at(-1).options.signal.aborted,true);
    assert.match(fields.get('status').textContent,/读取失败.*超时/);
    assert.equal(fields.get('preview').children[0],previous);
  },{dataTimeoutMs:10,intercept:(url,{signal})=>wait&&url.includes('source-data')?{ok:true,json:()=>stalled(signal)}:null});
});

test('manual TDX acquisition respects an unsaved draft and uses fresh versions after returning',async()=>{
  let reason='请先保存通达信名单';
  const config={pool_version:3,source_revision:2,sources:[{id:'tdx',name:'通达信',count:2}]};
  await fixture(async({ui,calls,fields})=>{
    await ui.acquire();
    assert.equal(calls.some(c=>c.options?.method==='POST'),false);
    assert.match(fields.get('status').textContent,/请先保存/);
    reason='';config.source_revision=4;
    await ui.initialize();await ui.acquire();
    const post=calls.filter(c=>c.options?.method==='POST');
    assert.equal(post.length,1);
    assert.deepEqual(JSON.parse(post[0].options.body),{source:'tdx',expected_source_revision:4,expected_pool_version:3});
  },{config,probeBlocker:()=>reason});
});
