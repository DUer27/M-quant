import test from 'node:test';
import assert from 'node:assert/strict';
import {createProjectExecution} from '../backtest/project-execution.mjs';
import {LONG_DEFAULT_CONFIG} from '../backtest/long-data.mjs';

function fixture(python){
  const calls=[],jobs=new Map(),state={coreActive:null,longActive:null,longReady:true};
  const core={
    spec:()=>({canRun:true,defaults:{period:{start:'2026-11-02',end:'2026-11-27'}},activeRunId:state.coreActive,
      strategies:[{id:'core_volume_price_trend_v1',canRunBacktest:true,availableRange:{start:'2026-11-02',end:'2026-11-27'},defaultConfig:{universe:{id:'csi300',minListedTradingDays:60}}}],recentRuns:[]}),
    activeRunId:()=>state.coreActive,list:()=>[],
    get:id=>{const job=jobs.get(id);if(job?.engine==='core')return job;throw Object.assign(Error('not found'),{status:404});},
    create:config=>{calls.push({engine:'core',config});return {runId:'core-run',config};},
    preflight:body=>({engine:'core',body})
  };
  const annual={
    availability:()=>({available:state.longReady,activeRunId:state.longActive,message:state.longReady?null:'缺少数据文件',code:'LONG_SNAPSHOT_FILE_MISSING',manifest:{snapshotId:'test-only',universe:{id:'all_a'}},bytes:1}),
    list:()=>[...jobs.values()].filter(job=>job.engine==='annual'),
    get:id=>{const job=jobs.get(id);if(job?.engine==='annual')return job;throw Object.assign(Error('not found'),{status:404});},
    create:config=>{calls.push({engine:'annual',config});return {runId:'long-run',config};},
    summary:id=>({runId:id,status:'succeeded',series:[{nav:1}]}),
    result:id=>({runId:id,complete:true}),resultFile:()=>'/existing/result.json',cancel:async id=>({...jobs.get(id),status:'cancelled'})
  };
  return {execution:createProjectExecution({core,annual,python}),calls,jobs,state};
}

test('原运行入口按用户日期分派三年内任意区间，资金、费用、选股与日期原样传入',()=>{
  const {execution,calls}=fixture(),config=structuredClone(LONG_DEFAULT_CONFIG);
  config.period={start:'2023-06-15',end:'2024-04-19',endPolicy:'explicit'};
  config.account.initialCash=2345678;config.costs.commissionRate=.0003;config.portfolio.rebalanceEveryTradingDays=7;
  const job=execution.create(config);assert.equal(job.engine,'annual');assert.equal(calls.length,1);assert.deepEqual(calls[0].config,config);
});

test('原短区间策略仍走原执行器，不强行转为年度或改写股票池',()=>{
  const {execution,calls}=fixture(),config={strategy:{id:'other'},period:{start:'2026-11-03',end:'2026-11-19'},universe:{id:'csi500'}};
  assert.equal(execution.create(config).engine,'core');assert.deepEqual(calls[0].config,config);
});

test('年度入口不按策略名称或股票池预禁，日期与配置错误仍立即抛出',()=>{
  const {execution,calls}=fixture();
  for(const change of [c=>c.period.start='2022-12-31',c=>c.period.end='2026-01-01',c=>{c.period.endPolicy='previous_trading_day';c.period.end=null;}]){
    const config=structuredClone(LONG_DEFAULT_CONFIG);change(config);assert.throws(()=>execution.create(config));
  }
  assert.equal(calls.length,0);
});

test('K线请求传给年度执行器核对本次输入，其他策略保留自己的执行入口',()=>{
  const {execution,calls}=fixture(),config=structuredClone(LONG_DEFAULT_CONFIG);
  config.strategy={id:'kline_assisted_confirmation',version:'v1',variant:'historical_ohlcv_kline_240_v1'};config.universe={...config.universe,id:'csi300',minListedTradingDays:60};
  assert.equal(execution.create(config).engine,'annual');assert.deepEqual(calls[0].config,config);
  const allA=structuredClone(config);allA.universe.id='all_a';
  assert.equal(execution.create(allA).engine,'annual');assert.deepEqual(calls[1].config,allA);
  const pool={strategy:{id:'csi500_low_crowding_reversal_index_enhancement_v0'},period:{start:'2025-10-09',end:'2025-12-31'},universe:{id:'csi500'}};
  assert.equal(execution.create(pool).engine,'core');assert.deepEqual(calls[2].config,pool);
  assert.equal(execution.preflight({strategyId:pool.strategy.id,start:pool.period.start,end:pool.period.end}).engine,'core');
});

