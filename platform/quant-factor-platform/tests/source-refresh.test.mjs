import test from 'node:test';
import assert from 'node:assert/strict';
import {createSourceRefresh} from '../source-refresh.mjs';

test('unified daily refresh retains the publication contract without starting a job on reads',()=>{
  let starts=0;const state={stage_size:5582,state:'partial',run_id:'checked-run',running:false,paper_publication:{state:'published',run_id:'checked-run',stocks:5569}};
  const api=createSourceRefresh({library:()=>({version:3,stocks:[]}),sourceCatalog:{status:()=>({revision:2,tdx_codes:[]})},allMarketData:{status:()=>state,start:()=>{starts++;return {accepted:true,message:'开始日K核验'};}},market:{get:()=>({meta:{available:100}})}});
  assert.equal(api.options().sources[0].count,5582);assert.equal(api.status('a-share-unified').paper_publication.stocks,5569);assert.equal(starts,0);
  assert.equal(api.start({source:'a-share-unified',expected_pool_version:3}).accepted,true);assert.equal(starts,1);
});
function fixture(extra={}) {
  const calls=[],lib={version:3,stocks:[{code:'000001',daily:true,quote:true}]},cat={revision:2,tdx_codes:['000001']};
  const controller=name=>({status:()=>({active:false,can_start:true,state:'synced',run_id:name,report:{run_id:name,coverage:{ready:1,total:1}},lanes:{quote:{run_id:'q'},minute:{run_id:'m'}}}),start:(...args)=>{calls.push([name,...args]);return{accepted:true};},isBusy:()=>false,isRunning:()=>false});
  const tdx=controller('tdx'),tdxHistory=controller('tdx-history'),intraday=controller('network'),daily=controller('history');
  const api=createSourceRefresh({library:()=>lib,sourceCatalog:{status:()=>cat},tdx,tdxHistory,intraday,daily,market:{get:source=>{calls.push(['data',source]);return{source};}},...extra});
  return{api,calls,lib,cat,tdxHistory};
}
test('shared source options preserve TDX and specify exact providers and pool counts',()=>{
  const {api}=fixture();assert.deepEqual(api.options().sources.map(s=>s.id),['tdx-history','tdx','sina-daily','sina']);assert.equal(api.options().pool_version,3);assert.equal(api.options().sources.find(s=>s.id==='sina').count,1);
});
test('refresh dispatches selected source to existing controller without changing automatic switches',()=>{
  const {api,calls}=fixture();for(const source of ['tdx-history','tdx','network','history'])assert.equal(api.start({source,expected_pool_version:3,expected_source_revision:2}).accepted,true);
  assert.deepEqual(calls,[['tdx-history',{expected_library_version:3}],['tdx',{expected_revision:2,expected_library_version:3}],['network','manual','both'],['history']]);
});
test('stale version and arbitrary method/source fail before any operation',()=>{
  const {api,calls}=fixture();for(const body of [{source:'order_stock',expected_pool_version:3,expected_source_revision:2},{source:'tdx',expected_pool_version:2,expected_source_revision:2},{source:'tdx',expected_pool_version:3,expected_source_revision:1}])assert.throws(()=>api.start(body));assert.equal(calls.length,0);
});
test('TDX quote cannot overlap its history job; cache read never starts any worker',()=>{
  const {api,calls,tdxHistory}=fixture();tdxHistory.isBusy=()=>true;assert.equal(api.start({source:'tdx',expected_pool_version:3,expected_source_revision:2}).accepted,false);assert.equal(calls.length,0);
  assert.deepEqual(api.data('network'),{source:'network'});assert.deepEqual(calls,[['data','network']]);assert.throws(()=>api.data('../cache'));
});
test('status carries lane run identity and does not promise completed requests are realtime',()=>{
  const {api}=fixture();assert.equal(api.status('network').run,'q|m');assert.match(api.status('network').note,/不等于源时间推进/);assert.equal(api.status('tdx').run,'tdx');assert.throws(()=>api.status('other'));
});

test('strategy source reads remain passive and refresh validates the saved account binding before collecting',()=>{
  const binding={ready:true,enabled:true,accountId:'one',targetCount:2,poolRevision:'pool-v1',note:'linked'};
  const strategyCollection={status:()=>binding,check:body=>{if(body.expected_account_id!==binding.accountId||body.expected_strategy_pool!==binding.poolRevision)throw Error('账户已变化');return binding;}};
  const {api,calls}=fixture({strategyCollection:()=>strategyCollection});
  assert.equal(api.options().sources[0].id,'strategy-collection');assert.equal(api.status('strategy-collection').strategy_collection.targetCount,2);assert.equal(calls.length,0);
  assert.throws(()=>api.start({source:'strategy-collection',expected_pool_version:3}),/已变化/);assert.equal(calls.length,0);
  binding.enabled=false;assert.throws(()=>api.start({source:'strategy-collection',expected_pool_version:3,expected_account_id:'one',expected_strategy_pool:'pool-v1'}),/先开启/);
  binding.enabled=true;api.start({source:'strategy-collection',expected_pool_version:3,expected_account_id:'one',expected_strategy_pool:'pool-v1'});assert.deepEqual(calls,[['network','manual','both']]);
});


test('Sina combined action dispatches both existing jobs and exposes their separate states',()=>{
  const {api,calls}=fixture();const result=api.start({source:'sina',expected_pool_version:3,expected_source_revision:2});
  assert.equal(result.accepted,true);assert.deepEqual(calls,[['network','manual','both'],['history']]);assert.ok(result.components.network.accepted);assert.ok(result.components.history.accepted);
  const state=api.status('sina');assert.equal(state.active,false);assert.ok(state.components.network);assert.ok(state.components.history);assert.equal(state.run,'["q|m","history"]');
});


test('unified simulation source fetches the current daily scope and exposes the publication receipt',()=>{
  let starts=0;const publication={state:'published',run_id:'daily-run',stocks:100,target:'2026-12-04'};
  const allMarketData={start:()=>{starts++;return{accepted:true,message:'daily started'};},status:()=>({stage_size:100,running:false,state:'ready',run_id:'daily-run',coverage:{fresh:100,total:100},paper_publication:publication})};
  const {api}=fixture({allMarketData});assert.equal(api.options().sources[0].id,'a-share-unified');assert.equal(api.options().sources[0].count,100);
  assert.equal(api.start({source:'a-share-unified',expected_pool_version:3}).accepted,true);assert.equal(starts,1);
  assert.deepEqual(api.status('a-share-unified').paper_publication,publication);assert.equal(api.status('a-share-unified').run,'daily-run');
  assert.deepEqual(api.data('a-share-unified'),{source:'a-share-unified'});assert.equal(starts,1);
});

test('optional table summary preserves publication and counts without leaking the full candle arrays',()=>{
  const feed={meta:{publication:{stocks:5575}},symbols:[{code:'000001',name:'示例',quote:{last:10},day:[{},{}],min:[],monthly:[{}],provenance:{sourceDate:'2026-12-11'}}]};
  const {api}=fixture({market:{get:()=>feed}});
  const small=api.data('a-share-unified',{summary:true});
  assert.equal(small.meta.publication.stocks,5575);
  assert.equal(small.symbols[0].dailyCount,2);
  assert.equal(small.symbols[0].minuteCount,0);
  assert.equal(small.symbols[0].quote.last,10);
  for(const field of ['day','min','monthly'])assert.equal(field in small.symbols[0],false);
  assert.equal(api.data('a-share-unified'),feed);
  assert.equal(api.data('sina',{summary:true}),feed);
});
