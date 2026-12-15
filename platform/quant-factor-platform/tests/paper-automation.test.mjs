import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createPaperAutomation} from '../paper-automation.mjs';
import {createPaperDesk} from '../paper-desk.mjs';
import {createPaperAccountSetup} from '../paper-account-setup.mjs';
import {centerBatch} from './paper-quote-fixtures.mjs';

function fixture(t,recordOnly=false){
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant-paper-auto-'));
  const data=join(projectRoot,'outputs/live-market-data');
  mkdirSync(data,{recursive:true});
  writeFileSync(join(data,'calendar.json'),JSON.stringify({dates:['2026-12-02']}));
  let ms=Date.parse('2026-12-02T05:40:00Z');
  const now=()=>new Date(ms);
  const sourceDesk=createPaperDesk({projectRoot,now,timers:false});
  const signal={schema_version:'signal.v1',strategy_id:'workflow',strategy_version:'v1',signal_id:'workflow:1',
    signal_date:'2026-12-02',effective_at:'2026-12-02T09:30:00+08:00',expires_at:'2026-12-02T15:00:00+08:00',
    action:recordOnly?'RECORD_ONLY':'TARGET_PORTFOLIO',gate_status:'ready_controlled_paper_watch',
    portfolio:[{symbol:'000001',asset_type:'stock',target_weight:.2,target_quantity:null}]};
  const signalProvider=()=>({...signal,generated_at:now().toISOString()});
  const setup=createPaperAccountSetup({desk:sourceDesk,now,signalProvider});
  const draft=setup.preview({strategy_id:'workflow',mode:'external',initial_cash:100000});
  const source=setup.create({preview_id:draft.previewId,request_id:'test-main'});
  const marketCenter={cachedBatch:()=>centerBatch(now().toISOString(),100000+Math.round((ms-Date.parse('2026-12-02T05:40:00Z'))/1000)*6000)};
  const init=()=>createPaperAutomation({projectRoot,sourceDesk,now,marketCenter,signalProvider,timers:false});
  let api=init();
  t.after(()=>{api.dispose();sourceDesk.dispose();rmSync(projectRoot,{recursive:true,force:true});});
  function lane(mode='strategy'){return api.status().lanes[mode];}
  function body(mode,action,params={}) {
    const s=lane(mode);
    return {mode,action,account_id:s.account.id??null,revision:s.revision,request_id:randomUUID(),...params};
  }
  const act=(mode,action,params)=>api.action(body(mode,action,params)).lanes[mode];
  const create=(mode,kind='demo')=>act(mode,'create',{source:kind,source_id:source.id,initialCash:100000});
  const config=(mode,extra={})=>act(mode,'configure',{autoBuy:true,maxPositions:5,budgetPct:10,intervalSec:5,...extra});
  return {lane,body,act,create,config,api,data,sourceDesk,source,signal,marketCenter,
    tick:(sec)=>{ms+=sec*1000;api.tick();},restart:()=>{api.dispose();api=init();}};
}

test('two independent scanners submit on fresh signals and fill only on subsequent events',t=>{
  const f=fixture(t);
  for(const mode of ['strategy','ai']){
    assert.equal(f.create(mode).autoBuy,false);
    f.config(mode);
    const s=f.act(mode,'start');
    assert.equal(s.account.orders.length,mode==='strategy'?5:3,s.detail);
    assert.equal(s.account.trades.length,0);
    assert.ok(s.account.reservedCash>0);
    assert.equal(s.account.integrity.ok,true);
    assert.equal(s.brokerExecutionAllowed,false);
    assert.ok(s.candidates.every(c=>c.status==='submitted'));
    if(mode==='ai')assert.ok(s.candidates.every(c=>c.score>50 && c.evidence.samples>0));
    const dir=join(f.data,'paper-'+mode,'decisions');
    const evidence=JSON.parse(readFileSync(join(dir,readdirSync(dir)[0])));
    assert.equal(evidence.model.version,s.model.version);
    assert.equal(evidence.source.signal_id,s.signalId);
    assert.equal(evidence.intents[0].quote_sequence,0);
  }
  assert.notEqual(f.lane().account.id,f.lane('ai').account.id);
  f.tick(4);
  assert.equal(f.lane().scanCount,1);
  f.tick(1);
  for(const mode of ['strategy','ai']){
    const a=f.lane(mode).account;
    assert.ok(a.trades.length>0);
    assert.ok(a.orders.every(o=>o.status==='已失效'||o.status==='已成交'));
    assert.ok(a.trades.every(tr=>tr.qty<=200 && tr.fees.total>0));
    assert.ok(a.positions.every(p=>p.sellable===0));
    assert.equal(a.reservedCash,0);
    assert.ok(a.integrity.ok);
  }
  f.tick(5);
  assert.equal(f.lane().account.orders.length,5);
  assert.equal(f.lane('ai').account.orders.length,3);
  f.act('ai','pause');
  f.tick(5);
  assert.equal(f.lane('ai').scanCount,3);
  assert.equal(f.lane().scanCount,4);
  f.restart();
  assert.equal(f.lane().running,false);
  assert.equal(f.lane().autoBuy,false);
  assert.ok(f.lane().account.trades.length>0);
  assert.deepEqual(f.sourceDesk.status(),f.source);
});

