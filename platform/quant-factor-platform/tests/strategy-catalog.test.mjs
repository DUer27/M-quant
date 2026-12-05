import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProjectStrategyCatalog} from '../backtest/strategy-catalog.mjs';
import {createStrategyBacktestService} from '../backtest/service.mjs';
import {OHLCV_STRATEGIES} from '../backtest/ohlcv-strategies.mjs';
import {DAILY_STRATEGY_SPECS} from '../backtest/spec.mjs';
import {POOL_STRATEGIES} from '../backtest/pool-strategies.mjs';
const expectedStrategyCount=new Set(['core_volume_price_trend_v1','capital_follow_v0','structured_reversal_csi500_v1',...DAILY_STRATEGY_SPECS.map(row=>row.id),...POOL_STRATEGIES.map(row=>row.id)]).size;

function fixture(t,{summary=true}={}){
  const root=mkdtempSync(join(tmpdir(),'mquant-strategy-catalog-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const runtime=join(root,'outputs/live-market-data/history-backfill');mkdirSync(runtime,{recursive:true});
  if(summary)writeFileSync(join(runtime,'coverage-summary.json'),JSON.stringify({run_id:'fixture',actual_end:'2026-11-27',verified_files:2,rows:12,boundary_pending:1,backtest_eligible:false}));
  const options={projectRoot:root,getLiveStrategies:()=>[{id:'core_volume_price_trend_v1',name:'核心策略',status:'real_strategy_backtested'},{id:'capital_follow_v0',name:'资金策略'}],getDefinitions:()=>[{id:'core_volume_price_trend_v1',name:'核心策略'},{id:'structured_reversal_csi500_v1',name:'高频策略'}]};
  return {root,options,catalog:createProjectStrategyCatalog(options)};
}
test('catalog merges real routes and definitions by ID without turning old results into execution',t=>{
  const {catalog}=fixture(t),rows=catalog.list().strategies;assert.equal(rows.length,expectedStrategyCount);assert.equal(rows[0].sources.length,2);assert.equal(rows[0].canConfigure,true);assert.ok(rows.every(row=>row.canRunBacktest===false));
  for(const spec of [...DAILY_STRATEGY_SPECS,...POOL_STRATEGIES])assert.ok(rows.some(row=>row.id===spec.id));
  for(const spec of OHLCV_STRATEGIES){const row=rows.find(row=>row.id===spec.id);assert.ok(row);assert.equal(row.canConfigure,true);assert.equal(row.adaptation.localAdapterReady,true);}
});
test('archive eligibility stays closed and preflight produces no PnL, fills or NAV',t=>{
  const {catalog}=fixture(t),result=catalog.preflight({strategyId:'core_volume_price_trend_v1',start:'2009-01-01'});assert.equal(result.decision,'blocked');assert.equal(result.canRunBacktest,false);assert.equal(result.archive.backtestEligible,false);assert.equal(result.archive.rangeCoverageVerified,false);assert.equal(result.requestedRange.end,'2026-11-27');assert.equal(result.metrics,null);assert.equal(result.trades,null);assert.equal(result.dailyNav,null);assert.ok(result.blockers.some(row=>row.code==='archive_not_eligible'));
});
test('documented after-close signal and next-open execution cannot be overridden',t=>{
  const {catalog}=fixture(t);const result=catalog.preflight({strategyId:'core_volume_price_trend_v1'});assert.equal(result.signalTiming,'after_close');assert.equal(result.executionTiming,'next_open');assert.throws(()=>catalog.preflight({strategyId:'core_volume_price_trend_v1',executionTiming:'same_close'}));
});
test('specialized strategies report missing real inputs rather than OHLCV substitutes',t=>{
  const {catalog}=fixture(t);assert.ok(catalog.preflight({strategyId:'capital_follow_v0'}).blockers.some(row=>row.code==='historical_capital_flow'));assert.ok(catalog.preflight({strategyId:'structured_reversal_csi500_v1'}).blockers.some(row=>row.code==='historical_10m_bars'));
});
test('策略池区分量价适配与财报暂缓，核心量价准入不要求财报字段',t=>{
  const {options}=fixture(t);const catalog=createProjectStrategyCatalog({...options,getDefinitions:()=>[{id:'jq_quality_profit_liquidity_v1',name:'JQ质量利润流动性策略 v1'}]});
  const list=catalog.list();assert.equal(list.financialSupport,'reserved_for_future');
  const core=list.strategies.find(row=>row.id==='core_volume_price_trend_v1');assert.equal(core.adaptation.localAdapterReady,true);assert.equal(core.adaptation.requiresFinancials,false);assert.match(core.implementation,/adapters\/core-volume-price/);
  assert.ok(!catalog.preflight({strategyId:core.id}).blockers.some(row=>row.code==='point_in_time_financials'));
  const financial=list.strategies.find(row=>row.id==='jq_quality_profit_liquidity_v1');assert.equal(financial.adaptation.stage,'deferred_financial');assert.equal(financial.canConfigure,false);assert.equal(financial.canRunBacktest,false);
  assert.ok(catalog.preflight({strategyId:financial.id}).blockers.some(row=>row.code==='point_in_time_financials'));
});
test('unknown strategy, future dates, reversed dates and invalid dates fail explicitly',t=>{
  const {catalog}=fixture(t);assert.throws(()=>catalog.preflight({strategyId:'unknown'}),error=>error.status===404);
  for(const extra of [{end:'2026-11-30'},{start:'2025-02-30'},{start:'2026-11-27',end:'2026-11-26'},{start:'2008-12-31'}])assert.throws(()=>catalog.preflight({strategyId:'core_volume_price_trend_v1',...extra}));
});
test('missing archive audit blocks and never reports fallback successful coverage',t=>{
  const {catalog}=fixture(t,{summary:false});const result=catalog.preflight({strategyId:'core_volume_price_trend_v1',start:'2025-01-01',end:'2025-02-01'});assert.equal(result.archive,null);assert.ok(result.blockers.some(row=>row.code==='missing_archive_audit'));
});
test('HTTP service returns the same project registry and gate, with cross-origin POST rejected',async t=>{
  const {options}=fixture(t);let sent;
  const handle=createStrategyBacktestService({...options,sendJson:(_res,data,status=200)=>{sent={data,status};},readJsonBody:async()=>({strategyId:'core_volume_price_trend_v1'})});
  await handle({method:'GET',headers:{}},{},'/strategy-backtest-api/strategies');assert.equal(sent.data.strategies.length,expectedStrategyCount);
  await handle({method:'GET',headers:{}},{},'/strategy-backtest-api/adapter-contract');assert.equal(sent.data.firstAdapter.id,'core_volume_price_trend_v1');assert.equal(sent.data.canRunBacktest,false);assert.equal(sent.data.marketDataProviderConnected,false);assert.equal(sent.data.dataAccess.financials.method,'getFinancialsAsOf');
  await handle({method:'POST',headers:{host:'127.0.0.1:5555'}},{},'/strategy-backtest-api/preflight');assert.equal(sent.data.canRunBacktest,false);assert.equal(sent.data.dailyNav,null);
  await handle({method:'POST',headers:{origin:'http://untrusted.invalid',host:'127.0.0.1:5555'}},{},'/strategy-backtest-api/preflight');assert.equal(sent.status,403);
});
