import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperAutomation} from '../paper-automation.mjs';

const script=readFileSync(new URL('../paper-terminal/assets/js/strategy-workflow.js', import.meta.url),'utf8');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const blank=()=>({account:{available:false},accounts:[],running:false,revision:0,scanCount:0,
  pool:[],candidates:[],skipped:[],logs:[],autoBuy:false,autoSell:false,source:'demo'});
const account=id=>({id,available:true,total:1000000,initialCash:1000000,availableCash:1000000,mv:0,positions:[],orders:[],trades:[],quotes:[],integrity:{ok:true}});
async function harness(visible=true,service=null) {
  const state={lanes:{strategy:blank(),ai:blank()},brokerExecutionAllowed:false};
  const catalog={strategies:[
    {id:'demo',name:'<模拟>',version:'v1',source:'demo',factors:['演练'],canCreate:true,status:'ready'},
    {id:'adjusted',name:'调整',version:'v1',source:'market-screen',factors:['日线'],canCreate:true,status:'waiting'},
    {id:'invalid',name:'不准入',version:'v1',source:'platform',factors:[],canCreate:false,status:'blocked',reason:'<script>',
      checks:['<script>','缺少复权证据'],factorIds:['macd_signal']}
  ]};
  const nodes={},calls=[],requests=[],routes=[];
  let onMutation,poll,fail=false;
  function node(){
    return {dataset:{},handlers:{},validity:{valid:true},classList:{toggle(){}},
      contains(){return false;},querySelector(){return null;},setAttribute(){},reportValidity(){return true;},
      addEventListener(k,fn){this.handlers[k]=fn;},
      set innerHTML(value){
        this.markup=value;
        for(const [,id] of value.matchAll(/ id="(sw\w+)"/g))nodes[id]=node();
      },
      get valueAsNumber(){return Number(this.value);}};
  }
  const root=node();
  root.getClientRects=()=>visible?[{}]:[];
  root.dataset.page='screen';
  const document={getElementById:id=>id==='strategyWorkflow'?root:nodes[id],addEventListener(){},hidden:false};
  root.dispatchEvent=({type,detail})=>{
    assert.equal(type,'workflow-route');
    routes.push(detail);
    root.dataset.page=detail;
    onMutation();
  };
  async function fetch(path,opts){
    requests.push(path);
    if(fail)return {ok:false,status:401};
    if(service){
      if(path.endsWith('auto-research'))return {ok:true,json:async()=>structuredClone(await service.review(JSON.parse(opts.body)))};
      const result=opts.body?service.action(JSON.parse(opts.body)):path.endsWith('catalog')?service.catalog():service.status();
      return {ok:true,json:async()=>structuredClone(result)};
    }
    if(path.split('?')[0]==='/paper/api/desk/auto-catalog')return {ok:true,json:async()=>structuredClone(catalog)};
    if(opts.method==='POST'){
      assert.equal(path,'/paper/api/desk/auto-action');
      const p=JSON.parse(opts.body),l=state.lanes[p.mode];
      assert.equal(p.account_id,l.account.id??null);
      assert.equal(p.revision,l.revision);
      assert.match(p.request_id,/^[0-9a-f-]{36}$/);
      l.revision++;
      calls.push(p);
      if(p.action==='create')Object.assign(l,{source:p.source,account:account(p.mode+'-account'),strategyId:p.strategy_id,intervalSec:p.intervalSec,maxPositions:p.maxPositions,budgetPct:p.budgetPct});
      if(p.action==='start')Object.assign(l,{running:true,autoBuy:p.autoBuy,autoSell:p.autoSell});
      if(p.action==='pause')Object.assign(l,{running:false,autoBuy:false,autoSell:false});
      if(p.action==='restore')Object.assign(l,{account:account(p.restore_id)});
    }else assert.equal(path,'/paper/api/desk/auto-state');
    return {ok:true,json:async()=>structuredClone(state)};
  }
  vm.runInNewContext(script,{fetch,document,AbortController,setTimeout,clearTimeout,crypto:{randomUUID},
    CustomEvent:class{constructor(type,o){this.type=type;this.detail=o.detail;}},
    MutationObserver:class{constructor(fn){onMutation=fn;}observe(){}},
    setInterval(fn,interval){assert.equal(interval,5000);poll=fn;}});
  await settle();
  return {calls,requests,routes,state,nodes,poll,
    search:async value=>{nodes.swQuery.value=value;await root.handlers.submit({target:{id:'swSearch'},preventDefault(){}});await settle();},
    get:(id='Content')=>nodes['sw'+id].markup,
    show:()=>{visible=true;onMutation();return settle();},
    click:async(cmd,key='')=>{await root.handlers.click({target:{closest:()=>({dataset:{cmd,key}})}});await settle();},
    create:()=>nodes.swForm.handlers.submit({preventDefault(){}}),
    expire:()=>{fail=true;}};
}
test('workflow only reads on visible pages, escapes the catalog, and never creates from blocked strategies',async()=>{
  const h=await harness(false);
  await h.poll();
  assert.deepEqual(h.requests,[]);
  await h.show();
  assert.match(h.get(),/&lt;模拟&gt;/);
  assert.match(h.get(),/&lt;script&gt;/);
  assert.equal((h.get('Steps').match(/data-cmd="route"/g)||[]).length,6);
  await h.click('select','invalid');
  assert.equal(h.routes.length,0);
  await h.click('route','execution');
  await h.poll();
  assert.equal(h.calls.length,0);
  assert.match(h.get(),/先配置/);
});
test('strategy search rechecks the catalog, combines filters and never sends an action',async()=>{
  const h=await harness();
  assert.match(h.get(),/检索策略/);
  assert.match(h.get(),/共 3 条 · \d+:\d+:\d+ 更新/);
  await h.search('MACD 证据');
  assert.ok(h.requests.includes('/paper/api/desk/auto-catalog?refresh=1'));
  assert.match(h.get(),/匹配 1 \/ 3/);
  assert.doesNotMatch(h.get(),/调整|&lt;模拟&gt;/);
  await h.click('reason','invalid');
  assert.match(h.get(),/缺少复权证据/);
  assert.doesNotMatch(h.get(),/<script>/);
  await h.poll();
  assert.match(h.get(),/收起原因/);
  await h.click('filter','waiting');
  assert.match(h.get(),/这个分类下暂无策略/);
  await h.search('调整 日线');
  assert.match(h.get(),/配置账户/);
  await h.search('"><img>');
  assert.match(h.get(),/没有匹配/);
  assert.doesNotMatch(h.get(),/<img>/);
  await h.click('clear-search');
  assert.match(h.get(),/共 3 条/);
  assert.match(h.get(),/查看原因/);
  await h.search('');
  assert.equal(h.requests.filter(path=>path.endsWith('?refresh=1')).length,4);
  assert.equal(h.calls.length,0);
});
test('choose strategy before account, preserve draft on poll, arm both directions only on explicit action',async()=>{
  const h=await harness();
  await h.click('mode','ai');
  await h.click('select','adjusted');
  assert.equal(h.routes.at(-1),'setup');
  assert.equal(h.nodes.swForm.hidden,false);
  assert.equal(h.nodes.swinitialCash.value,'1000000');
  h.nodes.swinitialCash.value='11000';
  await h.poll();
  assert.equal(h.nodes.swinitialCash.value,'11000');
  assert.equal(h.calls.length,0);
  await h.create();
  assert.equal(h.routes.at(-1),'execution');
  const {revision,account_id,request_id,...req}=h.calls[0];
  assert.deepEqual(req,{action:'create',mode:'ai',source:'dynamic',strategy_id:'adjusted',initialCash:11000,maxPositions:5,budgetPct:10,intervalSec:30});
  assert.match(h.get('Controls'),/启动自动模拟买卖/);
  await h.click('observe');
  assert.ok(!h.calls[1].autoBuy&&!h.calls[1].autoSell);
  await h.click('pause');
  await h.click('auto');
  assert.ok(h.calls[3].autoBuy&&h.calls[3].autoSell);
  await h.click('mode','strategy');
  assert.match(h.get(),/先配置/);
  await h.click('mode','ai');
  assert.match(h.get('Controls'),/暂停执行/);
  await h.click('pause');
  assert.equal(h.state.lanes.ai.running,false);
  assert.equal(h.state.lanes.strategy.account.available,false);
});
test('dynamic pool, older holdings, pending orders, sell, buy and summary are visible on their respective pages',async()=>{
  const h=await harness();
  const l=h.state.lanes.strategy;
  l.account=account('active1');
  l.source='dynamic';
  l.pool=[{code:'000002',name:'候选',weight:.16,rank:1}];
  l.account.positions=[{code:'000001',qty:200,sellable:100}];
  l.account.orders=[{code:'000003',side:'buy',status:'待成交'}];
  l.account.trades=[{code:'000003',side:'buy',qty:100,price:9,fees:{total:5}}];
  l.sync={status:'已同步',codes:['000001','000002','000003']};
  l.summary={winRate:null,returnPct:3.2,curve:[{total:900},{total:925}]};
  l.candidates=[{id:'buyId',code:'000002',side:'buy',qty:100,price:13,status:'pending'},{id:'sellId',code:'000001',side:'sell',qty:100,price:10,status:'pending'}];
  await h.poll();
  await h.click('route','execution');
  assert.match(h.get(),/16\.00%/);
  await h.click('route','plan');
  for(const code of l.sync.codes)assert.ok(h.get().includes(code));
  await h.click('route','monitor');
  assert.match(h.get(),/确认卖出/);
  await h.click('sell','buyId');
  assert.equal(h.calls.length,0);
  await h.click('sell','sellId');
  await h.click('buy','buyId');
  assert.deepEqual(h.calls.map(p=>p.action),['sell','buy']);
  await h.click('route','activity');
  assert.match(h.get(),/<polyline/);
  assert.match(h.get(),/3\.20%/);
  assert.match(h.get(),/独立账户对比/);
  assert.match(h.get(),/模拟成交记录/);
});
test('equity hover groups interval fills, updates on poll and clears on leave',async()=>{
  const h=await harness(),lane=h.state.lanes.strategy;
  const stamp=i=>'2026-12-15T03:00:0'+i+'.000Z';
  lane.account=account('equity');
  lane.account.trades=[{code:'601766',side:'buy',qty:100,price:7.2,sourceTime:stamp(1),fees:{total:5.01}}];
  lane.summary={curve:[1000000,999994.99,999995.99].map((total,i)=>({total,time:stamp(i*2)}))};
  await h.poll();await h.click('route','activity');
  const plot=h.nodes.swEquityPlot;
  plot.getBoundingClientRect=()=>({left:100,width:400});
  plot.clientWidth=400;
  plot.matches=()=>true;
  h.nodes.swEquityGuide.style={setProperty(){}};
  Object.assign(h.nodes.swEquityTip,{style:{},offsetWidth:200});
  plot.onpointermove({clientX:100});
  assert.match(h.get('EquityTip'),/曲线起点/);
  plot.onpointermove({clientX:300});
  assert.match(h.get('EquityTip'),/-5.01.*元/);
  assert.match(h.get('EquityTip'),/买入 601766/);
  await h.poll();
  assert.match(h.get('EquityTip'),/费用 5.01/);
  plot.onpointermove({clientX:499});
  assert.match(h.get('EquityTip'),/\+1.00/);
  assert.match(h.get('EquityTip'),/区间内无成交/);
  plot.onpointerleave();
  assert.equal(h.nodes.swEquityTip.hidden,true);
  assert.equal(h.calls.length,0);
});

