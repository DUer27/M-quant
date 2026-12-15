import assert from 'node:assert/strict';
import test from 'node:test';
import {mountStockLibrary} from '../assets/stock-library.js';

async function fixture(run,{dailyFocus=false,intradaySealed}={}){
  const fields=new Map(),calls=[],old={document:globalThis.document,fetch:globalThis.fetch,setInterval:globalThis.setInterval};
  const element=()=>({textContent:'',value:'',children:[],attrs:{},handlers:{},append(...nodes){this.children.push(...nodes);},replaceChildren(){this.children=[];},setAttribute(k,v){this.attrs[k]=v;},addEventListener(k,f){this.handlers[k]=f;}});
  const panel={classList:{contains:()=>dailyFocus},querySelector(selector){const name=selector.match(/"([^"]+)"/)[1];if(!fields.has(name))fields.set(name,element());return fields.get(name);}};
  const stocks=[{code:'000001',name:'平安银行',daily:true,quote:true,minute:true,audit:false,priority:1,source_categories:['original','tdx']},
    {code:'600519',name:'贵州茅台',daily:false,quote:false,minute:false,audit:false,priority:1,source_categories:['original']}];
  let pendingResponse=null;
  const pauseNextResponse=(action=null)=>{let release;const promise=new Promise(resolve=>{release=resolve;});pendingResponse={action,promise};return release;};
  let version=1,preparation={state:'checked',enabled:true,quiet_time:true,coverage:{total:1,checked:1,failed:0,queued:0},message:'fixture'};
  stocks[0].availability={daily_cache:true,daily_history:{current:true,rows:700,as_of:'2026-11-23',fresh:false}};
  globalThis.document={querySelector:()=>panel,createElement:element};globalThis.setInterval=()=>0;
  globalThis.fetch=async(url,options)=>{
    const body=options?JSON.parse(options.body):null;calls.push({url,body});
    let result={version,stocks,versions:[version],note:'fixture',history_preparation:preparation};
    if(typeof intradaySealed==='boolean')result.focus={intraday_sealed:intradaySealed};
    if(body?.action==='prepare-history')result={accepted:true};
    if(body?.action==='review-daily-gaps')result={accepted:true};
    if(body?.action==='history-automatic'){preparation={...preparation,enabled:body.enabled};result=preparation;}
    if(body?.action==='preview')result={stocks:body.stocks,changes:[{code:'600519',name:'贵州茅台',fields:['quote'],before:stocks[1],after:body.stocks[1]}],next_version:version+1,counts:{daily:1,quote:2,minute:1}};
    if(body?.action==='save'){version++;stocks.splice(0,stocks.length,...body.stocks);result={changed:true,library:{version}};}
    const snapshot=JSON.parse(JSON.stringify(result));
    if(pendingResponse&&pendingResponse.action===(body?.action??null)){const pending=pendingResponse;pendingResponse=null;await pending.promise;}
    return{ok:true,json:async()=>snapshot};
  };
  try{const controller=mountStockLibrary();await new Promise(resolve=>setImmediate(resolve));await run({fields,calls,controller,preparation,stocks,pauseNextResponse});}finally{Object.assign(globalThis,old);}
}

test('daily focus edits priority only and leaves sealed quote/minute/audit and legacy daily flags intact',async()=>fixture(async({fields,calls})=>{
  assert.equal(fields.get('count-daily').textContent,'0 只');
  assert.equal(fields.get('count-legacy-daily').textContent,'1 只');
  const before=fields.get('rows').children[1],priority=before.children[2].children[0];priority.value='0';priority.handlers.change();
  for(const i of [3,4,5])assert.equal(fields.get('rows').children[1].children[i].children[0].disabled,true);
  fields.get('preview').handlers.click();await new Promise(resolve=>setImmediate(resolve));
  const stock=calls.filter(call=>call.body?.action==='preview').at(-1).body.stocks[1];
  assert.equal(stock.priority,0);for(const key of ['daily','quote','minute','audit'])assert.equal(stock[key],false);
  const row=fields.get('rows').children[1];
  assert.equal(fields.get('count-daily').textContent,'1 只');
  assert.equal(row.children.length,8);
  assert.equal(row.children[7].children.length,1);
  const select=row.children[2].children[0];
  select.value='2';select.handlers.change();
  assert.equal(fields.get('apply').disabled,true);
  fields.get('preview').handlers.click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(c=>c.body?.action==='preview').at(-1).body.stocks[1].priority,2);
},{dailyFocus:true}));

test('reopened minute controls preserve the independent daily priority and legacy history flags',async()=>fixture(async({fields,calls})=>{
  let row=fields.get('rows').children[1];
  for(const i of [3,4,5])assert.equal(row.children[i].children[0].disabled,false);
  const minute=row.children[4].children[0];minute.checked=true;minute.handlers.change();
  row=fields.get('rows').children[1];assert.equal(row.children[3].children[0].checked,true);
  const priority=row.children[2].children[0];priority.value='0';priority.handlers.change();
  fields.get('preview').handlers.click();await new Promise(resolve=>setImmediate(resolve));
  const stock=calls.filter(call=>call.body?.action==='preview').at(-1).body.stocks[1];
  assert.equal(stock.priority,0);assert.equal(stock.daily,false);assert.equal(stock.quote,true);assert.equal(stock.minute,true);assert.equal(stock.audit,false);
},{dailyFocus:true,intradaySealed:false}));

