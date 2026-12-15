import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperResearch} from '../paper-research.mjs';
import {scoreMacd} from '../paper-research-worker.mjs';
import {createPaperAutomation} from '../paper-automation.mjs';
import {createStrategyFlow} from '../paper-strategy-flow.mjs';
import {paperHash} from '../paper-execution.mjs';
import {KLINE_FORMULA_SHA256} from '../backtest/kline-factors.mjs';
import {centerBatch} from './paper-quote-fixtures.mjs';

const days=['2026-12-01','2026-12-02','2026-12-03'];
const sha=data=>createHash('sha256').update(data).digest('hex');
const request=(s,action='watch')=>({strategy_id:s.id,strategy_version:s.version,action});
function fixture(t){
  const projectRoot=mkdtempSync(join(tmpdir(),'paper-research-test-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  const dir=join(projectRoot,'outputs/live-market-data'),app=join(projectRoot,'platform/quant-factor-platform');
  for(const d of [dir,join(app,'config'),join(app,'data')])mkdirSync(d,{recursive:true});
  const calendar=JSON.stringify({dates:days});
  writeFileSync(join(dir,'calendar.json'),calendar);
  writeFileSync(join(app,'config/stock-library.json'),'{}');
  const calendarHash=sha(calendar),libraryHash=sha('{}');
  const row={strategy_id:'kline_assisted_confirmation',strategy_version:'v1',action:'RECORD_ONLY',portfolio_count:0,
    observation:null,signal_date:null,runnable:true,gate_status:'not_admitted'};
  const catalogProvider=()=>({strategies:[row]});
  let ms=Date.parse(days[0]+'T20:00:00+08:00');
  const now=()=>new Date(ms);
  const receipt={availableDates:[{date:days[0],source:'paper-daily',referenceId:sha('ref')}],publishedThrough:days[0],publicationHash:sha('pub')};
  const selected=[{rank:1,code:'000001',score:95,target_weight:.1,values:{weighted_kline_score:.72,trend_context:.65,distribution_risk:.2}}];
  const result={dataDate:days[0],nextSession:days[1],formula:{formulaSha256:KLINE_FORMULA_SHA256},
    provenance:{priceSource:'paper-daily',calendarHash,libraryHash,publicationHash:receipt.publicationHash,
      inputsHash:sha('inputs'),referenceId:sha('ref')},universe:{eligible:298,sourceMembers:300},
    kline:{selected,matched:1,unsupported:0},macd:{matched:0,selected:[],unsupported:0}};
  let count=0;
  const config={projectRoot,now,catalogProvider,compute:async()=>{count++;return result;},coverage:()=>receipt};
  const service=createPaperResearch(config);
  const flow=createStrategyFlow({...config,research:service});
  const item=(id='paper_kline_csi300_v2')=>flow.catalog().strategies.find(x=>x.id===id);
  const profile={sourceKind:'market-screen',strategyId:item().id,strategyVersion:item().version};
  const time=stamp=>{ms=Date.parse(stamp);};
  return {config,service,item,dir,receipt,result,row,now,profile,time,count:()=>count,advance:s=>ms+=1000*s};
}
test('catalog reads are passive, observation records stable daily evidence and never promotes an original signal',async t=>{
  const f=fixture(t),{service,item}=f;
  assert.equal(item().canCreate,false);
  assert.equal(existsSync(join(f.dir,'paper-research')),false);
  await service.action({action:'check'});
  const first=item();
  assert.equal(first.level,'模拟级');
  assert.equal(first.signalDate,days[1]);
  assert.equal(first.research.history.length,0);
  assert.equal(item('paper_macd_csi300_v1').canCreate,false);
  assert.match(item('paper_macd_csi300_v1').reason,/源码/);
  assert.ok(!service.resolve(f.profile).signal);
  await service.action(request(first));
  await service.action(request(first,'check'));
  assert.equal(item().research.history.length,1);
  assert.equal(item().research.history[0].signalId,first.research.report.signalId);
  await service.tick();assert.equal(f.count(),3);
  const restored=createPaperResearch(f.config);
  assert.equal(createStrategyFlow({...f.config,research:restored}).catalog().strategies.find(x=>x.id===first.id).research.watching,true);
  await restored.action(request(first,'pause'));
  assert.equal(item().research.watching,false);
  assert.equal(item().research.history.length,1);
  await service.action(request(item(f.row.strategy_id)));
  assert.equal(item(f.row.strategy_id).canCreate,false);
  assert.equal(item(f.row.strategy_id).action,'RECORD_ONLY');
  assert.equal(item(f.row.strategy_id).research.history.length,1);
  const research=item(f.row.strategy_id).research;
  assert.equal(research.report.study.action,'RECORD_ONLY');
  assert.notEqual(research.report.study.signalId,first.research.report.signalId);
  assert.equal(research.history[0].positions[0].code,'000001');
  assert.equal(research.history[0].action,'RECORD_ONLY');
  assert.equal(item().research.watching,false);
  assert.equal(existsSync(join(f.dir,'paper-strategy')),false);
  await assert.rejects(service.action({...request(first),portfolio:[{symbol:'000001'}]}));
  await assert.rejects(service.action({...request(first),strategy_version:'other'}));
  await assert.rejects(service.action({action:'watch'}));
});
test('only verified prior sessions may trade, stale reports and corrupted data fail closed',async t=>{
  const f=fixture(t);
  await f.service.action(request(f.item()));
  const resolve=()=>f.service.resolve(f.profile);
  f.time(days[1]+'T09:31:00+08:00');
  assert.equal(resolve().signal.signal_date,days[1]);
  assert.equal(f.service.resolve({...f.profile,action:'RECORD_ONLY'}).signal,undefined);
  assert.equal(f.service.resolve({...f.profile,strategyVersion:'stale'}).signal,undefined);
  f.receipt.publicationHash=sha('next');
  assert.equal(resolve().signal,undefined);
  assert.equal(f.item().canCreate,false);
  await f.service.tick();
  assert.equal(f.item().status,'blocked');
  f.receipt.publicationHash=sha('pub');
  await f.service.tick();
  assert.equal(f.item().canCreate,true);
  f.time(days[1]+'T15:00:00+08:00');
  await f.service.tick();
  assert.equal(resolve().signal,undefined);
  assert.ok(f.item().research.history[0].signalId);
  f.time(days[1]+'T19:00:00+08:00');
  assert.equal(f.item().canCreate,false);
  const file=join(f.dir,'paper-research',paperHash([f.item().id,f.item().version])+'.json');
  const data=JSON.parse(readFileSync(file));data.watching=false;
  writeFileSync(file,JSON.stringify(data));
  assert.match(f.item().reason,/校验失败/);
  await assert.rejects(f.service.action(request(f.item())),/校验失败/);
});
test('missing factors, bad evidence, unsupported stocks and empty selections cannot create accounts',async t=>{
  const {service,item,result}=fixture(t);
  for(const change of [r=>r.nextSession=days[2],r=>r.formula.formulaSha256='changed',r=>r.universe.eligible=79,
    r=>r.kline.selected[0].values.trend_context=0,r=>r.kline.selected[0].code='688001',
    r=>r.kline.selected[0].target_weight=1,r=>r.kline={selected:[],matched:0,unsupported:0}]){
    const saved=structuredClone(result);
    change(result);await service.action({action:'check'});
    assert.equal(item().canCreate,false);
    Object.assign(result,saved);
  }
});
test('MACD only accepts a fresh positive DIF cross with sufficient return and history',()=>{
  const rows=Array.from({length:38},()=>({close:10}));
  assert.equal(scoreMacd(rows),null);
  rows.at(-1).close=10.05;assert.equal(scoreMacd(rows),null);
  rows.at(-1).close=10.2;assert.ok(scoreMacd(rows).dif>0);
  assert.equal(scoreMacd(rows.slice(-36)),null);
  rows.push({close:10.5});assert.equal(scoreMacd(rows),null);
});
async function simulated(t){
  const f=fixture(t);
  await f.service.action({action:'check'});
  let batch,vol=100000;
  const marketCenter={ingest(b){batch=b;return {rejected:[]};},cachedBatch(){return batch||{providers:[]};}};
  const api=createPaperAutomation({...f.config,research:f.service,marketCenter,timers:false,
    fetchQuotes:async()=>centerBatch(f.now().toISOString(),vol+=100000)});
  t.after(()=>api.dispose());
  const lane=(mode='strategy')=>api.status().lanes[mode];
  function act(mode,action,params={}){
    const l=lane(mode);
    return api.action({action,mode,revision:l.revision,account_id:l.account.id??null,request_id:randomUUID(),...params}).lanes[mode];
  }
  const params={...request(f.item(),'create'),source:'dynamic',initialCash:100000};
  const tick=async(s=3)=>{f.advance(s);await api.tick();return lane();};
  return {...f,lane,act,params,tick};
}
test('strategy and AI accounts are isolated, a recheck cannot duplicate orders, quotes and T+1 apply',async t=>{
  const f=await simulated(t);
  assert.throws(()=>f.act('strategy','create',{...f.params,strategy_version:'wrong'}),/版本/);
  const a=f.act('strategy','create',f.params),b=f.act('ai','create',f.params);
  assert.notEqual(a.account.id,b.account.id);
  assert.equal(a.running||a.autoBuy||b.running||b.autoBuy,false);
  f.time(days[1]+'T09:30:00+08:00');
  for(const mode of ['strategy','ai'])f.act(mode,'start',{autoBuy:true,autoSell:true});
  let s=await f.tick();
  assert.equal(s.account.orders.length,1,s.detail);
  assert.equal(f.lane('ai').pool.length,1);
  assert.equal(f.lane('ai').account.orders.length,0);
  await f.service.action({action:'check'});
  s=await f.tick();
  assert.equal(s.account.trades.length,1,s.detail);
  assert.equal(s.account.positions[0].sellable,0);
  s=await f.tick(33);
  assert.equal(s.account.orders.length,1);
  assert.ok(s.account.integrity.ok&&Number.isFinite(s.summary.returnPct));
});
test('new publication cancels outstanding local orders before a subsequent quote can match',async t=>{
  const f=await simulated(t);
  f.act('strategy','create',f.params);
  f.time(days[1]+'T09:30:00+08:00');
  f.act('strategy','start',{autoBuy:true});
  assert.equal((await f.tick()).account.orders.length,1);
  f.receipt.publicationHash=sha('replacement');
  const s=await f.tick();
  assert.equal(s.running,false);
  assert.equal(s.account.trades.length,0);
  assert.equal(s.account.integrity.ok,true);
});

test('independent observation preserves the original date and never reuses a fixed basket for a dynamic strategy',async t=>{
  const f=fixture(t);
  for(const version of ['v0','v1','v2','v2_1']){
    const id='csi500_low_crowding_reversal_index_enhancement_'+version;
    Object.assign(f.row,{strategy_id:id,strategy_version:'m-quant-route-v1',
      watch_selection:{date:'2026-07-01',codes:['600000.XSHG','000001.XSHE']}});
    await f.service.action(request(f.item(id)));
    const item=f.item(id);
    assert.equal(item.canCreate,false);
    assert.equal(item.research.watching,true);
    const entry=item.research.history[0];
    assert.equal(entry.action,'RECORD_ONLY');
    assert.equal(entry.positions.length,['v1','v2'].includes(version)?2:0);
    if(entry.positions.length)assert.equal(entry.day,'2026-07-01');
    await f.service.action(request(item,'pause'));
    assert.equal(f.item(id).research.watching,false);
  }
});

import {createLcr,rankLcr} from '../paper-lcr.mjs';
test('local LCR binds without a backtest and invalidates expired or superseded signals',async t=>{
  const f=fixture(t);
  const sessions=Array.from({length:21},(_,i)=>new Date(Date.UTC(2026,10,11+i)).toISOString().slice(0,10));
  const input={day:days[0],next:days[1],sessions,pool:['000001'],basket:['000001'],provenance:{runId:'one'}};
  const bars=sessions.map(d=>({d,c:10,h:11,l:9,v:500,amount:500000}));
  const symbols=[{name:'测试',code:'000001',day:bars,provenance:{adjust:'none',dailyCollection:{runId:'one',checkedThrough:days[0]}}}];
  const lcr=createLcr({...f.config,inputs:()=>input,calculate:async()=>rankLcr(input,symbols)});
  const research=createPaperResearch({...f.config,lcr});
  const api=createPaperAutomation({...f.config,research,marketCenter:{cachedBatch:()=>({providers:[]})},timers:false});
  t.after(()=>api.dispose());
  const catalog=()=>createStrategyFlow({...f.config,research}).catalog().strategies;
  const item=catalog().find(x=>x.id==='paper_lcr_v2');
  assert.equal(item.canCreate,true);
  const act=(action,params={})=>{
    const l=api.status().lanes.strategy;
    return api.action({mode:'strategy',action,revision:l.revision,account_id:l.account.id??null,request_id:randomUUID(),...params}).lanes.strategy;
  };
  const a=act('create',{...request(item,'create'),source:'dynamic',initialCash:100000});
  assert.equal(a.running||a.autoBuy||a.autoSell,false);
  assert.equal(a.account.orders.length,0);
  const profile={strategyId:item.id,strategyVersion:item.version,sourceKind:'market-screen'};
  await lcr.refresh();
  assert.ok(!research.resolve(profile).signal);
  f.time(days[1]+'T10:00:00+08:00');
  assert.equal(research.resolve(profile).signal.portfolio[0].symbol,'000001');
  assert.ok(!research.resolve({...profile,action:'RECORD_ONLY'}).signal);
  assert.ok(!research.resolve({...profile,strategyVersion:'other'}).signal);
  assert.ok(!research.resolve({...profile,strategyId:'paper_lcr_v1',strategyVersion:'lcr-ohlcv.v1.1'}).signal);
  f.time(days[1]+'T15:00:00+08:00');
  assert.ok(!research.resolve(profile).signal);
  f.time(days[1]+'T10:01:00+08:00');
  input.provenance.runId='two';
  assert.ok(!research.resolve(profile).signal);
  await lcr.refresh();
  assert.ok(!research.resolve(profile).signal);
});
