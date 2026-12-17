import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createQuoteRouter} from '../paper-quote-router.mjs';
import {createMarketCenter} from '../market-center.mjs';
import {createPaperAutomation} from '../paper-automation.mjs';
import {createStrategyFlow,strategyPool} from '../paper-strategy-flow.mjs';
import {centerBatch} from './paper-quote-fixtures.mjs';
import {paperDay} from '../paper-execution.mjs';

const days=['2026-12-01','2026-12-02','2026-12-03'];

test('strategy pool preserves verified K-line and MACD selection conditions',()=>{
  const kline=strategyPool({strategy_id:'paper_kline_adjusted_screen_v1',strategy_version:'kline-market-adjusted.v1',
    portfolio:[{symbol:'000001',target_weight:.1}]},[{code:'000001',score:.8,values:{weighted_kline_score:.8,trend_context:.5,distribution_risk:.2}}])[0];
  assert.deepEqual(kline.checks.map(row=>row.status),['passed','passed','passed']);
  assert.equal(kline.values.weighted_kline_score,.8);
  const macd=strategyPool({strategy_id:'paper_macd_csi300_v1',strategy_version:'macd-local-paper.v1',
    portfolio:[{symbol:'600036',target_weight:.1}]},[{code:'600036',macd:{previous:-.1,dif:.5,dea:.4,change:1.2}}])[0];
  assert.deepEqual(macd.checks.map(row=>row.status),['passed','passed','passed','passed']);
  assert.equal(macd.macd.dif,.5);
  const other=strategyPool({strategy_id:'unrelated',strategy_version:'v1',portfolio:[{symbol:'600036',target_weight:.1}]},
    [{code:'600036',values:{weighted_kline_score:.8}}])[0];
  assert.equal('checks' in other,false);
});

function fixture(t) {
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant-pool-flow-'));
  const dir=join(projectRoot,'outputs/live-market-data');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'calendar.json'),JSON.stringify({dates:days}));
  let ms=Date.parse('2026-12-02T01:30:00Z'), batch, api,vol=100000;
  const now=()=>new Date(ms), received=[];
  const row={strategy_id:'daily',strategy_version:'test.v1',strategy_name:'每日目标',runnable:true,
    gate_status:'ready_local_paper_watch',signal_date:days[1],portfolio_count:1,action:'TARGET_PORTFOLIO'};
  const catalogProvider=()=>({strategies:[row,{...row,strategy_id:'observe',action:'RECORD_ONLY'}]});
  const getSignal=()=>({schema_version:'signal.v1',signal_id:'daily-'+paperDay(now()),strategy_id:row.strategy_id,
    strategy_version:row.strategy_version,action:row.action,gate_status:row.gate_status,
    generated_at:now().toISOString(),signal_date:row.signal_date,effective_at:row.signal_date+'T09:30:00+08:00',
    expires_at:row.signal_date+'T15:00:00+08:00',portfolio:[{symbol:row.signal_date===days[1]?'000001':'600036',asset_type:'stock',target_weight:'.2'}]});
  const fetchQuotes=async codes=>{
    received.push(codes);
    const next=centerBatch(now().toISOString(),vol+=100000);
    next.codes=codes;
    for(const p of next.providers)p.data=codes.map(code=>({...p.data[0],code}));
    return next;
  };
  const marketCenter={ingest(b){batch=b;return {rejected:[]};},cachedBatch(){return batch||{providers:[]};}};
  const options={projectRoot,marketCenter,fetchQuotes,signalProvider:getSignal,now,catalogProvider,timers:false};
  function boot(){api?.dispose();api=createPaperAutomation(options);}
  boot();
  t.after(()=>{api.dispose();rmSync(projectRoot,{recursive:true,force:true});});
  const lane=()=>api.status().lanes.strategy;
  function act(action,extra={}){
    const s=lane();
    return api.action({account_id:s.account.id??null,revision:s.revision,request_id:randomUUID(),mode:'strategy',action,...extra}).lanes.strategy;
  }
  const create=(strategy_id='daily')=>act('create',{strategy_id,source:'dynamic',initialCash:100000,budgetPct:10,maxPositions:5,intervalSec:30});
  const start=()=>act('start',{autoBuy:true,autoSell:true});
  const tick=async (seconds=3)=>{ms+=seconds*1000;await api.tick();return lane();};
  return {catalog:()=>api.catalog(),lane,act,create,start,tick,boot,row,received,options,marketCenter};
}

