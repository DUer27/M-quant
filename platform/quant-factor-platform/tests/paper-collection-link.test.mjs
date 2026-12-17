import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createQuoteRouter} from '../paper-quote-router.mjs';
import {createMarketCenter} from '../market-center.mjs';
import {createPaperDesk} from '../paper-desk.mjs';
import {createPaperLiveFeed} from '../paper-live-feed.mjs';
import {createPaperIntradayTrader} from '../paper-intraday-trader.mjs';
import {createPaperAccountSetup} from '../paper-account-setup.mjs';
import {createPaperCollectionLink} from '../paper-collection-link.mjs';
import {centerBatch} from './paper-quote-fixtures.mjs';
import {deskUI} from './paper-desk-ui-harness.mjs';

async function fixture(fn,{codes=['000001'],time='2026-12-02T13:40:00+08:00',fetchMinute,provider}={}){
  const root=mkdtempSync(join(tmpdir(),'mquant-linked-'));let ms=Date.parse(time),volume=100000,signal;
  const write=(path,value)=>{mkdirSync(join(root,path,'..'),{recursive:true});writeFileSync(join(root,path),JSON.stringify(value));};
  const now=()=>new Date(ms),advance=value=>ms+=value;
  write('outputs/live-market-data/calendar.json',{dates:['2026-12-02','2026-12-03','2026-12-04','2026-12-07']});
  const focus={automation_sealed:true,automatic_enabled:false};write('platform/quant-factor-platform/config/intraday-trial.json',focus);
  signal={schema_version:'signal.v1',strategy_id:'linked',strategy_version:'v1',signal_id:'linked:1',signal_date:'2026-12-02',effective_at:'2026-12-02T13:00:00+08:00',expires_at:'2026-12-02T15:00:00+08:00',action:'TARGET_PORTFOLIO',gate_status:'ready_controlled_paper_watch',portfolio:codes.map(symbol=>({symbol,asset_type:'stock',target_weight:.2/codes.length,target_quantity:null}))};
  const desk=createPaperDesk({projectRoot:root,now,timers:false}),hub=createMarketCenter({projectRoot:root,now,timers:false,fetchQuotes:provider?createQuoteRouter({now,fetchProvider:(codes,opts)=>provider(codes,opts,now)}):async()=>{const b=centerBatch(now().toISOString(),volume);volume+=30000;return b;}}),feed=createPaperLiveFeed({projectRoot:root,desk,marketCenter:hub,now,timers:false}),trader=createPaperIntradayTrader({projectRoot:root,desk,marketCenter:hub,now,signalProvider:()=>signal}),setup=createPaperAccountSetup({desk,now,signalProvider:()=>signal});
  const create=()=>{const current=desk.status(),draft=setup.preview({strategy_id:'linked',mode:'external',initial_cash:100000,allocation_scale:.5});return setup.create({preview_id:draft.previewId,request_id:'create-'+Math.random(),expected_id:current.id,expected_revision:current.revision});};
  create();const calls=[];
  const sample=(code,provider)=>{const d=new Date(ms+8*3600000).toISOString().replace('Z','+08:00'),time=d.slice(0,16)+':00+08:00';return {schema:'paper.intraday-observation.v1',code,provider,source:provider+'.minute',adjust:'none',sourceTime:time,receivedAt:d,closureVerified:false,rows:[{time,open:10,high:11,low:9,close:10,volume_shares:1000,amount_yuan:10000}]};};
  const fetch=async args=>{calls.push({code:args.code,provider:args.provider});return fetchMinute?fetchMinute(args,{sample,now}):sample(args.code,args.provider);};
  const makeLink=()=>createPaperCollectionLink({projectRoot:root,desk,marketCenter:hub,feed,trader,now,timers:false,fetchMinute:fetch});
  let link=makeLink();const body=()=>({account_id:desk.status().id,expected_revision:desk.status().revision,provider:'sina',strategy_id:'linked',min_signal_interval_ms:5000});
  const cycle=async()=>{await hub.cycle();for(let n=0;n<12;n++)await new Promise(r=>setImmediate(r));};
  try{await fn({root,write,focus,now,advance,desk,hub,feed,trader,setup,calls,sample,body,cycle,create,makeLink,get link(){return link;},set link(value){link=value;},setSignal:value=>signal={...signal,...value}});}
  finally{link.dispose();await link.drain();trader.dispose();feed.dispose();hub.dispose();desk.dispose();rmSync(root,{recursive:true,force:true});}
}