for(const force of [false,true])test(`edits made during an in-flight ${force?'explicit':'background'} reload are retained`,async()=>fixture(async({fields,controller,pauseNextResponse})=>{
  const release=pauseNextResponse(),refresh=controller.refresh(force);
  const box=fields.get('rows').children[1].children[3].children[0];box.checked=true;box.handlers.change();
  release();await refresh;
  assert.equal(fields.get('rows').children[1].children[3].children[0].checked,true);
  assert.match(fields.get('summary').textContent,/草稿未保存/);assert.match(fields.get('message').textContent,/未保存/);
  assert.equal(fields.get('apply').disabled,true);assert.equal(fields.get('prepare').disabled,true);
}));

test('a preview response cannot authorize saving edits made after the preview started',async()=>fixture(async({fields,pauseNextResponse})=>{
  const box=fields.get('rows').children[1].children[3].children[0];box.checked=true;box.handlers.change();
  const release=pauseNextResponse('preview');fields.get('preview').handlers.click();
  const name=fields.get('rows').children[1].children[1].children[0];name.value='新草稿';name.handlers.change();
  release();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fields.get('apply').disabled,true);assert.match(fields.get('message').textContent,/重新预览/);
}));

test('editing while a save is pending keeps the later draft against the saved version',async()=>fixture(async({fields,calls,pauseNextResponse})=>{
  const box=fields.get('rows').children[1].children[3].children[0];box.checked=true;box.handlers.change();
  fields.get('preview').handlers.click();await new Promise(resolve=>setImmediate(resolve));
  const release=pauseNextResponse('save'),saving=fields.get('apply').handlers.click();
  const name=fields.get('rows').children[1].children[1].children[0];name.value='保存期间的新草稿';name.handlers.change();
  release();await saving;
  assert.equal(fields.get('rows').children[1].children[1].children[0].value,'保存期间的新草稿');
  assert.match(fields.get('summary').textContent,/v2.*草稿未保存/);assert.equal(fields.get('apply').disabled,true);
  assert.match(fields.get('message').textContent,/新编辑仍是未保存草稿/);
  fields.get('preview').handlers.click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(call=>call.body?.action==='preview').at(-1).body.expected_version,2);
}));

test('large library renders only 50 rows, searches all records and retains edits across pages',async()=>fixture(async({fields,controller,stocks})=>{
  for(let i=2;i<6000;i++)stocks.push({code:String(i+10).padStart(6,'0'),name:'分页样本'+i,daily:false,quote:false,minute:false,audit:false,priority:1});
  await controller.refresh();assert.equal(fields.get('rows').children.length,50);assert.match(fields.get('page-info').textContent,/第1\/120页/);
  const name=fields.get('rows').children[1].children[1].children[0];name.value='已编辑名称';name.handlers.change();
  fields.get('next').handlers.click();assert.match(fields.get('page-info').textContent,/第2\/120页/);
  fields.get('previous').handlers.click();assert.equal(fields.get('rows').children[1].children[1].children[0].value,'已编辑名称');
  fields.get('search').value=stocks.at(-1).code;fields.get('search').handlers.input();assert.equal(fields.get('rows').children.length,1);
  assert.equal(fields.get('rows').children[0].children[0].textContent,stocks.at(-1).code);
  assert.equal(fields.get('next').disabled,true);assert.match(fields.get('summary').textContent,/草稿未保存/);
}));

test('STAR and Beijing imports are searchable with collection controls disabled',async()=>fixture(async({fields})=>{
  fields.set('import',{value:'688001,科创样本\n920001,北京样本'});fields.get('add').handlers.click();
  assert.match(fields.get('summary').textContent,/管理库4只/);
  fields.get('filter').value='bj';fields.get('filter').handlers.change();assert.equal(fields.get('rows').children.length,1);
  const row=fields.get('rows').children[0];assert.equal(row.children[0].textContent,'920001');
  for(let i=2;i<=5;i++)assert.equal(row.children[i].children[0].disabled,true);
  assert.match(row.children[7].textContent,/本表旧通道未适配/);
  assert.match(row.children[7].title,/全市场日K另行核验/);
}));
test('management UI loads counts, dependency switches and previews before saving',async()=>fixture(async({fields,calls})=>{
  assert.match(fields.get('summary').textContent,/管理库2只/);
  const row=fields.get('rows').children[1],quote=row.children[3].children[0];quote.checked=true;quote.handlers.change();
  assert.equal(fields.get('apply').disabled,true);
  await fields.get('preview').handlers.click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fields.get('apply').disabled,false);assert.match(fields.get('message').textContent,/当前采集轮不改变/);
  await fields.get('apply').handlers.click();assert.ok(calls.some(call=>call.body?.action==='save'));
  assert.match(fields.get('message').textContent,/下一轮采集使用/);
}));
test('batch imports remain inactive and duplicate codes never silently overwrite',async()=>fixture(async({fields})=>{
  fields.set('import',{value:'600036,招商银行'});fields.get('add').handlers.click();
  assert.match(fields.get('summary').textContent,/管理库3只/);assert.match(fields.get('message').textContent,/默认不采集/);
  fields.get('import').value='600036,重复名称';fields.get('add').handlers.click();assert.match(fields.get('message').textContent,/已在管理库/);
  assert.match(fields.get('summary').textContent,/管理库3只/);
}));
test('hidden stock manager does not fetch until selected',async()=>{
  const old=globalThis.document,oldInterval=globalThis.setInterval,oldFetch=globalThis.fetch;let calls=0;
  const node={addEventListener(){}};
  globalThis.document={querySelector:()=>({querySelector:()=>node})};globalThis.setInterval=()=>0;globalThis.fetch=()=>{calls++;throw Error('unexpected');};
  try{mountStockLibrary({isVisible:()=>false});assert.equal(calls,0);}finally{globalThis.document=old;globalThis.setInterval=oldInterval;globalThis.fetch=oldFetch;}
});

