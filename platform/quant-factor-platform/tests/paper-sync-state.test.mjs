import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('../assets/app.js',import.meta.url),'utf8');
// Execute the real front-end functions without booting the platform or touching accounts.
const declarations=[...source.matchAll(/^(?:async )?function\s+\w+\([^]*?^\}/gm)].map(match=>match[0]).join('\n');
const strategy={id:'fixture-strategy',name:'研究候选',status:'pending',objective:'只读测试'};
function node(){return {textContent:'',innerHTML:'',value:'',disabled:false,hidden:false,dataset:{},setAttribute(){},classList:{toggle(){},add(){},remove(){}}};}
function harness(selected=async()=>({strategy_ids:[]})){
  const calls=[],loadStates=[];
  const elements={operationsStrategyList:node(),operationsStrategyCount:node(),operationsStrategySearch:node(),
    operationsPaperSyncStatus:node(),operationsPaperSyncRetry:node(),operationsPaperSyncState:'loading',operationsPaperSelectedIds:new Set()};
  const rendered=[];
  elements.operationsStrategyList.dispatchEvent=event=>rendered.push(event);
  class CustomEvent {
    constructor(type,{detail}) { this.type=type; this.detail=detail; }
  }
  const context=vm.createContext({elements,CustomEvent,console:{error(){},warn(){},log(){}},Set,AbortSignal,
    currentOperationsStrategies:[],currentStrategyDefinitions:[],currentPositionStressRuns:[],
    currentPositionStressImportedIds:new Set(),currentPositionStressCatalog:null,
    requestAnimationFrame:fn=>fn(),
    fetch:async(path,options={})=>{
      calls.push({path,options});
      if(path==='/paper/api/v1/strategies/selected'){
        const value=await selected();
        return {ok:true,json:async()=>value,text:async()=>JSON.stringify(value)};
      }
      const value=path==='/strategy-api/live-signals'?{strategies:[strategy]}:{};
      return {ok:true,json:async()=>value,text:async()=>JSON.stringify(value)};
    }});
  vm.runInContext(declarations,context);
  context.buildUnifiedStrategies=pack=>pack.strategies||[];
  context.setDashboardLoading=(loading,failures=[])=>loadStates.push({loading,failures:[...failures]});
  context.positionStressReportEndpoint=()=>'/position-stress-api/report';
  for(const name of ['renderPositionStressRunRecords','renderPaperStrategyManagement','renderSummary','renderFactors','drawChart',
    'renderRisk','renderPaperWatchRoutes','renderFactorActivity','renderStrategyLibrary','renderResearchPipeline',
    'renderBacktestCenter','renderPositionStressCatalog','renderLiveStrategies','renderPositionStress','renderPositionStressHistory',
    'renderFactorLibrary','bindCollapsibleData','syncCollapsibleData'])context[name]=()=>{};
  const render=()=>context.renderOperationsStrategies({strategies:[strategy]});
  return {context,elements,calls,loadStates,render,rendered};
}
function assertUnknownButtons(elements){
  const buttons=elements.operationsStrategyList.innerHTML.match(/<button\b[^>]*\bdata-paper-select="[^"]*"[^>]*>/g)||[];
  assert.equal(buttons.length,1,'the strategy remains visible');
  assert.match(buttons[0],/\bdisabled\b/,'unknown external state disables sync writes');
  assert.doesNotMatch(elements.operationsStrategyList.innerHTML,/已同步到模拟盘|is-paper-selected/,'cached selection is not current evidence');
}

test('desk selection follows visible strategies after filtering by ID or status label',()=>{
  const t=harness();
  const other={id:'second',name:'第二项',status:'candidate_pending_joinquant_gate'};
  for (const [query,expected] of [['FIXTURE',[strategy]],['待聚宽验证',[other]],['none',[]]]) {
    t.elements.operationsStrategySearch.value=query;
    t.context.renderOperationsStrategies({strategies:[strategy,other]});
    const event=t.rendered.at(-1);
    assert.equal(event.type,'operations-render');
    assert.deepEqual(event.detail.strategies,[strategy,other]);
    assert.deepEqual(event.detail.filtered,expected);
  }
  assert.equal(t.calls.length,0);
});

test('loading external sync state cannot present a cached strategy as currently synchronized',()=>{
  const t=harness();t.elements.operationsPaperSelectedIds.add(strategy.id);t.render();assertUnknownButtons(t.elements);
});

test('an offline optional Paper service has a local status and does not fail the research dashboard',async()=>{
  const t=harness(async()=>{throw Error('Paper 模拟盘服务暂不可用。');});
  const failures=await t.context.refreshDashboard();
  assert.deepEqual([...failures],[]);
  assert.equal(t.elements.operationsPaperSyncState,'unavailable');
  assert.match(t.elements.operationsPaperSyncStatus.textContent,/外部/);
  assert.match(t.elements.operationsPaperSyncStatus.textContent,/同步/);
  assert.match(t.elements.operationsPaperSyncStatus.textContent,/不可用|未连接/);
  assert.equal(t.elements.operationsPaperSyncRetry.hidden,false);
  assertUnknownButtons(t.elements);
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);
});