test('screen-bound pool drives minute collection and real shared quotes through paper fills without opening global collection',()=>fixture(async f=>{
  assert.throws(()=>f.hub.start({codes:['000001']}),/封存/);
  const initial=f.desk.status();assert.equal(f.link.start(f.body()).phase,'running');await f.link.drain();
  assert.deepEqual(f.calls,[{code:'000001',provider:'sina'}]);assert.equal(f.link.status().lastRound.fresh,1);
  assert.deepEqual(f.hub.status().collection.codes,['000001']);assert.equal(f.hub.status().collection.scope,'paper-account');
  assert.equal(f.desk.status().revision,initial.revision);assert.equal(f.desk.status().trades.length,0);
  await f.cycle();assert.equal(f.desk.status().orders.length,1);f.advance(3000);await f.cycle();assert.equal(f.desk.status().trades.length,1);
  assert.equal(f.desk.status().brokerExecutionAllowed,false);assert.equal(f.desk.status().integrity.ok,true);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root,'platform/quant-factor-platform/config/intraday-trial.json'))),f.focus);
  assert.equal(existsSync(join(f.root,'platform/quant-factor-platform/config/stock-library.json')),false);
  for(let n=0;n<10;n++)f.link.tick();assert.equal(f.calls.length,1);
  f.advance(60000);f.link.tick();await f.link.drain();assert.equal(f.calls.length,2);
  f.link.pause();assert.equal(f.feed.status().running,false);assert.equal(f.trader.status().running,false);assert.equal(f.hub.status().collection.running,false);
}));

test('waiting opens at continuous session, skips lunch and ends at close; restart never re-arms',()=>fixture(async f=>{
  const start=f.link.start(f.body());assert.equal(start.phase,'waiting');assert.equal(start.nextOpenAt,'2026-12-02T01:30:00.000Z');assert.equal(f.calls.length,0);assert.equal(f.hub.status().collection.running,false);
  f.advance(30*60000);f.link.tick();await f.link.drain();assert.equal(f.calls.length,1);
  f.advance(150*60000);f.link.tick();await f.link.drain();assert.equal(f.calls.length,1);assert.equal(f.link.status().enabled,true);
  f.advance(60*60000);f.link.tick();await f.link.drain();assert.equal(f.calls.length,2);
  f.link.dispose();f.link=f.makeLink();assert.equal(f.link.status().enabled,false);assert.equal(f.trader.status().running,false);assert.equal(f.hub.status().collection.running,false);
  f.link.start(f.body());await f.link.drain();f.advance(120*60000);f.link.tick();assert.equal(f.link.status().enabled,false);assert.match(f.link.status().notice,/会话结束/);
},{time:'2026-12-02T09:00:00+08:00'}));

test('50 stocks use at most four workers, reuse minute parser and fallback sources independently of quote execution',()=>{
  let active=0,max=0;
  return fixture(async f=>{
    f.link.start(f.body());await f.link.drain();assert.equal(f.link.status().lastRound.fresh,50);assert.equal(max,4);
    assert.equal(f.calls.filter(c=>c.provider==='sina').length,50);assert.equal(f.calls.filter(c=>c.provider==='eastmoney').length,1);
    const row=f.link.status().observations['000002'];assert.equal(row.provider,'eastmoney');assert.equal(row.attempts[0].error,'offline');assert.equal(f.link.minute('000002').observations[1].data.closureVerified,false);
    f.advance(181000);assert.equal(f.link.status().observations['000002'].fresh,false);
  },{codes:Array.from({length:50},(_,i)=>String(i+1).padStart(6,'0')),fetchMinute:async(args,f)=>{active++;max=Math.max(max,active);await new Promise(r=>setImmediate(r));active--;if(args.code==='000002'&&args.provider==='sina')throw Error('offline');return f.sample(args.code,args.provider);}});
});

