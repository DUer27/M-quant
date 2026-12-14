import test from 'node:test';
import assert from 'node:assert/strict';
import {createCorePriceAdapter} from '../backtest/adapters/core-volume-price.mjs';
import {createStrategyDataAccess,timestamp} from '../backtest/adapters/data-access.mjs';
import {createProjectStrategyAdapter,describeProjectAdapter,describeStrategyAdapterContract} from '../backtest/adapters/index.mjs';

// 以下为合成单元测试输入，不作为历史行情、收益或真实回测结果。
const asOf='2026-11-02T15:30:00+08:00';
const values={volume_price_confirmation:.7,trend_alignment:.7,technical_composite:.7,kline_event_score:1,crowding_risk:.2,volume_price_divergence_risk:.2,trend_extension_risk:.2};
function fixture(){
  const context={asOf,sessionDate:'2026-11-02',sessionClose:'2026-11-02T15:00:00+08:00',nextSessionOpen:'2026-11-03T09:30:00+08:00',phase:'after_close',tradingDayIndex:0,heldCodes:['000004','000005'],universe:{id:'csi300',membership:'point_in_time',dataSnapshotId:'fixture',sessionDate:'2026-11-02',availableAt:'2026-11-02T15:00:00+08:00',codes:['000001','000002','000003','000004']}};
  const snapshot={dataSnapshotId:'fixture',variant:'historical_ohlcv_rank_v1',sessionDate:context.sessionDate,universeId:'csi300',asOf,sourceVersion:'synthetic-unit-fixture-v1',rows:context.universe.codes.map(code=>({code,dataAsOf:context.sessionClose,availableAt:asOf,values:{...values}}))};
  Object.assign(snapshot.rows[0].values,{volume_price_confirmation:.8,trend_alignment:.8,technical_composite:.6,kline_event_score:2,crowding_risk:.1,volume_price_divergence_risk:.1,trend_extension_risk:.1});
  snapshot.rows[3].values.trend_alignment=.599;
  let marketCalls=0,financialCalls=0;
  const dataAccess=createStrategyDataAccess({market:{async getFactorsAsOf(query){marketCalls++;assert.equal(query.dataSnapshotId,'fixture');return snapshot;}},financials:{async getFinancialsAsOf(){financialCalls++;throw Error('量价适配器不应读取财报');}}});
  const adapter=createCorePriceAdapter({config:{portfolio:{selectionCount:2,maxHoldings:2,maxSingleWeight:.5}},dataAccess});
  adapter.initialize({dataSnapshotId:'fixture'});
  return {adapter,context,snapshot,calls:()=>({marketCalls,financialCalls})};
}
test('量价适配复用原门槛、候选池平均秩及风险反向权重，同分按证券代码排序',async()=>{
  const f=fixture();f.snapshot.rows.reverse();const result=await f.adapter.onBar(f.context);
  assert.equal(result.status,'signals_ready');assert.deepEqual(result.rankedCandidates.map(row=>row.code),['000001','000002','000003']);
  assert.ok(Math.abs(result.rankedCandidates[0].score-1.1)<1e-12);
  assert.ok(Math.abs(result.rankedCandidates[1].score-.575)<1e-12);
  assert.deepEqual(result.rebalanceSignals.selectedCodes,['000001','000002']);assert.deepEqual(result.rebalanceSignals.exitCodes,['000004','000005']);
  assert.equal(result.rebalanceSignals.portfolioParameters.maxSingleWeight,.5);
  assert.equal(result.requiresExecutionEngine,true);for(const key of ['targetWeights','orders','fills','dailyNav'])assert.equal(result[key],null);
  assert.deepEqual(f.context.heldCodes,['000004','000005']);assert.deepEqual(f.calls(),{marketCalls:1,financialCalls:0});
  assert.ok(Object.isFrozen(result.rebalanceSignals.selectedCodes));
});
test('非调仓日不读取因子或财报；空候选时只产生退出意图',async()=>{
  const f=fixture();f.context.tradingDayIndex=1;const skipped=await f.adapter.onBar(f.context);
  assert.equal(skipped.status,'not_due');assert.equal(skipped.rebalanceSignals,null);assert.deepEqual(f.calls(),{marketCalls:0,financialCalls:0});
  f.context.tradingDayIndex=5;for(const row of f.snapshot.rows)row.values.trend_alignment=.59;
  const empty=await f.adapter.onBar(f.context);assert.deepEqual(empty.rankedCandidates,[]);assert.deepEqual(empty.rebalanceSignals.selectedCodes,[]);assert.deepEqual(empty.rebalanceSignals.exitCodes,['000004','000005']);
});
test('原门槛边界可入选，任一越界都不入选',async()=>{
  const limits={trend_alignment:.60,volume_price_confirmation:.60,crowding_risk:.55,volume_price_divergence_risk:.45,trend_extension_risk:.75};
  const f=fixture();for(const row of f.snapshot.rows)Object.assign(row.values,limits);
  assert.equal((await f.adapter.onBar(f.context)).rankedCandidates.length,4);
  for(const [key,value] of Object.entries(limits)){
    const x=fixture();for(const row of x.snapshot.rows)Object.assign(row.values,limits);
    x.snapshot.rows[0].values[key]=value+(['trend_alignment','volume_price_confirmation'].includes(key)?-.0001:.0001);
    assert.ok(!(await x.adapter.onBar(x.context)).rankedCandidates.some(row=>row.code==='000001'));
  }
});
test('尚未初始化、切换快照和缺少量价接口均拒绝',async()=>{
  assert.throws(()=>createCorePriceAdapter(),/量价因子/);
  const adapter=createCorePriceAdapter({dataAccess:{getFactorsAsOf:async()=>null}});
  await assert.rejects(adapter.onBar(fixture().context),/初始化/);assert.throws(()=>adapter.initialize({}),/快照/);
  adapter.initialize({dataSnapshotId:'fixture'});assert.throws(()=>adapter.initialize({dataSnapshotId:'other'}),/不得切换/);
});
test('拒绝未来时点、同日开盘、盘中决策和股票池口径错误',async()=>{
  const changes=[c=>{c.phase='intraday';},c=>{c.asOf='2026-11-02T14:59:00+08:00';},c=>{c.nextSessionOpen='2026-11-02T16:00:00+08:00';},c=>{c.sessionDate='2026-11-03';},c=>{c.tradingDayIndex=-1;},c=>{c.universe.membership='latest';},c=>{c.universe.dataSnapshotId='other';},c=>{c.universe.availableAt='2026-11-02T16:00:00+08:00';},c=>{c.universe.codes.push('000001');},c=>{c.heldCodes='000001';},c=>{c.asOf='2026-11-02T15:30:00';}];
  for(const change of changes){const f=fixture();change(f.context);await assert.rejects(f.adapter.onBar(f.context));assert.equal(f.calls().marketCalls,0);}
});
test('因子快照缺记录、重复、未来、过期、错版本和缺字段不得补零',async()=>{
  const changes=[s=>{s.dataSnapshotId='other';},s=>{s.variant='proxy';},s=>{s.sessionDate='2026-10-30';},s=>{s.universeId='all_a';},s=>{s.sourceVersion='';},s=>{s.asOf='2026-11-02T15:31:00+08:00';},s=>{s.rows.pop();},s=>{s.rows.push(s.rows[0]);},s=>{s.rows[0].code='999999';},s=>{s.rows[0].dataAsOf='2026-11-02T16:00:00+08:00';},s=>{s.rows[0].availableAt='2026-11-02T16:00:00+08:00';},s=>{s.rows[0].dataAsOf='2026-10-30T15:00:00+08:00';},s=>{s.rows[0].availableAt='2026-11-02T14:00:00+08:00';},s=>{delete s.rows[0].values.trend_alignment;},s=>{s.rows[0].values.trend_alignment=NaN;},s=>{s.rows[0].values.crowding_risk=1.1;},s=>{s.rows[0].values.volume_price_confirmation=-.1;}];
  for(const change of changes){const f=fixture();change(f.snapshot);await assert.rejects(f.adapter.onBar(f.context));assert.equal(f.calls().financialCalls,0);}
  const incomplete=fixture();incomplete.snapshot.rows[0].dataAsOf='2026-11-02T14:59:00+08:00';await assert.rejects(incomplete.adapter.onBar(incomplete.context),/未覆盖当日收盘/);
});
test('量价数据访问不修改提供者原始数据；未接通的提供者显式报错',async()=>{
  const source={rows:[{code:'000001'}]},query={asOf,codes:['000001']};
  const access=createStrategyDataAccess({market:{async getFactorsAsOf(input){input.codes.push('000002');return source;}}});
  const result=await access.getFactorsAsOf(query);result.rows[0].code='999999';assert.equal(source.rows[0].code,'000001');assert.deepEqual(query.codes,['000001']);
  const missing=createStrategyDataAccess();await assert.rejects(missing.getFactorsAsOf(query),{code:'CAPABILITY_UNAVAILABLE'});
  await assert.rejects(missing.getFinancialsAsOf({...query,fields:['profit_growth']}),{code:'CAPABILITY_UNAVAILABLE'});
});

