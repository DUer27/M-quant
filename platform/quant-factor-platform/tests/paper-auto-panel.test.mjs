import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperAutomation} from '../paper-automation.mjs';

const script = readFileSync(new URL('../paper-terminal/assets/js/auto-trading.js',import.meta.url),'utf8');
const empty = () => ({revision:1,account:{available:false},accounts:[],running:false,autoBuy:false,
  intervalSec:30,budgetPct:10,maxPositions:5,scanCount:0,candidates:[],skipped:[],logs:[]});
const account = id => ({available:true,id,total:20000,initialCash:20000,availableCash:20000,mv:0,
  positions:[],orders:[],trades:[],integrity:{ok:true}});

async function harness({visible=true, service}={}) {
  const nodes = {}, calls = [], polls = [], handlers = {};
  const state = {lanes:{strategy:empty(),ai:empty()},source:{available:false},brokerExecutionAllowed:false};
  let onRoute, polling, failure;
  function element(tag='') {
    const attr = Object.fromEntries(Array.from(tag.matchAll(/([\w-]+)="([^"]*)"/g),m=>[m[1],m[2]]));
    return {value:attr.value||'',hidden:tag.includes(' hidden'),disabled:false,
      dataset:Object.fromEntries(Object.entries(attr).filter(([k])=>k.startsWith('data-')).map(([k,v])=>[k.slice(5),v])),
      setAttribute(name,value){this[name]=value;},reportValidity(){return true;},closest(){return this;},classList:{toggle(){}}};
  }
  const root = {...element(), getClientRects:()=>visible?[{}]:[],addEventListener:(n,fn)=>handlers[n]=fn,
    set innerHTML(value){
      for(const [tag,id] of value.matchAll(/<[^<>]+ id="auto(\w+)"[^>]*>/g)) nodes[id]=element(tag);
    }};
  const document = {getElementById:id=>id==='paperLayout'?{}:id==='autoTrading'?root:nodes[id.slice(4)],
    addEventListener(){},hidden:false};
  const fetch = async (url,options)=>{
    if (failure) return {ok:false,status:failure};
    if (service) {
      const result=options.body ? service.action(JSON.parse(options.body)) : service.status();
      return {ok:true,json:async()=>structuredClone(result)};
    }
    if (options.method==='POST') {
      assert.equal(url,'/paper/api/desk/auto-action');
      assert.equal(options.headers['Content-Type'],'application/json');
      const body=JSON.parse(options.body),lane=state.lanes[body.mode];
      assert.equal(body.revision,lane.revision);
      assert.equal(body.account_id,lane.account.id||null);
      assert.match(body.request_id,/^[0-9a-f-]{36}$/);
      calls.push(body);
      lane.revision++;
      switch(body.action){
        case 'create':
          lane.account=account(body.mode+'-account');
          lane.source=body.source;
          lane.permission=body.source==='demo'?'离线演练':'仅记录';
          break;
        case 'configure':
          for(const k of ['autoBuy','maxPositions','intervalSec','budgetPct'])lane[k]=body[k];
          break;
        case 'start':lane.running=true;break;
        case 'pause':lane.running=false;break;
        case 'scan':
          lane.scanCount++;
          lane.candidates=[{id:'row-1',code:'SIM001',name:'<img>',reason:'<script>',status:'pending',qty:100,price:9}];
          break;
        case 'buy':case 'skip':
          lane.candidates[0].status=body.action==='buy'?'submitted':'skipped';
          if(body.action==='buy')lane.account.orders=[{code:'SIM001',status:'待成交',filled:0,qty:100,side:'buy',cap:10}];
          break;
        case 'advance':
          lane.account.trades=[{code:'SIM001',side:'buy',price:9,qty:100,fees:{total:5},signalId:'trade-1'}];
          break;
        case 'restore':lane.account=account(body.restore_id);break;
      }
    } else {
      assert.equal(url,'/paper/api/desk/auto-state');
      polls.push(url);
    }
    return {ok:true,json:async()=>structuredClone(state)};
  };
  vm.runInNewContext(script,{document,fetch,AbortController,crypto:{randomUUID},clearTimeout,setTimeout,
    setInterval(fn,ms){assert.equal(ms,5000);polling=fn;},
    MutationObserver:class{constructor(fn){onRoute=fn;}observe(){}}});
  await new Promise(resolve=>setImmediate(resolve));
  return {nodes,calls,polls,state,poll:polling,route:async shown=>{visible=shown;await onRoute();},
    input:(id,value)=>{nodes[id].value=value;handlers.input({target:nodes[id]});},
    click:id=>handlers.click({target:nodes[id]}),
    pick:(action,id='row-1')=>handlers.click({target:element('data-do="'+action+'" data-id="'+id+'"')}),
    expire:(status=401)=>{failure=status;}};
}

test('auto panel only reads visible step 4, never activates either account on load or poll',async()=>{
  const t=await harness({visible:false});
  await t.poll();
  assert.equal(t.polls.length,0);
  await t.route(true);
  assert.equal(t.polls.length,1);
  assert.equal(t.nodes.Setup.hidden,false);
  assert.equal(t.nodes.Desk.hidden,true);
  await t.click('Bound');
  assert.equal(t.nodes.Create.disabled,true);
  t.state.source={available:true,id:'main',action:'RECORD_ONLY',strategyId:'observed'};
  await t.poll();
  assert.deepEqual(t.calls,[]);
  await t.click('Create');
  assert.equal(t.calls[0].source_id,'main');
  assert.equal(t.nodes.Advance.hidden,true);
  assert.equal(t.nodes.Buy.disabled,true);
  assert.match(t.nodes.Detail.textContent,/仅记录/);
  await t.route(false);
  await t.poll();
  assert.equal(t.polls.length,2);
});

test('settings survive polling and explicit auto-buy stays local to its selected lane',async()=>{
  const t=await harness();
  await t.click('ai');
  t.input('Capital','23456.78');
  await t.click('Create');
  assert.equal(t.calls[0].initialCash,23456.78);
  assert.equal(t.calls[0].mode,'ai');
  assert.equal(t.nodes.Buy['aria-checked'],'false');
  await t.click('Settings');
  t.input('intervalSec','60');
  await t.poll();
  assert.equal(t.nodes.intervalSec.value,'60');
  await t.click('Apply');
  await t.click('Buy');
  assert.equal(t.calls.at(-1).intervalSec,60);
  assert.equal(t.calls.at(-1).autoBuy,true);
  await t.click('Run');
  assert.equal(t.nodes.New.disabled,true);
  assert.equal(t.nodes.Run.textContent,'停止扫描');
  await t.click('strategy');
  assert.equal(t.nodes.Setup.hidden,false);
  assert.equal(t.state.lanes.strategy.autoBuy,false);
  await t.click('ai');
  await t.click('Run');
  assert.equal(t.calls.at(-1).action,'pause');
  t.state.lanes.ai.accounts=[{id:'ai-old',integrity:{ok:true}}];
  await t.poll();
  await t.click('History');
  t.nodes.Archive.value='ai-old';
  await t.click('Restore');
  assert.equal(t.calls.at(-1).restore_id,'ai-old');
  assert.match(t.nodes.Identity.textContent,/ai-old/);
});

test('manual candidates use server IDs, escape text and distinguish orders from fills',async()=>{
  const t=await harness();
  await t.click('Create');
  await t.click('Scan');
  assert.match(t.nodes.Table.innerHTML,/&lt;img&gt;/);
  assert.doesNotMatch(t.nodes.Table.innerHTML,/<script>/);
  await t.pick('skip');
  assert.equal(t.calls.at(-1).candidate_id,'row-1');
  await t.click('Scan');
  await t.pick('buy');
  assert.match(t.nodes.Table.innerHTML,/待成交/);
  assert.equal(t.calls.at(-1).candidate_id,'row-1');
  assert.equal('price' in t.calls.at(-1),false);
  await t.click('Advance');
  assert.match(t.nodes.Table.innerHTML,/trade-1/);
  t.expire();
  await t.poll();
  assert.equal(t.nodes.Run.disabled,true);
  assert.match(t.nodes.Notice.textContent,/登录已过期/);
  t.expire(404);
  await t.poll();
  assert.match(t.nodes.Notice.textContent,/重启 M-quant 服务/);
});

test('offline UI connects to the paper controller, blocks switching with open orders, cancels and fills separately',async()=>{
  const projectRoot=mkdtempSync(join(tmpdir(),'paper-auto-panel-'));
  const service=createPaperAutomation({projectRoot,timers:false});
  try {
    const t=await harness({service});
    await t.click('Create');
    await t.click('Scan');
    const lane=()=>service.status().lanes.strategy;
    const first=lane().candidates[0];
    assert.ok(first);
    assert.match(t.nodes.Table.innerHTML,/确认买入/);
    const send=async row=>{
      const button='data-do="buy" data-id="'+row.id+'"';
      assert.ok(t.nodes.Table.innerHTML.includes(button));
      await t.pick('buy',row.id);
    };
    await send(first);
    assert.equal(t.nodes.New.disabled,true);
    assert.equal(t.nodes.Revoke.hidden,false);
    await t.click('Revoke');
    assert.equal(t.nodes.New.disabled,false);
    assert.equal(lane().account.orders[0].status,'已撤单');
    assert.equal(lane().account.trades.length,0);
    await t.click('Scan');
    await send(lane().candidates[0]);
    await t.click('Advance');
    assert.ok(lane().account.trades.length>0);
    await t.click('ai');
    await t.click('Create');
    await t.click('Buy');
    await t.click('Run');
    assert.ok(service.status().lanes.ai.account.orders.length>0);
    assert.match(t.nodes.Evidence.innerHTML,/逻辑回归/);
    assert.equal(t.nodes.Run.textContent,'停止并撤余单');
    await t.click('Run');
    assert.equal(service.status().lanes.ai.running,false);
    assert.equal(lane().autoBuy,false);
    assert.ok(lane().account.trades.length>0);
  } finally {
    service.dispose();
    rmSync(projectRoot,{recursive:true,force:true});
  }
});