test('pause aborts in-flight work, discards late data and never starts queued symbols',()=>{
  let resolve,pendingSignal;
  return fixture(async f=>{
    f.link.start(f.body());await new Promise(r=>setImmediate(r));assert.equal(f.calls.length,4);f.link.pause();assert.equal(pendingSignal.aborted,true);resolve();await f.link.drain();assert.equal(f.calls.length,4);assert.equal(f.link.status().lastRound,null);assert.deepEqual(f.link.status().observations,{});
    assert.equal(existsSync(join(f.root,'outputs/live-market-data/providers/paper-linked-minutes/sina/000001.json')),false);
  },{codes:['000001','000002','000003','000004','000005'],fetchMinute:(args,f)=>{pendingSignal=args.signal;return new Promise(r=>{const old=resolve;resolve=()=>{old?.();r(f.sample(args.code,args.provider));};});}});
});

test('switching accounts stops old pool without sending old observations to the new account',()=>fixture(async f=>{
  f.link.start(f.body());await f.link.drain();const old=f.desk.status().id;f.create();assert.notEqual(f.desk.status().id,old);
  f.link.tick();assert.equal(f.link.status().enabled,false);assert.equal(f.feed.status().running,false);assert.equal(f.trader.status().running,false);assert.equal(f.desk.status().orders.length,0);assert.throws(()=>f.link.minute('000001'),/当前联动账户/);
  assert.equal(f.link.start(f.body()).enabled,true);await f.link.drain();assert.equal(f.hub.status().collection.codes.length,1);
}));

test('RECORD_ONLY signals and broken sources do not produce orders; center pause stops both lanes',()=>fixture(async f=>{
  f.setSignal({action:'RECORD_ONLY',gate_status:'blocked'});f.link.start(f.body());await f.link.drain();await f.cycle();assert.equal(f.desk.status().orders.length,0);assert.equal(f.link.status().lastRound.fresh,0);assert.ok(f.link.status().lastError);
  f.hub.pause();f.link.tick();assert.equal(f.link.status().enabled,false);assert.equal(f.trader.status().running,false);
},{fetchMinute:async()=>{throw Error('source offline');}}));

test('invalid revision, expired calendar and corrupted control files fail closed',()=>fixture(async f=>{
  assert.throws(()=>f.link.start({...f.body(),expected_revision:-1}),/版本/);assert.equal(f.calls.length,0);
  f.write('outputs/live-market-data/calendar.json',{dates:['2026-12-01']});assert.throws(()=>f.link.start(f.body()),/日历/);
  f.link.dispose();const path='outputs/live-market-data/paper-collection-link/controller.json';f.write(path,{schema:'broken'});const bytes=readFileSync(join(f.root,path));f.link=f.makeLink();assert.throws(()=>f.link.start(f.body()),/损坏/);assert.deepEqual(readFileSync(join(f.root,path)),bytes);
}));

test('page explicitly arms the bound pool, displays opening wait and pauses without auto-creating accounts or requesting quotes',()=>fixture(async f=>{
  const revision=f.desk.status().revision,ui=await deskUI(f.desk,{liveFeed:f.feed,collectionLink:f.link,intradayTrader:f.trader,now:f.now});
  assert.equal(ui.calls.some(c=>c.options.method==='POST'),false);assert.equal(ui.get('intradayStrategyId').value,'linked');
  await ui.click('intradayStart');assert.equal(f.link.status().phase,'waiting');assert.match(ui.get('intradayStatus').textContent,/等待开盘/);assert.equal(ui.get('intradayStart').disabled,true);assert.equal(ui.get('intradayPause').disabled,false);
  for(const page of ['plan','monitor','review','flow','execution']){ui.ui.navigate(page);for(const tab of ['workspaceTabStocks','workspaceTabRecords','workspaceTabFlow'])await ui.click(tab);assert.equal(f.link.status().enabled,true);assert.equal(f.link.status().phase,'waiting');}
  await ui.click('workspaceTabRecords');assert.match(ui.get('workspaceRecordRows').innerHTML,/采集联动已安排/);assert.match(ui.get('workspaceRecordRows').innerHTML,/下次开盘/);
  assert.equal(f.calls.length,0);assert.equal(f.desk.status().revision,revision);assert.equal(f.desk.accounts().accounts.length,1);
  await ui.click('intradayPause');assert.equal(f.link.status().enabled,false);assert.equal(ui.get('intradayStart').disabled,false);
},{time:'2026-12-02T09:00:00+08:00'}));

