import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';import vm from 'node:vm';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createMarketCenter} from '../market-center.mjs';import {centerBatch} from './paper-quote-fixtures.mjs';
import {createMarketRegistry} from '../market-registry.mjs';import {completeCandidate} from './market-registry-fixtures.mjs';
async function fixture(fn,{time='2026-12-02T05:40:02Z',sourceTime='2026-12-02T05:40:00.000Z',dates=['2026-12-02']}={}){const root=mkdtempSync(join(tmpdir(),'mquant-hub-ui-'));mkdirSync(join(root,'outputs/live-market-data'),{recursive:true});writeFileSync(join(root,'outputs/live-market-data/calendar.json'),JSON.stringify({dates}));let network=0;const now=()=>new Date(time),hub=createMarketCenter({projectRoot:root,timers:false,now,library:()=>({stocks:[{code:'000001',name:'原库离线样本'}]}),fetchQuotes:async()=>{network++;const batch=centerBatch(sourceTime);batch.receivedAt=time;return batch;}}),registry=createMarketRegistry({projectRoot:root,marketCenter:hub,python:'unused',now,fetchCandidate:async()=>completeCandidate()}),html=readFileSync(new URL('../market-center/index.html',import.meta.url),'utf8'),nodes=new Map(),calls=[];
 for(const m of html.matchAll(/<(\w+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)){const [,tag,a,id]=m;let value=a.match(/\bvalue="([^"]*)"/)?.[1]||'';if(tag==='select')value=html.slice(m.index).match(/<option value="([^"]*)"/)?.[1]||'';nodes.set(id,{id,value,innerHTML:'',textContent:'',disabled:false,hidden:false,className:''});}
 const get=id=>nodes.get(id),fetch=async(url,options={})=>{calls.push({url,...options});const parsed=new URL(url,'http://localhost'),name=parsed.pathname.split('/').at(-1),params=Object.fromEntries(parsed.searchParams),body=options.body?JSON.parse(options.body):{};let data,status=200;try{if(options.method==='POST'){if(name==='start')data=hub.start(body);else if(name==='pause')data=hub.pause();else if(name==='once')data=await hub.once(body);else if(name==='master-sync')data=hub.syncLibrary();else if(name==='master-upsert')data=hub.upsertMaster(body.records);else if(name==='registry-fetch')data=await registry.fetch();else if(name==='registry-import')data=registry.importStaged(body);else if(name==='registry-rollback')data=registry.rollback(body);else throw Error('unknown write');}else data=name==='status'?hub.status():name==='registry'?registry.status():name==='universe'?hub.universe(params):name==='master'?hub.master(params):name==='quotes'?hub.latest(params):{batches:hub.history()};}catch(e){status=400;data={error:e.message};}return {ok:status===200,status,json:async()=>JSON.parse(JSON.stringify(data))};};
 const context=vm.createContext({document:{getElementById:get,hidden:false},window:{},fetch,URLSearchParams,AbortController,Intl,Date,setTimeout:()=>1,clearTimeout(){},setInterval:()=>1});vm.runInContext(readFileSync(new URL('../market-center/market-center.js',import.meta.url),'utf8'),context);const flush=async()=>{for(let n=0;n<12;n++)await new Promise(r=>setImmediate(r));};await flush();const click=async id=>{assert.equal(get(id).disabled,false,id);await get(id).onclick();await flush();};try{return await fn({hub,registry,get,calls,network:()=>network,flush,click,context});}finally{hub.dispose();rmSync(root,{recursive:true,force:true});}}
test('center page has unique controls and a staged full-market listing review/import/rollback flow',()=>{const html=readFileSync(new URL('../market-center/index.html',import.meta.url),'utf8'),ids=[...html.matchAll(/id="([^"]+)"/g)].map(m=>m[1]);assert.equal(ids.length,new Set(ids).size);for(const s of ['未接通全市场推送','10,000 只','200 只分片','每批 200 只','载入全市场','当前新鲜度','交易所当前名单','未知','SQLite','账户暂停','获取并核对交易所名录','导入已核验快照','回退最近一次导入','北交所退市历史'])assert.ok(html.includes(s),s);});
test('opening and refreshing the center only reads cache and does not fetch a market source',()=>fixture(async({get,click,network,calls})=>{assert.equal(network(),0);await click('reload');assert.equal(network(),0);assert.equal(calls.some(c=>c.method==='POST'),false);assert.equal(get('masterCount').textContent,1);assert.match(get('scope').textContent,/尚未确认/);}));
test('one central acquisition displays both providers and current target coverage',()=>fixture(async({get,click,network})=>{get('targetCodes').value='000001';await click('once');assert.equal(network(),1);assert.equal(get('freshCount').textContent,'1 / 1');assert.match(get('quoteTable').innerHTML,/12.10/);assert.match(get('quoteTable').innerHTML,/非成交资格证明/);assert.match(get('batchTable').innerHTML,/2 \/ 0/);assert.match(get('batchTable').innerHTML,/sina 1 \/ 0 \/ 0；tencent 1 \/ 0 \/ 0/);assert.match(get('batchTable').innerHTML,/本地批量落盘耗时/);}));
test('legacy batch rows disclose absent provider details instead of inventing per-source zeros',()=>fixture(async({get,hub,click,network})=>{hub.ingest(centerBatch());const history=hub.history;hub.history=()=>history().map(b=>{const old={...b};delete old.providerResults;return old;});await click('reload');assert.match(get('batchTable').innerHTML,/旧批次未记录逐来源明细/);assert.equal(network(),0);}));
test('manual master entry does not change collection targets and labels unsupported boards',()=>fixture(async({get,hub,flush})=>{const before=[...hub.status().collection.codes];get('newCode').value='688001';get('newName').value='科创离线样本';get('newExchange').value='SH';get('listingDate').value='';get('masterForm').onsubmit({preventDefault(){}});await flush();assert.equal(hub.status().masterCount,2);assert.deepEqual(hub.status().collection.codes,before);assert.match(get('masterTable').innerHTML,/仅供行情观察/);}));
test('center controls reflect one running producer and pause without deleting quotes',()=>fixture(async({get,click,hub})=>{get('targetCodes').value='000001';await click('start');assert.equal(hub.status().collection.running,true);assert.equal(get('once').disabled,true);await hub.cycle();await click('pause');assert.equal(hub.status().collection.running,false);assert.equal(hub.latest().records.length,1);}));
test('reviewing an exchange snapshot is separate from atomic import and provides rollback controls',()=>fixture(async({get,click,hub})=>{await click('registryFetch');assert.equal(hub.status().masterCount,1);assert.equal(get('registryImport').disabled,false);assert.match(get('registryCoverage').textContent,/沪 1800 \/ 深 2200 \/ 北 500/);await click('registryImport');assert.equal(hub.status().masterCount,4505);assert.match(get('registryState').textContent,/已导入/);assert.equal(get('registryRollback').disabled,false);await click('registryRollback');assert.equal(hub.security('600000').listingStatus,'unknown');assert.match(get('registryState').textContent,/已回退/);}));


test('weekend acquisition displays closing snapshot coverage and no expired-time error',()=>fixture(async({get,click,network})=>{
  get('targetCodes').value='000001';await click('once');assert.equal(network(),1);
  assert.equal(get('message').className,'');assert.match(get('message').textContent,/休市.*收盘快照/);
  assert.equal(get('freshLabel').textContent,'主源休市快照 / 目标');assert.equal(get('freshCount').textContent,'1 / 1');
  assert.match(get('quoteTable').innerHTML,/休市收盘快照/);assert.doesNotMatch(get('quoteTable').innerHTML,/新鲜观察报价|已过期/);
  assert.match(get('providerSummary').innerHTML,/目标新鲜 0\/1 · 休市快照 1/);assert.match(get('batchTable').innerHTML,/sina 1 \/ 0 \/ 0；tencent 1 \/ 0 \/ 0/);
  assert.doesNotMatch(get('collectionNote').textContent,/异常|过期/);
},{time:'2026-12-05T09:44:40Z',sourceTime:'2026-12-04T16:15:00+08:00',dates:['2026-12-04','2026-12-07']}));

test('loading the local universe or a board stages the list without market requests and preserves edits across polls',()=>fixture(async({get,hub,network,click,calls,context})=>{
  const previous=hub.status().collection.codes;
  const codes=Array.from({length:5500},(_,i)=>String(600000+i));
  hub.universe=({exchange})=>exchange==='BJ'?{codes:['920001'],excluded:2,byExchange:{BJ:1}}:{codes,excluded:12,byExchange:{SH:5500}};
  await click('loadUniverse');
  assert.equal(calls.at(-1).url,'/market-center/api/universe');
  assert.equal(get('targetCodes').value,codes.join(','));
  assert.match(get('targetSummary').textContent,/5500 只 · 28 个分片/);
  assert.match(get('universeNote').textContent,/跳过 12 只/);
  get('exchange').value='BJ';
  get('exchange').onchange();
  assert.equal(get('loadMasterUniverse').textContent,'载入北京市场');
  await click('loadMasterUniverse');
  assert.equal(calls.at(-1).url,'/market-center/api/universe?exchange=BJ');
  assert.equal(get('targetCodes').value,'920001');
  get('targetCodes').value='688001,689009,920001';
  get('targetCodes').oninput();
  hub.upsertMaster([{code:'688001',name:'科创板测试'}]);
  await context.window.MarketCenterUI.refresh({quiet:true});
  assert.equal(get('targetCodes').value,'688001,689009,920001');
  await click('resetTargets');
  assert.equal(get('targetCodes').value,previous.join(','));
  assert.equal(network(),0);
  assert.equal(calls.some(c=>c.method==='POST'),false);
}));

test('queued acquisition displays per-round coverage separately from fresh targets and can be stopped without resending codes',()=>fixture(async({hub,get,click,calls})=>{
  const codes=Array.from({length:10000},(_,i)=>String(600000+i));
  const status=hub.status;
  const progress={total:10000,completed:3,chunks:50,covered:598,dual:511,failed:2,processed:600,phase:'running',elapsedMs:15000,errors:[{code:'600012',reason:'<缺失>'}]};
  let queued=false;
  hub.status=()=>{
    const view=status();
    if(queued){
      Object.assign(view.collection,{active:true,codes,targetCount:codes.length,progress});
      view.providers[0].targetFresh=312;
    }
    return view;
  };
  hub.once=async body=>{assert.deepEqual(body.codes,codes);queued=true;return {queued,center:hub.status()};};
  hub.pause=()=>{queued=false;return hub.status();};
  get('targetCodes').value=codes.join(',');
  await click('once');
  assert.equal(queued,true);
  assert.equal(get('progressBar').max,10000);
  assert.equal(get('progressBar').value,600);
  assert.equal(get('progressCovered').textContent,598);
  assert.equal(get('progressDual').textContent,511);
  assert.equal(get('progressFailed').textContent,2);
  assert.equal(get('currentFresh').textContent,'312 / 10000');
  assert.match(get('progressErrorList').innerHTML,/&lt;缺失&gt;/);
  assert.equal(get('loadUniverse').disabled,true);
  await click('pause');
  assert.equal(queued,false);
  const body=JSON.parse(calls.filter(c=>c.method==='POST').at(-1).body);
  assert.ok(!Object.hasOwn(body,'codes'));
}));

test('duplicate codes, unsupported ranges and over-capacity requests cannot start collection',()=>fixture(async({get,calls,click})=>{
  for(const bad of ['','600036,600036','810001',Array.from({length:10001},(_,i)=>String(600000+i)).join(',')]){
    get('targetCodes').value=bad;
    await click('once');
    assert.equal(get('message').className,'bad');
  }
  assert.equal(calls.some(c=>c.method==='POST'),false);
}));