test('manual confirmation revalidates candidate, retry is idempotent, skipped signal frees a slot',t=>{
  const f=fixture(t);
  f.create('strategy');
  f.config('strategy',{autoBuy:false,maxPositions:1});
  const first=f.act('strategy','scan').candidates[0];
  assert.equal(f.lane().account.orders.length,0);
  f.act('strategy','skip',{candidate_id:first.id});
  const second=f.act('strategy','scan').candidates[0];
  assert.notEqual(first.code,second.code);
  assert.throws(()=>f.act('strategy','buy',{candidate_id:first.id}),/候选/);
  const req=f.body('strategy','buy',{candidate_id:second.id,qty:20000000,price:0.01});
  f.api.action(req);
  f.api.action(req);
  assert.equal(f.lane().account.orders.length,1);
  assert.equal(f.lane().account.orders[0].qty,second.qty);
  assert.throws(()=>f.api.action({...req,qty:1}),/冲突/);
  assert.throws(()=>f.api.action({...req,request_id:randomUUID()}),/变化/);
  assert.equal(f.act('strategy','advance').account.trades.length,1);
});

test('pause cancels reservations and restoring an archive keeps its own identity',t=>{
  const f=fixture(t);
  const a=f.create('ai').account;
  f.config('ai');
  f.act('ai','start');
  assert.throws(()=>f.create('ai'),/暂停/);
  const paused=f.act('ai','pause');
  assert.ok(paused.account.orders.every(o=>o.status==='已撤单'));
  assert.equal(paused.account.reservedCash,0);
  f.create('ai');
  assert.equal(f.lane('ai').account.orders.length,0);
  const restored=f.act('ai','restore',{restore_id:a.id});
  assert.equal(restored.account.id,a.id);
  assert.ok(restored.account.integrity.ok);
  assert.equal(restored.autoBuy,false);
  assert.throws(()=>f.act('ai','configure',{autoBuy:true,maxPositions:3,budgetPct:21,intervalSec:1}),/不合法/);
});

test('external lane uses cached verified quotes without owning the source account or collection',t=>{
  const f=fixture(t);
  f.create('strategy','bound');
  f.config('strategy');
  const s=f.act('strategy','start');
  assert.equal(s.account.orders.length,1,s.detail);
  assert.equal(s.account.trades.length,0);
  assert.throws(()=>f.act('strategy','advance'),/演练/);
  f.tick(5);
  assert.equal(f.lane().account.trades.length,1,f.lane().detail);
  assert.equal(f.lane().account.trades[0].qty,300);
  assert.equal(f.sourceDesk.status().orders.length,0);
  f.signal.portfolio[0].target_weight=.1;
  f.tick(5);
  assert.equal(f.lane().running,false);
  assert.match(f.lane().detail,/发生变化/);
});

test('record-only cannot enable buying and missing AI inputs never become synthetic bound trades',t=>{
  const f=fixture(t,true);
  f.create('strategy','bound');
  assert.throws(()=>f.config('strategy'),/仅记录/);
  const s=f.act('strategy','scan');
  assert.equal(s.permission,'仅记录');
  assert.equal(s.candidates.length,0);
  assert.equal(s.account.orders.length,0);
  const g=fixture(t);
  g.create('ai','bound');
  g.config('ai');
  const ai=g.act('ai','start');
  assert.equal(ai.account.orders.length,0);
  assert.match(ai.skipped[0].reason,/分钟/);
});

test('invalid or missing manual quote and unknown calendar never create orders',t=>{
  const f=fixture(t);
  f.create('strategy','bound');
  const candidate=f.act('strategy','scan').candidates[0];
  f.tick(17);
  assert.throws(()=>f.act('strategy','buy',{candidate_id:candidate.id}),/候选/);
  writeFileSync(join(f.data,'calendar.json'),'{"dates":[]}');
  const failed=f.act('strategy','start');
  assert.equal(failed.running,false);
  assert.match(failed.detail,/日历/);
  assert.equal(failed.account.orders.length,0);
});

for(const mode of ['strategy','ai'])test(mode+' retains original settings across archive, recovery and restart and detects profile damage',t=>{
  const f=fixture(t);
  const first=f.act(mode,'create',{account_name:'同名测试',initialCash:25000,source:'demo',intervalSec:37});
  const second=f.act(mode,'create',{account_name:'同名测试',initialCash:75000,source:'demo'});
  const id=first.account.id,target=second.accounts.find(a=>a.id===id);
  assert.equal(target.accountName,'同名测试');
  const args={target_id:id,target_revision:target.revision,bin_revision:second.binRevision};
  const bin=f.act(mode,'recycle',args);
  assert.equal(bin.deleted.length,1);
  assert.equal(f.lane(mode==='strategy'?'ai':'strategy').deleted.length,0);
  f.restart();assert.equal(f.lane(mode).deleted[0].id,id);
  f.act(mode,'recover',{...args,bin_revision:bin.binRevision});
  const restored=f.act(mode,'restore',{restore_id:id,target_revision:target.revision});
  assert.equal(restored.account.initialCash,25000);assert.equal(restored.intervalSec,37);
  assert.equal(restored.running,false);assert.equal(restored.autoBuy,false);
  const file=join(f.data,'paper-'+mode,'profiles',second.account.id+'.json');
  const profile=JSON.parse(readFileSync(file));profile.s.intervalSec=18;writeFileSync(file,JSON.stringify(profile));
  assert.throws(()=>f.act(mode,'restore',{restore_id:second.account.id}),/配置/);
  assert.equal(f.lane(mode).account.id,id);
});