test('historical account and read failures never start automatic trading',async()=>{
  const h=await harness();
  h.state.lanes.strategy.accounts=[{id:'historical',integrity:{ok:true}}];
  await h.poll();
  await h.click('history');
  h.nodes.swChoose.value='historical';
  await h.click('restore');
  assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].restore_id,'historical');
  h.expire();
  await h.poll();
  assert.match(h.nodes.swNotice.textContent,/登录/);
  await h.click('auto');
  await h.click('scan');
  assert.equal(h.calls.length,1);
});

test('independent reviews, observation and filters do not send trading actions, configuration pins the version',async()=>{
  const calls=[],actions=[],state={lanes:{strategy:blank(),ai:blank()},brokerExecutionAllowed:false};
  const row={id:'paperTest',name:'复核测试',version:'local.v2',source:'market-screen',status:'ready',canCreate:true,
    level:'模拟级',reason:'可配置',factors:['趋势'],research:{local:true,watching:false,history:[],audits:[],
      report:{checks:[{name:'范围',ok:true,detail:'<标签>'}],selected:[]}}};
  const original={...structuredClone(row),id:'researchTest',name:'只读策略',level:'研究级',status:'blocked',canCreate:false};
  const catalog=()=>({strategies:[row,original],brokerExecutionAllowed:false});
  const h=await harness(true,{catalog,status:()=>state,action:body=>{actions.push(body);return state;},review:body=>{
    calls.push(body);if(body.action!=='check')row.research.watching=body.action==='watch';return catalog();
  }});
  await h.click('filter','research');
  assert.match(h.get(),/只读策略/);assert.doesNotMatch(h.get(),/配置模拟账户/);
  await h.click('filter','ready');assert.match(h.get(),/配置模拟账户/);
  await h.click('check');
  await h.click('report',row.id);assert.match(h.get(),/&lt;标签&gt;/);
  await h.click('watch',row.id);assert.match(h.get(),/暂停观察/);
  await h.click('report');
  await h.click('filter','watching');assert.match(h.get(),/复核测试/);
  await h.click('unwatch',row.id);
  assert.deepEqual(calls,[{action:'check'},{action:'watch',strategy_id:row.id,strategy_version:row.version},
    {action:'pause',strategy_id:row.id,strategy_version:row.version}]);
  assert.equal(actions.length,0);
  await h.click('filter','ready');await h.click('select',row.id);await h.create();
  assert.equal(actions[0].strategy_version,row.version);
});