test('catalog reports missing observation, source date, unsupported assets, review and calendar independently',()=>{
  const row={runnable:true,signal_date:days[1],action:'RECORD_ONLY',gate_status:'candidate',portfolio_count:0};
  let requested=false;
  const flow=createStrategyFlow({now:()=>new Date(days[1]+'T02:00:00Z'),calendar:()=>days,
    screen:{status:()=>({coverage:{admissionAllowed:false,latestAvailableDate:'2026-11-27'}})},
    catalogProvider:({refresh})=>{
      requested=refresh;
      return {strategies:[
        {...row,strategy_id:'kline_assisted_confirmation',observation:null,source_signal_date:null},
        {...row,strategy_id:'limited',observation:{allowed:false,reasons:['复核未达标']},source_signal_date:'2026-07-09',
          portfolio_count:15,unsupported_assets:true,unsupported_symbols:['688200'],factor_names:['量能稳定']},
        {...row,strategy_id:'watch',action:'TARGET_PORTFOLIO',gate_status:'ready_for_controlled_paper_watch',portfolio_count:1},
        {...row,strategy_id:'valid',action:'TARGET_PORTFOLIO',gate_status:'ready_controlled_paper_watch',portfolio_count:1}
      ]};
    }});
  const result=flow.catalog({refresh:true});
  assert.equal(requested,true);
  assert.equal(result.error,null);
  const lookup=id=>result.strategies.find(r=>r.id===id);
  assert.equal(lookup('kline_assisted_confirmation').signalDate,null);
  assert.match(lookup('paper_kline_adjusted_screen_v1').checks.join(''),/未配置.*2026-12-01.*2026-11-27/);
  assert.match(lookup('limited').checks.join(''),/复核未达标.*688200.*信号日期/);
  assert.deepEqual(lookup('limited').factors,['量能稳定']);
  assert.equal(lookup('watch').canCreate,false);
  assert.match(lookup('watch').reason,/不匹配/);
  assert.equal(lookup('valid').status,'ready');
});

test('catalog never promotes record-only, account starts empty and expired choices wait without collecting',async t=>{
  const f=fixture(t);
  assert.equal(f.catalog().strategies.find(s=>s.id==='observe').canCreate,false);
  assert.throws(()=>f.create('observe'),/只记录/);
  f.row.signal_date=days[0];
  assert.equal(f.catalog().strategies.find(s=>s.id==='daily').status,'waiting');
  const a=f.create();
  assert.equal(a.running,false);
  assert.equal(a.account.quotes.length,0);
  assert.equal(a.account.positions.length,0);
  assert.equal(f.start().status,'等待信号');
  assert.equal((await f.tick()).account.orders.length,0);
  assert.equal(f.received.length,0);
});

test('independent quote cadence fills between decisions and holds old positions across a change of target',async t=>{
  const f=fixture(t),id=f.create().account.id;
  let s=f.start();
  assert.equal(s.status,'等待行情',s.detail);
  s=await f.tick();
  assert.equal(s.account.orders.length,1,s.detail);
  assert.equal(s.account.trades.length,0);
  s=await f.tick();
  assert.equal(s.account.trades.length,1,s.detail);
  assert.equal(s.account.positions[0].sellable,0);
  f.row.signal_date=days[2];
  s=await f.tick(86400);
  assert.equal(s.account.id,id);
  assert.deepEqual(s.pool.map(q=>q.code),['600036']);
  assert.deepEqual(f.received.at(-1),['600036','000001']);
  assert.equal(s.account.positions.find(p=>p.code==='000001').sellable>0,true);
  for(let i=0;i<13;i++)s=await f.tick();
  assert.equal(s.account.trades.some(t=>t.side==='sell'&&t.code==='000001'),true,s.detail);
  assert.equal(s.summary.closed,1);
  assert.ok(s.account.integrity.ok);
  assert.equal(s.account.orders.length,3);
  s=await f.tick(34);
  assert.deepEqual(s.sync.codes,['600036']);
  assert.equal(s.account.integrity.ok,true);
  f.boot();
  assert.equal(f.lane().running,false);
  assert.equal(f.lane().autoSell,false);
  assert.equal(f.lane().account.id,id);
  assert.equal(f.lane().summary.closed,1);
});