test('K线年度准入按请求股票池核验，不把csi300请求改写为all_a',()=>{
  const {execution}=fixture();
  for(const universeId of ['all_a','csi300']){
    const result=execution.preflight({strategyId:'kline_assisted_confirmation',start:'2023-01-03',end:'2023-01-10',universeId});
    assert.equal(result.requestedRange.start,'2023-01-03');
    assert.equal(result.canRunBacktest,universeId==='all_a');
    if(universeId==='all_a')assert.equal(result.archive.scope,'long_strategy_snapshot');
    else assert.equal(result.blockers[0].code,'HISTORICAL_UNIVERSE_REQUIRED');
  }
});

test('同一表单统一历史记录、取消、摘要与导出，保留年度归档身份',async()=>{
  const {execution,jobs}=fixture();jobs.set('old-annual',{runId:'old-annual',engine:'annual',createdAt:'2026-12-05',status:'succeeded',config:LONG_DEFAULT_CONFIG});
  assert.equal(execution.list()[0].strategyId,'core_volume_price_trend_v1');assert.equal(execution.get('old-annual').engine,'annual');
  assert.equal(execution.summary('old-annual').archiveEngine,'annual');assert.equal(execution.result('old-annual').complete,true);
  assert.equal(execution.resultFile('old-annual'),'/existing/result.json');assert.equal((await execution.cancel('old-annual')).status,'cancelled');
});

test('存在任一执行器任务时阻止重复提交；默认日期和配置支持原表单三年区间',()=>{
  const {execution,state,calls}=fixture();
  const spec=execution.spec();assert.equal(spec.defaults.period.start,'2023-01-01');assert.equal(spec.strategies[0].defaultConfig.universe.id,'all_a');
  assert.equal(spec.strategies[0].availableRanges.length,2);
  for(const key of ['coreActive','longActive']){state[key]='active';assert.throws(()=>execution.create(LONG_DEFAULT_CONFIG),/已有项目回测/);state[key]=null;}
  assert.equal(calls.length,0);
});

test('工程师Python策略公开年度全A默认配置，实际请求保留用户股票池以便运行时核验',()=>{
  const pythonCalls=[],python={
    has:id=>id==='qe_python_test',
    spec:()=>({activeRunId:null,strategies:[{id:'qe_python_test',name:'工程师Python策略',canConfigure:true,canRunBacktest:true,
      defaultConfig:{strategy:{id:'qe_python_test',version:'v1',variant:'mquant.python-strategy.v1'},period:{start:'2026-11-02',end:'2026-11-27',endPolicy:'explicit'},universe:{id:'csi300',minListedTradingDays:60}}}]}),
    prepareConfig:config=>({config:structuredClone(config)}),
    create:config=>{pythonCalls.push(config);return {runId:'python-run',config};},
    activeRunId:()=>null,list:()=>[],get:()=>{throw Object.assign(Error('not found'),{status:404});}
  };
  const {execution}=fixture(python),status=execution.spec(),row=status.strategies.find(strategy=>strategy.id==='qe_python_test');
  assert.equal(row.availableRange.start,'2023-01-01');assert.equal(row.availableRange.end,'2025-12-31');
  assert.equal(row.defaultConfig.universe.id,'all_a');assert.ok(row.availableRanges.some(range=>range.engine==='annual'));
  const config=structuredClone(row.defaultConfig);config.universe.id='csi300';config.account={initialCash:1000000};
  assert.equal(execution.create(config).engine,'core');assert.equal(pythonCalls.length,1);
  assert.equal(pythonCalls[0].period.start,'2023-01-01');assert.equal(pythonCalls[0].period.end,'2025-12-31');assert.equal(pythonCalls[0].universe.id,'csi300');
});

test('历史检查只说明所选文件及运行时核验，缺少数据不伪造就绪',()=>{
  const {execution,state}=fixture(),body={strategyId:LONG_DEFAULT_CONFIG.strategy.id,start:'2024-02-06',end:'2024-09-18',universeId:'all_a'};
  assert.equal(execution.preflight(body).requiresRuntimeAudit,true);
  state.longReady=false;const result=execution.preflight(body);assert.equal(result.canRunBacktest,false);assert.equal(result.blockers[0].code,'LONG_SNAPSHOT_FILE_MISSING');
});