test('real PAPER controller accepts UI workflow from selection through buy, T+1 sale and review',async t=>{
  const projectRoot=mkdtempSync(join(tmpdir(),'strategy-workflow-test-'));
  const api=createPaperAutomation({projectRoot,timers:false});
  t.after(()=>{api.dispose();rmSync(projectRoot,{recursive:true,force:true});});
  const h=await harness(true,api),lane=()=>api.status().lanes.strategy;
  await h.click('select','offline_equal_weight');
  await h.create();
  await settle();
  assert.ok(lane().account.available);
  assert.equal(lane().running,false);
  await h.click('auto');
  assert.equal(lane().running,true);
  assert.equal(lane().autoSell,true);
  assert.equal(lane().autoBuy,true);
  assert.ok(lane().account.orders.some(o=>o.side==='buy'));
  await h.click('advance');
  assert.ok(lane().account.trades.some(o=>o.side==='buy'));
  await h.click('next-day');
  assert.ok(lane().account.orders.some(o=>o.side==='sell'));
  await h.click('route','monitor');
  await h.click('tab','orders');
  assert.match(h.get(),/卖出/);
  await h.click('advance');
  await h.click('route','activity');
  assert.match(h.get(),/模拟成交记录/);
  assert.match(h.get(),/<polyline/);
  await h.click('pause');
  assert.equal(lane().running,false);
  assert.ok(lane().account.integrity.ok);
  assert.equal(api.status().lanes.ai.account.available,false);
});