test('a local quote store failure still disarms both sides and cancels reservations',async t=>{
  const f=fixture(t);
  f.create();f.start();
  assert.ok((await f.tick()).account.reservedCash>0);
  f.marketCenter.ingest=()=>{throw Error('测试行情中断');};
  const s=await f.tick();
  assert.equal(s.running,false);
  assert.equal(s.autoBuy||s.autoSell,false);
  assert.equal(s.account.reservedCash,0);
  assert.equal(s.account.orders[0].status,'已撤单');
});

test('a delayed response cannot fill after a user pause',async t=>{
  const f=fixture(t);
  let resolve;
  const fetch=f.options.fetchQuotes;
  f.options.fetchQuotes=codes=>new Promise(r=>{resolve=()=>r(fetch(codes));});
  f.boot();f.create();f.start();
  const p=f.tick();
  f.act('pause');
  resolve();
  const s=await p;
  assert.equal(s.running,false);
  assert.equal(s.account.trades.length,0);
  assert.equal(s.account.orders.length,0);
  assert.equal(s.account.lastSnapshot,null);
});

test('a later close does not invalidate the previous session or grant trading admission',()=>{
  const dates=days.slice(0,2).reverse().map(date=>({date,source:'paper-daily',referenceId:'a'.repeat(64)}));
  const coverage={latestAvailableDate:days[1],publishedThrough:days[1],availableDates:dates,admissionAllowed:false};
  let query;
  const screen={status:()=>({coverage}),start:q=>{query=q;}};
  const flow=createStrategyFlow({screen,calendar:()=>days,now:()=>new Date(days[1]+'T13:00:00Z')});
  const entry=()=>flow.catalog().strategies.find(s=>s.source==='market-screen');
  const profile={strategyId:entry().id,sourceKind:'market-screen'};
  assert.equal(entry().synced,true);assert.equal(entry().canCreate,false);
  assert.doesNotMatch(entry().checks.join(''),/需要/);
  flow.resolve(profile,{launch:true});assert.equal(query,undefined);
  coverage.admissionAllowed=true;
  flow.resolve(profile,{launch:true});
  assert.equal(query.as_of,days[0]);
  const previous=query.request_id;
  coverage.publicationHash='new';
  flow.resolve(profile,{launch:true});assert.notEqual(query.request_id,previous);
  dates.pop();
  assert.equal(entry().status,'waiting');
  assert.match(flow.resolve(profile).reason,/上一交易日/);
});

test('K line adapter starts a dedicated daily factor calculation only on complete previous-session inputs',()=>{
  const params={strategyId:'paper_kline_adjusted_screen_v1',sourceKind:'market-screen'};
  const state={coverage:{latestAvailableDate:days[0],admissionAllowed:true}};
  let request;
  const screen={status:()=>state,start:q=>{request=q;},signal:(strategy_id,id)=>({strategy_id,id})};
  const flow=createStrategyFlow({screen,calendar:()=>days,now:()=>new Date(days[2]+'T02:00:00Z')});
  assert.match(flow.resolve(params,{launch:true}).reason,/上一交易日/);
  assert.equal(request,undefined);
  state.coverage.latestAvailableDate=days[1];
  flow.resolve(params,{launch:true});
  assert.equal(request.as_of,days[1]);
  state.result={id:'verified',query:request,nextSession:days[2],selected:[]};
  assert.equal(flow.resolve(params).signal.id,'verified');
  state.coverage.admissionAllowed=false;
  assert.match(flow.resolve(params).reason,/仅记录/);
});