test('已验收的20日零成交NaN按原门槛拒绝入选，记录仍完整且其他候选得分不变',async()=>{
  const f=fixture(),undefinedRow=f.snapshot.rows[3];
  undefinedRow.availability={reason:'zero_volume_20_sessions',undefinedFactors:['volume_price_confirmation','technical_composite','crowding_risk'],windowStart:'2026-10-06',windowEnd:'2026-11-02',sessions:20};
  for(const key of undefinedRow.availability.undefinedFactors)undefinedRow.values[key]=null;
  await assert.rejects(f.adapter.onBar(f.context),/无定义/);
  const adapter=createCorePriceAdapter({config:{portfolio:{selectionCount:2,maxHoldings:2,maxSingleWeight:.5}},dataAccess:{async getFactorsAsOf(){return f.snapshot;}},allowVerifiedUndefinedFactors:true});
  adapter.initialize({dataSnapshotId:'fixture'});
  const result=await adapter.onBar(f.context);
  assert.equal(f.snapshot.rows.length,4);assert.deepEqual(result.rankedCandidates.map(r=>r.code),['000001','000002','000003']);
  assert.ok(Math.abs(result.rankedCandidates[0].score-1.1)<1e-12);assert.ok(Math.abs(result.rankedCandidates[1].score-.575)<1e-12);
  undefinedRow.values.crowding_risk=.5;await assert.rejects(adapter.onBar(f.context),/禁止补值/);
});
test('财报预留接口按公告及修订可见时间过滤，不在量价路径中自动调用',async()=>{
  const row={code:'000001',reportPeriod:'2026-09-30',publishedAt:'2026-10-30T19:00:00+08:00',availableAt:'2026-10-30T19:00:00+08:00',values:{profit_growth:.1}};
  const access=createStrategyDataAccess({financials:{async getFinancialsAsOf(){return {sourceVersion:'fixture-financial-v1',rows:[row,{...row,publishedAt:'2026-11-03T19:00:00+08:00',availableAt:'2026-11-03T19:00:00+08:00',values:{profit_growth:.2}},{...row,availableAt:'2026-11-03T08:00:00+08:00',values:{profit_growth:.3}}]};}}});
  const result=await access.getFinancialsAsOf({asOf,codes:['000001'],fields:['profit_growth']});
  assert.equal(result.rows.length,1);assert.equal(result.rows[0].values.profit_growth,.1);assert.equal(result.sourceVersion,'fixture-financial-v1');
  result.rows[0].values.profit_growth=100;assert.equal(row.values.profit_growth,.1);
});
test('财报接口拒绝不明来源、池外记录、错误可见时间、缺失字段和未声明字段',async()=>{
  const query={asOf,codes:['000001'],fields:['profit_growth']};
  for(const result of [null,{rows:[]},{sourceVersion:'fixture',rows:[{code:'000002',reportPeriod:'2026-09-30'}]},{sourceVersion:'fixture',rows:[{code:'000001',reportPeriod:'2026-09-30',publishedAt:asOf,availableAt:'2026-10-30T15:00:00+08:00',values:{profit_growth:1}}]},{sourceVersion:'fixture',rows:[{code:'000001',reportPeriod:'2026-09-30',publishedAt:asOf,availableAt:asOf,values:{}}]}]){
    const access=createStrategyDataAccess({financials:{getFinancialsAsOf:async()=>result}});await assert.rejects(access.getFinancialsAsOf(query));
  }
  await assert.rejects(createStrategyDataAccess().getFinancialsAsOf({...query,fields:[]}));
  assert.throws(()=>timestamp('2026-02-30T15:00:00+08:00'));
});
test('财报、资金路线独立适配但仍等待真实输入，不标为量价或可运行',()=>{
  const contract=describeStrategyAdapterContract();assert.equal(contract.canRunBacktest,false);assert.equal(contract.firstAdapter.requiresFinancials,false);assert.equal(contract.dataAccess.financials.method,'getFinancialsAsOf');
  assert.equal(describeProjectAdapter('core_volume_price_trend_v1').localAdapterReady,true);
  assert.equal(describeProjectAdapter('kline_assisted_confirmation').localAdapterReady,true);
  const financial=describeProjectAdapter('jq_quality_profit_liquidity_v1');assert.equal(financial.requiresFinancials,true);assert.equal(financial.stage,'awaiting_strategy_snapshot');
  for(const id of ['jq_quality_profit_liquidity_v1','capital_follow_v0','money_flow_kline_confirmation_v0']){
    assert.equal(describeProjectAdapter(id).localAdapterReady,true);assert.equal(describeProjectAdapter(id).canRunBacktest,false);assert.notEqual(describeProjectAdapter(id).family,'market_daily');
    assert.equal(createProjectStrategyAdapter(id).describe().id,id);
  }
  assert.equal(describeProjectAdapter('structured_reversal_csi500_v1').localAdapterReady,false);
  assert.throws(()=>createProjectStrategyAdapter('structured_reversal_csi500_v1'),{code:'ADAPTER_NOT_IMPLEMENTED'});
  assert.equal(describeProjectAdapter('unknown').localAdapterReady,false);assert.throws(()=>createProjectStrategyAdapter('unknown'),{code:'ADAPTER_NOT_IMPLEMENTED'});
});