test('Tencent-only automation discloses the active source before starting and distinguishes it from the original binding',async()=>{
  const h=await harness(),l=h.state.lanes.strategy;
  l.account={...account('single'),source:'external',sourceBinding:'external.public-snapshot.sina.v1'};
  Object.assign(l,{source:'dynamic',quoteMode:'tencent-only',sync:{codes:['000001'],status:'等待首批报价'}});
  await h.poll();
  await h.click('route','monitor');
  assert.match(h.get('Controls'),/腾讯单源报价.*未做跨来源核对/);
  assert.doesNotMatch(h.get('Evidence'),/sina/);
  l.running=true;
  l.sync={...l.sync,status:'已同步',health:{total:1,verified:1,providers:[{name:'腾讯',count:1}]}};
  await h.poll();
  await h.click('route','plan');
  assert.match(h.get(),/腾讯单源报价.*腾讯 1\/1.*单源校验通过 1\/1/s);
  assert.doesNotMatch(h.get(),/双源|新浪/);
  assert.equal(h.calls.length,0);
});

test('a failed feed is explicit on monitoring and trading; observations never look like verified prices',async()=>{
  const h=await harness(),l=h.state.lanes.strategy;
  l.account=account('watch');
  Object.assign(l,{source:'dynamic',running:true,status:'等待行情',detail:'新浪请求超时',autoBuy:true,autoSell:true,
    sync:{codes:['000001'],status:'行情源异常',health:{total:1,verified:0,providers:[
      {name:'新浪',count:0,issue:'请求超时',retryAt:'2026-12-15T06:31:00Z'},{name:'腾讯',count:1}],problems:{'000001':'新浪请求超时'}}},
    observations:{'000001':{name:'<参考>',provider:'腾讯',last:12.12,sourceTime:'2026-12-15T06:30:00Z'}}});
  await h.poll();
  await h.click('route','plan');
  assert.match(h.get('Steps'),/行情源异常/);
  assert.match(h.get(),/新浪 0\/1.*请求超时.*后重试.*腾讯 1\/1.*双源通过 0\/1/);
  assert.match(h.get(),/参考价（仅观察）/);
  assert.match(h.get(),/&lt;参考&gt;/);
  assert.match(h.get(),/12.12<small>腾讯/);
  await h.click('route','monitor');
  assert.match(h.get(),/不能提交新模拟委托/);
  assert.equal(h.calls.length,0);
});

test('monitoring labels the pair that actually passed, then shows a recoverable total outage',async()=>{
  const h=await harness(),l=h.state.lanes.strategy;
  l.account=account('backup');
  l.account.quotes=[{code:'000001',last:12,sourceTime:'2026-12-15T06:30:00Z',quoteSource:'tencent',crossCheckProvider:'eastmoney'}];
  Object.assign(l,{source:'dynamic',running:true,sync:{codes:['000001'],status:'已同步',health:{total:1,verified:1,providers:[
    {name:'新浪',count:0,issue:'请求超时'},{name:'腾讯',count:1},{name:'东方财富',count:1}],problems:{}}}});
  await h.poll();await h.click('route','plan');
  assert.match(h.get(),/腾讯＋东方财富/);
  assert.match(h.get(),/东财补位通过/);
  assert.doesNotMatch(h.get(),/不能提交新模拟委托/);
  Object.assign(l.sync.health,{verified:0,outage:true,problems:{'000001':'缺少报价'}});
  await h.poll();
  assert.match(h.get(),/没有新鲜报价，自动重试中/);
  assert.doesNotMatch(h.get(),/东财补位通过/);
  assert.equal(h.calls.length,0);
});