test('single source is observation-only; no cached substitute, backoff and recovery on a fresh pair',async t=>{
  const f=fixture(t),fetch=f.options.fetchQuotes,requests=[];
  let missing=true;
  f.options.fetchQuotes=async(codes,{onlyProvider})=>{
    requests.push(onlyProvider);
    const b=await fetch(codes);
    if(onlyProvider)b.providers=b.providers.filter(p=>p.provider===onlyProvider);
    else if(missing)Object.assign(b.providers[0],{data:[],error:'ReadTimeout: private diagnostics'});
    return b;
  };
  const cached=f.marketCenter.cachedBatch;
  f.marketCenter.cachedBatch=()=>{
    const b=structuredClone(cached());
    if(missing && b.receivedAt)b.providers=[centerBatch(b.receivedAt).providers[0],b.providers.at(-1)];
    return b;
  };
  f.boot();f.create();f.start();
  for(let i=0;i<4;i++){
    const s=await f.tick();
    assert.equal(s.sync.status,'行情源异常');
    assert.match(s.detail,/新浪 0\/1（请求超时）.*腾讯 1\/1.*双源通过 0\/1/);
    assert.doesNotMatch(s.detail,/private/);
    assert.equal(s.observations['000001'].provider,'腾讯');
    assert.equal(s.account.lastSnapshot,null);
    assert.equal(s.account.quotes[0].last,undefined);
    assert.equal(s.account.orders.length,0);
    assert.ok(s.running&&s.autoBuy&&s.autoSell);
  }
  assert.deepEqual(requests,[undefined,undefined,undefined,'tencent']);
  missing=false;
  const wait=await f.tick(18);
  assert.equal(wait.account.orders.length,0);
  assert.equal(wait.sync.health.verified,0);
  const ok=await f.tick(9);
  assert.equal(ok.sync.health.verified,1);
  assert.equal(ok.sync.status,'已同步');
  assert.deepEqual(ok.observations,{});
  assert.equal(ok.account.orders.length,1);
  assert.equal(ok.account.trades.length,0);
  assert.equal(ok.account.quotes[0].baselineReset,true);
  const final=await f.tick();
  assert.equal(final.account.trades.length,1);
  assert.ok(final.account.integrity.ok);
});

test('403 and 429 respect provider cooldown; no opposite-side fallback, even during scheduled scans',async t=>{
  for(const httpStatus of [403,429]){
    const f=fixture(t),fetch=f.options.fetchQuotes;
    const calls=[];
    f.options.fetchQuotes=async(codes,{onlyProvider})=>{
      calls.push(onlyProvider);
      const b=await fetch(codes);
      if(onlyProvider)b.providers.splice(1);
      else if(calls.length===1)Object.assign(b.providers[1],{data:[],httpStatus,retryAfterSec:360,error:'denied'});
      return b;
    };
    f.boot();f.create();f.start();
    const s=await f.tick();
    assert.match(s.detail,new RegExp('HTTP '+httpStatus));
    assert.equal(s.observations['000001'].provider,'新浪');
    assert.equal((await f.tick(301)).account.orders.length,0);
    assert.equal(calls.at(-1),'sina');
    assert.equal((await f.tick(59)).account.orders.length,1);
    assert.equal(calls.at(-1),undefined);
  }
});

