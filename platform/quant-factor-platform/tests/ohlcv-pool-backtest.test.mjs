import test from 'node:test';
import assert from 'node:assert/strict';
import {OHLCV_STRATEGIES} from '../backtest/ohlcv-strategies.mjs';
import {selectPoolCandidates} from '../backtest/pool-adapter.mjs';
import {poolDefaultConfig,preparePoolConfig,validatePoolData} from '../backtest/pool-data.mjs';
import {runPoolBacktest} from '../backtest/pool-engine.mjs';

// 仅合成单元测试；不写入平台数据库，不作为实际行情或策略业绩。
function fixture(spec,calendar=['2026-10-30','2026-11-02','2026-11-03','2026-11-04']){
  const codes=Array.from({length:300},(_,i)=>String(600000+i));
  const stocks=Object.fromEntries(codes.map(code=>[code,{name:'合成单测',security:'sh.'+code,ipoDate:'2000-01-01',adjustments:[],dividends:[],bars:calendar.map(date=>({date,code,open:10,high:10.1,low:9.9,close:10,preclose:10,volume:1000000,amount:10000000,adjustflag:'3',tradestatus:'1',isST:'0'}))}]));
  const snapshot={schema:'pool-backtest-snapshot.v1',strategyId:spec.id,variant:spec.variant,universe:{id:'csi300',membership:'point_in_time'},period:{start:calendar[1],end:calendar.at(-1)},calendar,stocks,
    sourceFiles:[{file:'synthetic-unit-input',sha256:'a'.repeat(64)}],sourceScriptSha256:'b'.repeat(64),sourcePolicy:'仅合成测试',benchmark:{id:'000300.XSHG',rows:calendar.map(date=>({date,close:4000}))},
    factorSnapshots:Object.fromEntries(calendar.slice(1).map(date=>[date,{asOf:date+'T18:30:00+08:00',sourceVersion:'synthetic',membershipAvailableAt:date+'T15:00:00+08:00',membershipSource:'synthetic-unit-members',members:codes,excluded:[],rows:codes.map((code,index)=>({code,dataAsOf:date+'T15:00:00+08:00',availableAt:date+'T18:30:00+08:00',values:{...Object.fromEntries(Object.keys(spec.factors).map(key=>[key,(index+1)/300])),close:10,money:10000000}}))}]))};
  return {snapshot,config:poolDefaultConfig(spec,snapshot.period)};
}

const expectedScores=[
  v=>.32*v+.28*v+.20*v+.12*v-.18*v,
  v=>.42*v+.22*v+.18*v+.08*v-.15*v,
  v=>.34*(1-v)+.26*(1-v)+.18*v+.12*(1-v)+.10*(1-v),
  v=>.38*(1-v)+.24*(1-v)+.18*(1-v)+.12*v+.08*(1-v),
  v=>.30*v+.28*v+.18*v+.12*v+.10*v-.18*v,
  v=>.30*v+.22*v+.18*v+.14*v+.10*v-.16*v,
];

test('六个组合逐项保留原权重与反向常数，不沿用低拥挤Buffer保留旧仓',()=>{
  assert.equal(OHLCV_STRATEGIES.length,6);
  for(const [index,spec]of OHLCV_STRATEGIES.entries()){
    const row=(code,value)=>({code,values:{...Object.fromEntries(Object.keys(spec.factors).map(key=>[key,value])),close:10,money:100}});
    const result=selectPoolCandidates(spec,[row('600000',.1),row('600001',.9)],['600000'],1);
    for(const item of result.ranked)assert.ok(Math.abs(item.score-expectedScores[index](item.code==='600000'?.1:.9))<1e-12,spec.id);
    assert.equal(result.selected[0].code,index===2||index===3?'600000':'600001');
    const ties=selectPoolCandidates(spec,[row('600001',.5),row('600000',.5)],['600001'],1);assert.equal(ties.selected[0].code,'600000');
  }
});

test('日线组合绑定沪深300、专属公式版本与已核验日期，不能冒充中证500或旧数据',()=>{
  const spec=OHLCV_STRATEGIES[0],{snapshot,config}=fixture(spec);
  assert.equal(preparePoolConfig(config,snapshot).config.strategy.variant,spec.variant);
  assert.equal(validatePoolData(snapshot,config).audit.universe,'csi300');
  for(const patch of [{benchmark:{id:'000905.XSHG'}},{universe:{id:'csi500'}},{strategy:{...config.strategy,variant:'pool_original_rules_account_v1'}},{period:{start:'2026-10-29',end:'2026-11-04'}}])assert.throws(()=>preparePoolConfig({...config,...patch},snapshot));
  const wrong=structuredClone(snapshot);wrong.factorSnapshots['2026-11-02'].members.pop();assert.throws(()=>validatePoolData(wrong,config),/300只/);
  const future=structuredClone(snapshot);future.factorSnapshots['2026-11-02'].membershipAvailableAt='2026-11-03T15:00:00+08:00';assert.throws(()=>validatePoolData(future,config),/未来/);
});