test('pausing the link retains another center consumer and paper targets never overwrite the saved global pool',()=>fixture(async f=>{
  const original=f.hub.status().collection.codes;
  const unsubscribe=f.hub.subscribe('independent-observer',()=>{}, {codes:['000001']});
  f.link.start(f.body());await f.link.drain();f.link.pause();assert.equal(f.hub.status().collection.running,true);assert.deepEqual(f.hub.status().consumers.map(c=>c.id),['independent-observer']);
  const other=createMarketCenter({projectRoot:f.root,now:f.now,timers:false});
  try{assert.deepEqual(other.status().collection.codes,original);assert.equal(other.status().collection.running,false);}finally{other.dispose();}
  unsubscribe();f.hub.pause();
}));

test('failed activation rolls back account consumers without starting minute requests',()=>fixture(async f=>{
  const unsubscribe=f.hub.subscribe('other-pool-observer',()=>{}, {codes:['600036']});
  const result=f.link.start(f.body());assert.equal(result.enabled,false);assert.match(result.lastError,/消费者依赖/);assert.equal(f.calls.length,0);assert.equal(f.trader.status().running,false);assert.equal(f.feed.status().running,false);assert.equal(f.hub.status().collection.running,false);
  unsubscribe();
}));

test('a denied primary is isolated and a linked account keeps its signal, orders and position through an outage',async()=>{
  let outage=false,volume=100000;
  const seen=[];
  const provider=async(codes,{onlyProvider:name},now)=>{
    seen.push(name);
    const b=centerBatch(now().toISOString(),volume);
    const p=b.providers[name==='sina'?0:1];
    p.provider=name;p.data[0].source=name+'.quote';
    if(name==='sina')Object.assign(p,{httpStatus:429,error:'HTTP 429',data:[]});
    if(outage)Object.assign(p,{data:[],error:'ReadTimeout'});
    return {...b,providers:[p]};
  };
  await fixture(async f=>{
    f.link.start(f.body());await f.link.drain();await f.cycle();
    const first=f.desk.status();
    assert.equal(first.orders.length,1,JSON.stringify(f.trader.status().lastEvent));
    assert.ok(f.link.tick().enabled&&f.hub.status().collection.running);
    assert.equal(f.hub.status().collection.progress.dual,1);
    assert.deepEqual(f.feed.status().lastRound.pairs,['腾讯＋东方财富']);
    assert.ok(f.feed.status().lastRound.providers[0].retryAt);
    outage=true;f.advance(3000);await f.cycle();
    assert.ok(f.link.tick().enabled);
    assert.equal(f.desk.status().orders[0].status,'待成交');
    assert.equal(f.desk.status().trades.length,0);
    outage=false;volume+=30000;f.advance(3000);await f.cycle();
    assert.equal(f.desk.status().trades.length,0);
    assert.equal(f.desk.status().quotes[0].baselineReset,true);
    volume+=30000;f.advance(3000);await f.cycle();
    const last=f.desk.status();
    assert.equal(last.orders.length,1);assert.equal(last.trades.length,1);
    assert.equal(last.trades[0].crossCheckProvider,'eastmoney');
    assert.equal(seen.filter(p=>p==='sina').length,1);
    assert.ok(last.integrity.ok);
  },{provider});
});