test('mismatch, stale prices and total outage block new orders while monitoring continues',async t=>{
  const f=fixture(t),fetch=f.options.fetchQuotes;
  let i=0;
  f.options.fetchQuotes=async codes=>{
    const b=await fetch(codes);
    if(++i===1)b.providers[1].data[0].last+=1;
    else if(i===2)for(const p of b.providers)p.data[0].source_time='2026-12-02T01:29:00Z';
    else if(i===3)for(const p of b.providers)Object.assign(p,{data:[],error:'Timeout'});
    return b;
  };
  f.boot();f.create();f.start();
  const mismatch=await f.tick();
  assert.match(mismatch.detail,/价差异/);
  assert.equal(mismatch.account.orders.length,0);
  const stale=await f.tick();
  assert.equal(stale.sync.health.verified,0);
  assert.deepEqual(stale.observations,{});
  assert.match(stale.detail,/过期/);
  const waiting=await f.tick();
  assert.match(waiting.detail,/暂停交易并自动重试/);
  assert.ok(waiting.running&&waiting.autoBuy&&waiting.autoSell);
  assert.equal(waiting.account.orders.length,0);
  assert.equal((await f.tick()).account.orders.length,1);
  assert.equal((await f.tick()).account.trades.length,1);
});

test('Tencent-only mode keeps a legacy dynamic account and trades only after a new volume interval',async t=>{
  const f=fixture(t);
  const {account}=f.create();
  assert.match(account.sourceBinding,/sina/);
  const fetch=f.options.fetchQuotes;
  const calls=[];
  f.options.quoteMode='tencent-only';
  f.options.fetchQuotes=async(codes,options)=>{
    calls.push(options.onlyProvider);
    const b=await fetch(codes);
    b.providers=b.providers.filter(p=>p.provider==='tencent');
    return b;
  };
  f.boot();
  f.start();
  let s=await f.tick();
  assert.equal(s.quoteMode,'tencent-only');
  assert.equal(s.account.id,account.id);
  assert.equal(s.account.sourceBinding,account.sourceBinding);
  assert.equal(s.sync.health.verified,1,s.detail);
  assert.equal(s.sync.health.providers.length,1);
  assert.match(s.sync.health.detail,/腾讯单源通过 1\/1/);
  assert.equal(s.account.quotes[0].quoteSource,'tencent');
  assert.equal(s.account.quotes[0].crossCheckProvider,null);
  assert.equal(s.account.quotes[0].availableVolume,0);
  assert.equal(s.account.orders.length,1,s.detail);
  assert.equal(s.account.trades.length,0);
  s=await f.tick();
  assert.equal(s.account.trades.length,1);
  assert.equal(s.account.trades[0].quoteSource,'tencent');
  assert.equal(s.account.trades[0].quoteMode,'tencent-only');
  assert.equal(s.account.integrity.ok,true);
  assert.deepEqual(calls,['tencent','tencent']);
  assert.equal(s.brokerExecutionAllowed,false);
});

test('Tencent-only ignores Sina, rejects invalid data and stops if Tencent fails',async t=>{
  const f=fixture(t),fetch=f.options.fetchQuotes;
  let round=0;
  f.options.quoteMode='tencent-only';
  f.options.fetchQuotes=async(codes,options)=>{
    assert.equal(options.onlyProvider,'tencent');
    const b=await fetch(codes);
    if(!round++)delete b.providers[1].data[0].reported_limit_candidates;
    else b.providers[1]={provider:'tencent',data:[],error:'ReadTimeout'};
    return b;
  };
  f.boot();
  assert.match(f.create().account.sourceBinding,/tencent/);
  f.start();
  const waiting=await f.tick();
  assert.equal(waiting.sync.health.verified,0);
  assert.equal(waiting.account.orders.length,0);
  assert.match(waiting.detail,/价格边界/);
  const stopped=await f.tick();
  assert.equal(stopped.running,false);
  assert.equal(stopped.autoBuy,false);
  assert.equal(stopped.autoSell,false);
  assert.match(stopped.detail,/腾讯单源不可用/);
  assert.equal(stopped.account.orders.length,0);
});