test('数学同分不因浮点加法误差改变证券代码排序',()=>{
  const spec=OHLCV_STRATEGIES[0],base=Object.fromEntries(Object.keys(spec.factors).map(key=>[key,0]));
  const rows=[{code:'600001',values:{...base,ak_volume_price_confirmation:.1,ak_trend_quality:.2,close:10,money:100}},{code:'600000',values:{...base,ak_volume_price_confirmation:.2,ak_trend_quality:3/35,close:10,money:100}}];
  const result=selectPoolCandidates(spec,rows,[],1);assert.equal(result.ranked[0].score,.088);assert.equal(result.selected[0].code,'600000');
});

test('未来收益列、缺失换手派生因子与不明排除理由均阻断',()=>{
  const spec=OHLCV_STRATEGIES[0];
  for(const mutate of [s=>s.factorSnapshots['2026-11-02'].rows[0].values.future_return_5=.1,s=>delete s.factorSnapshots['2026-11-02'].rows[0].values.ak_crowding_risk,s=>{const row=s.factorSnapshots['2026-11-02'].rows.pop();s.factorSnapshots['2026-11-02'].excluded.push({code:row.code});}]){
    const {snapshot,config}=fixture(spec);mutate(snapshot);assert.throws(()=>validatePoolData(snapshot,config));
  }
});

test('六条组合均进入公共账户重新产生信号、成交、费用和每日净值',async()=>{
  for(const spec of OHLCV_STRATEGIES){
    const {snapshot,config}=fixture(spec),report=await runPoolBacktest(snapshot,config,{runId:'synthetic-unit-'+spec.id,snapshotId:'synthetic'});
    assert.equal(report.strategy.id,spec.id);assert.equal(report.config.benchmark.id,'000300.XSHG');assert.ok(report.fills.length>0);
    assert.equal(report.signals[0].date,'2026-11-02');assert.ok(report.fills.every(fill=>fill.date>fill.signalDate));
    assert.equal(report.daily.length,3);assert.equal(report.feeRules.id,'cn-main-short-202611.v1');
    assert.equal(report.checks.cashLedger,true);assert.equal(report.checks.maxHoldings,true);assert.ok(report.fees.accountingFees>0);
  }
});

test('修改资金和费用会重新影响执行；未来截面不影响先前成交',async()=>{
  const spec=OHLCV_STRATEGIES[0],{snapshot,config}=fixture(spec),identity={snapshotId:'synthetic'};
  const a=await runPoolBacktest(snapshot,config,identity),b=await runPoolBacktest(snapshot,{...config,account:{...config.account,initialCash:234567}},identity);
  assert.notEqual(a.fills[0].quantity,b.fills[0].quantity);
  const higherFees=await runPoolBacktest(snapshot,{...config,costs:{...config.costs,commissionRate:.001}},identity);assert.ok(higherFees.fees.accountingFees>a.fees.accountingFees);
  const changed=structuredClone(snapshot);changed.factorSnapshots['2026-11-03'].rows.forEach(row=>{for(const key of Object.keys(spec.factors))row.values[key]=1-row.values[key];});
  const c=await runPoolBacktest(changed,config,identity);assert.deepEqual(a.fills,c.fills);
});

test('组合已有年度输入时按真实日期费用执行，不因原先短期登记被拒绝；缺当日限价仍报错',async()=>{
  for(const calendar of [['2023-08-24','2023-08-25','2023-08-28','2023-08-29'],['2022-12-30','2023-01-03','2023-01-04','2023-01-05']]){
    const spec=OHLCV_STRATEGIES[0],{snapshot,config}=fixture(spec,calendar);
    for(const stock of Object.values(snapshot.stocks))for(const bar of stock.bars)Object.assign(bar,{limitUp:11,limitDown:9,ruleEvidence:'synthetic-test-only',ruleAvailableAt:bar.date+'T09:00:00+08:00'});
    assert.equal(preparePoolConfig(config,snapshot).config.strategy.id,spec.id);
    const report=await runPoolBacktest(snapshot,config,{runId:'synthetic-historical-ohlcv',snapshotId:'synthetic-only'});
    assert.ok(report.fills.length>0);assert.deepEqual(report.feeRules,{mode:'effective_date',versions:['cn-a-2023-2025.v1']});
    assert.equal(report.checks.cashLedger,true);assert.equal(report.config.universe.id,'csi300');
    delete snapshot.stocks['600000'].bars[1].limitUp;
    assert.throws(()=>validatePoolData(snapshot,config),/当日涨跌停/);
  }
});