test('library filters original and TDX memberships without replacing the master list',async()=>fixture(async({fields})=>{
  fields.get('filter').value='tdx';fields.get('filter').handlers.change();
  assert.equal(fields.get('rows').children.length,1);assert.equal(fields.get('rows').children[0].children[0].textContent,'000001');
  assert.match(fields.get('rows').children[0].children[7].title,/名单分类：original、tdx/);
  assert.doesNotMatch(fields.get('rows').children[0].children[7].textContent,/通达信试验名单/);
  fields.get('filter').value='original';fields.get('filter').handlers.change();assert.equal(fields.get('rows').children.length,2);
  assert.match(fields.get('summary').textContent,/管理库2只/);
}));
test('history UI separates checked old history from up-to-date daily data',async()=>fixture(async({fields})=>{
  assert.match(fields.get('preparation').textContent,/已校验1\/1/);
  const status=fields.get('rows').children[0].children[7].textContent;
  assert.match(status,/历史校验700条/);assert.match(status,/日线待更新/);assert.doesNotMatch(status,/日期已达标/);
}));
test('preparation uses saved version and is blocked while a stock edit is unsaved',async()=>fixture(async({fields,calls})=>{
  await fields.get('prepare').handlers.click();
  assert.ok(calls.some(call=>call.body?.action==='prepare-history'&&call.body.expected_version===1));
  const checkbox=fields.get('rows').children[1].children[3].children[0];checkbox.checked=true;checkbox.handlers.change();
  const before=calls.length;await fields.get('prepare').handlers.click();assert.equal(calls.length,before);assert.equal(fields.get('prepare').disabled,true);
}));
test('pausing historical preparation preserves unsaved stock edits',async()=>fixture(async({fields,calls})=>{
  const checkbox=fields.get('rows').children[1].children[3].children[0];checkbox.checked=true;checkbox.handlers.change();
  await fields.get('history-toggle').handlers.click();
  assert.ok(calls.some(call=>call.body?.action==='history-automatic'&&call.body.enabled===false));
  assert.match(fields.get('summary').textContent,/草稿未保存/);assert.equal(fields.get('prepare').disabled,true);
}));
test('gap view exposes dates and source failures, and excludes stale candidates from totals',async()=>fixture(async({fields,controller,preparation})=>{
  const stock={code:'000001',name:'fixture',state:'candidate_review',current:true,missing_dates:['2026-11-19'],checked_at:'2026-11-24',
    dates:[{state:'candidate_available'}],observations:[{source:'tencent',state:'observed',found_dates:['2026-11-19'],absent_dates:[],price_conflict_dates:['2026-11-18'],zero_volume_dates:[]},{source:'eastmoney',state:'unavailable',reason:'ProxyError'}]};
  preparation.gap_review={state:'reviewed',suspect_stocks:1,budget:{attempts:2,limit:12},stocks:[stock]};
  await controller.refresh();assert.match(fields.get('gap-summary').textContent,/找到候选1个日期/);
  const text=fields.get('gap-details').children[0].children.map(n=>n.textContent).join(' ');
  assert.match(text,/2026-11-19/);assert.match(text,/ProxyError/);assert.match(text,/价格差异1个日期/);
  stock.current=false;stock.state='stale';await controller.refresh();assert.match(fields.get('gap-summary').textContent,/找到候选0个日期/);
}));
test('gap review uses saved version and rejects an unsaved edit locally',async()=>fixture(async({fields,calls})=>{
  await fields.get('review-gaps').handlers.click();assert.ok(calls.some(c=>c.body?.action==='review-daily-gaps'&&c.body.expected_version===1));
  const box=fields.get('rows').children[1].children[3].children[0];box.checked=true;box.handlers.change();
  const count=calls.length;await fields.get('review-gaps').handlers.click();assert.equal(calls.length,count);assert.equal(fields.get('review-gaps').disabled,true);
}));