// Exercise the production router, store, quote pump and paper desk together.
function routedFixture(t){
  const f=fixture(t),{now,projectRoot}=f.options,offline=new Set(),calls=[];
  const fetchQuotes=createQuoteRouter({now,fetchProvider:async(codes,{onlyProvider:provider})=>{
    calls.push(provider);
    if(offline.has(provider))throw Error('ReadTimeout');
    const b=centerBatch(now().toISOString(),100000+10000*now().getUTCSeconds());
    const feed=b.providers[provider==='sina'?0:1];
    feed.provider=provider;
    feed.data=codes.map(code=>({...feed.data[0],code,source:provider+'.quote'}));
    return {...b,codes,providers:[feed]};
  }});
  const hub=createMarketCenter({projectRoot,now,fetchQuotes,timers:false});
  t.after(()=>hub.dispose());
  f.options.marketCenter=hub;
  f.options.fetchQuotes=hub.requestQuotes;
  f.boot();f.create();f.start();
  return {...f,offline,hub,calls};
}
for(const down of ['sina','tencent'])test('dynamic account uses Eastmoney after losing '+down+' and returns to normal without replay',async t=>{
  const f=routedFixture(t);
  f.offline.add(down);
  const first=await f.tick(),q=first.account.quotes[0];
  assert.equal(first.sync.health.verified,1,first.detail);
  assert.deepEqual(first.sync.health.problems,{});
  assert.equal(q.quoteSource,down==='sina'?'tencent':'sina');
  assert.equal(q.crossCheckProvider,'eastmoney');
  assert.deepEqual(first.observations,{});
  assert.ok(first.running&&first.autoBuy&&first.autoSell);
  assert.equal(first.account.orders.length,1);
  assert.equal(first.account.trades.length,0);
  const filled=await f.tick();
  assert.equal(filled.account.trades[0].crossCheckProvider,'eastmoney');
  assert.equal(f.hub.latest({provider:'eastmoney'}).records.length,1);
  f.offline.clear();
  const normal=await f.tick();
  assert.equal(normal.account.quotes[0].crossCheckProvider,'tencent');
  assert.equal(normal.account.quotes[0].baselineReset,true);
  assert.deepEqual(f.calls,['sina','tencent','eastmoney','sina','tencent','eastmoney','sina','tencent']);
  assert.equal(normal.account.orders.length,1);
  assert.equal(normal.account.trades.length,1);
  assert.ok(normal.account.integrity.ok);
});

test('single and total loss preserve the pending order, invalidate the last pair and wait for a new interval',async t=>{
  const f=routedFixture(t),first=await f.tick();
  f.offline.add('sina');f.offline.add('eastmoney');
  const single=await f.tick();
  assert.equal(single.observations['000001'].provider,'腾讯');
  assert.equal(single.sync.health.verified,0);
  assert.equal(single.account.trades.length,0);
  assert.ok(single.account.quotes[0].problem);
  assert.equal(f.hub.latest({provider:'sina'}).records.length,1);
  assert.deepEqual(f.hub.cachedBatch(['000001'],{currentOnly:true}).providers.map(p=>p.data.length),[0,1,0]);
  f.offline.add('tencent');
  const outage=await f.tick();
  assert.ok(outage.running&&outage.autoBuy&&outage.autoSell&&outage.sync.health.outage);
  assert.deepEqual(outage.observations,{});
  assert.equal(outage.account.reservedCash,first.account.reservedCash);
  assert.equal(outage.account.orders[0].status,'待成交');
  f.offline.clear();
  const base=await f.tick();
  assert.equal(base.account.quotes[0].baselineReset,true);
  assert.equal(base.account.trades.length,0);
  const filled=await f.tick();
  assert.equal(filled.account.trades.length,1);
  assert.equal(filled.account.trades[0].orderId,first.account.orders[0].id);
  const before=filled.account.positions[0].qty;
  for(const p of ['sina','tencent','eastmoney'])f.offline.add(p);
  const lost=await f.tick();
  assert.equal(lost.account.positions[0].qty,before);
  assert.equal(lost.account.trades.length,1);
  f.act('pause');f.offline.clear();
  const paused=await f.tick(60);
  assert.ok(!paused.running&&!paused.autoBuy&&!paused.autoSell);
  assert.equal(paused.account.trades.length,1);
  assert.ok(paused.account.integrity.ok);
});