test('a successful retry restores ready state and redraws existing selected strategies',async()=>{
  let online=false;
  const t=harness(async()=>{if(!online)throw Error('offline');return {strategy_ids:[strategy.id]};});
  t.render();await t.context.refreshOperationsPaperState();
  assert.equal(t.elements.operationsPaperSyncState,'unavailable');
  online=true;await t.context.refreshOperationsPaperState();
  assert.equal(t.elements.operationsPaperSyncState,'ready');
  assert.deepEqual([...t.elements.operationsPaperSelectedIds],[strategy.id]);
  assert.match(t.elements.operationsStrategyList.innerHTML,/已同步到模拟盘/);
  const button=t.elements.operationsStrategyList.innerHTML.match(/<button\b[^>]*\bdata-paper-select="[^"]*"[^>]*>/)[0];
  assert.doesNotMatch(button,/\bdisabled\b/);
});

test('a selected-list response arriving after strategy rendering updates the rendered state',async()=>{
  let resolveSelected;
  const waiting=new Promise(resolve=>{resolveSelected=resolve;});
  const t=harness(()=>waiting),pending=t.context.refreshOperationsPaperState();
  t.render();assertUnknownButtons(t.elements);
  resolveSelected({strategy_ids:[strategy.id]});await pending;
  assert.match(t.elements.operationsStrategyList.innerHTML,/已同步到模拟盘/);
  assert.equal(t.elements.operationsPaperSyncState,'ready');
});

test('an explicit empty selected list is valid and makes unsynchronized strategies actionable',async()=>{
  const t=harness(async()=>({strategy_ids:[]}));t.render();await t.context.refreshOperationsPaperState();
  assert.equal(t.elements.operationsPaperSyncState,'ready');
  assert.equal(t.elements.operationsPaperSelectedIds.size,0);
  assert.doesNotMatch(t.elements.operationsStrategyList.innerHTML,/已同步到模拟盘/);
  const button=t.elements.operationsStrategyList.innerHTML.match(/<button\b[^>]*\bdata-paper-select="[^"]*"[^>]*>/)[0];
  assert.doesNotMatch(button,/\bdisabled\b/);
});

test('invalid selected payloads do not turn stale selections into a verified empty or character list',async()=>{
  for(const payload of [null,{}, {strategy_ids:'fixture-strategy'},{strategy_ids:[7]},{strategy_ids:['ok',null]}]){
    const t=harness(async()=>payload);t.elements.operationsPaperSelectedIds.add(strategy.id);t.render();
    await assert.doesNotReject(()=>t.context.refreshOperationsPaperState());
    assert.equal(t.elements.operationsPaperSyncState,'unavailable',JSON.stringify(payload));
    assertUnknownButtons(t.elements);
  }
});

test('loading and unavailable external sync states cannot send a strategy-selection write',async()=>{
  for(const state of ['loading','unavailable']){
    const t=harness();t.elements.operationsPaperSyncState=state;
    for(const selected of [true,false])await assert.rejects(()=>t.context.changeOperationsPaperStrategy(strategy.id,selected));
    assert.equal(t.calls.some(call=>call.options.method==='POST'),false);
  }
});

test('an expired session requests login without claiming other authenticated features remain usable',async()=>{
  const t=harness(async()=>{throw Error('未登录');});t.render();
  await t.context.refreshOperationsPaperState();
  assert.equal(t.elements.operationsPaperSyncState,'unavailable');
  assert.match(t.elements.operationsPaperSyncStatus.textContent,/重新登录|重登/);
  assert.doesNotMatch(t.elements.operationsPaperSyncStatus.textContent,/可继续使用|仍可使用/);
  assertUnknownButtons(t.elements);
});

test('ready selections and removals retain endpoints, payloads, selected IDs and rendering',async()=>{
  const t=harness();t.render();await t.context.refreshOperationsPaperState();
  assert.equal(t.elements.operationsPaperSyncState,'ready');
  await t.context.changeOperationsPaperStrategy(strategy.id,true);
  assert.equal(t.elements.operationsPaperSelectedIds.has(strategy.id),true);
  assert.match(t.elements.operationsStrategyList.innerHTML,/已同步到模拟盘|移除模拟盘/);
  await t.context.changeOperationsPaperStrategy(strategy.id,false);
  assert.equal(t.elements.operationsPaperSelectedIds.has(strategy.id),false);
  assert.doesNotMatch(t.elements.operationsStrategyList.innerHTML,/已同步到模拟盘|移除模拟盘/);
  assert.match(t.elements.operationsStrategyList.innerHTML,/同步到模拟盘/);
  const writes=t.calls.filter(call=>call.options.method==='POST');
  assert.deepEqual(writes.map(call=>call.path),['/paper/api/v1/strategies/paper-select','/paper/api/v1/strategies/paper-remove']);
  for(const call of writes)assert.deepEqual(JSON.parse(call.options.body),{strategy_id:strategy.id,strategy_version:'m-quant-route-v1'});
});
