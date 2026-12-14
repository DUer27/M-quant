import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {poolStrategy,POOL_VARIANT} from '../backtest/pool-strategies.mjs';
import {poolHash,poolDefaultConfig,preparePoolConfig,validatePoolData,readPoolSnapshot} from '../backtest/pool-data.mjs';
import {selectPoolCandidates,createPoolStrategyAdapter} from '../backtest/pool-adapter.mjs';
import {runPoolBacktest} from '../backtest/pool-engine.mjs';
import {createCoreBacktestService} from '../backtest/core-service.mjs';
import {boardRule,accountSteps} from '../backtest/account-engine.mjs';
import {historicalExecutionRule,feesOnDate} from '../backtest/market-rules.mjs';
const prefix='csi500_low_crowding_reversal_index_enhancement_';

// 以下为独立合成单元输入，绝不作为真实历史行情或实际策略业绩发布。
function fixture(){
  const spec=poolStrategy(prefix+'v2'),calendar=['2025-09-30','2025-10-09','2025-10-10','2025-10-13'],codes=['000001','600001'];
  const stocks=Object.fromEntries(codes.map((code,index)=>[code,{name:'合成单测',security:(index?'sh.':'sz.')+code,exchange:index?'sh':'sz',ipoDate:'2000-01-01',outDate:null,adjustments:[],dividends:[],bars:calendar.map(date=>({date,code,open:10,high:10.2,low:9.8,close:10,preclose:10,volume:1000000,amount:10000000,adjustflag:'3',tradestatus:'1',isST:'0',listedSessions:1000,limitUp:11,limitDown:9,ruleEvidence:'synthetic-unit-fixture',ruleAvailableAt:date+'T08:00:00+08:00'}))}]));
  const snapshot={schema:'pool-backtest-snapshot.v1',strategyId:spec.id,variant:POOL_VARIANT,universe:{id:'fixed_research',membership:'fixed_research_hindsight'},period:{start:calendar[1],end:calendar.at(-1)},calendar,stocks,sourceFiles:[{file:'synthetic-unit-input',sha256:'a'.repeat(64)}],sourceScriptSha256:'b'.repeat(64),sourcePolicy:'仅合成单元测试，不是历史数据',benchmark:{id:'000905.XSHG',rows:calendar.map(date=>({date,close:5000}))},factorSnapshots:Object.fromEntries(calendar.slice(1).map(date=>[date,{asOf:date+'T18:30:00+08:00',sourceVersion:'synthetic',membershipAvailableAt:'2026-07-23T18:30:00+08:00',membershipSource:'synthetic_hindsight_list',members:codes,rows:codes.map((code,index)=>({code,dataAsOf:date+'T15:00:00+08:00',availableAt:date+'T18:30:00+08:00',values:{close:10,money:10000000,mean_reversion_score:.8-index*.1}})),excluded:[]}]))};
  const config=poolDefaultConfig(spec,snapshot.period);Object.assign(config.portfolio,{selectionCount:2,maxHoldings:2,maxSingleWeight:.5});
  return {spec,snapshot,config};
}

test('v0使用固定原权重TopN，不套用v1的Buffer；代码同分时稳定排序',()=>{
  const spec=poolStrategy(prefix+'v0'),row=(code,value)=>({code,values:{...Object.fromEntries(Object.keys(spec.factors).map(key=>[key,value])),close:10,money:1}});
  const result=selectPoolCandidates(spec,[row('000003',.7),row('000002',.8),row('000001',.8)],['000003'],2);
  assert.deepEqual(result.ranked.map(row=>row.code),['000001','000002','000003']);assert.deepEqual(result.selected.map(row=>row.code),['000001','000002']);
});
test('v1开放分层、流动性分位和市值桶配额独立于v0，不允许缺失因子',()=>{
  const spec=poolStrategy(prefix+'v1');
  const rows=Array.from({length:9},(_,index)=>({code:String(index+1).padStart(6,'0'),marketCapBucket:['large_cap','mid_cap','small_cap'][index%3],marketRegime:'low_volatility',values:{...Object.fromEntries(Object.keys(spec.factors).map(key=>[key,.2+index*.08])),close:10,money:100,money_ma_20:index+1}}));
  const selected=selectPoolCandidates(spec,rows,[],3).selected;assert.equal(selected.length,3);assert.equal(new Set(selected.map(row=>row.marketCapBucket)).size,3);assert.ok(selected.every(row=>row.values.money_ma_20>=3));
  delete rows[0].values.jq_lcr_volume_stability;assert.throws(()=>selectPoolCandidates(spec,rows),/缺少原策略字段/);
});
test('动态持仓按真实成本触发止损，不把退出证券当天重新买回',async()=>{
  const {snapshot,config,spec}=fixture(),context={dataSnapshotId:'fixture',phase:'after_close',sessionDate:'2025-10-09',asOf:'2025-10-09T18:30:00+08:00',nextSessionOpen:'2025-10-10T09:30:00+08:00',signalDue:true,heldCodes:['000001'],positionDetails:[{code:'000001',quantity:100,entryPrice:11,peakPrice:11,entryScore:.8,holdingDays:2}],prices:{'000001':10,'600001':10},equity:10000};
  const adapter=createPoolStrategyAdapter({strategyId:spec.id,config,dataAccess:{getFactorsAsOf:async()=>snapshot.factorSnapshots[context.sessionDate]}});adapter.initialize({dataSnapshotId:'fixture'});
  const result=await adapter.onBar(context);assert.equal(result.exitReasons['000001'],'stop_loss');assert.ok(!result.selectedCodes.includes('000001'));assert.ok(result.selectedCodes.includes('600001'));
});
test('固定最新名单必须明确披露事后选样；资金、费用和交易时序仍执行公共校验',()=>{
  const {snapshot,config}=fixture();assert.equal(validatePoolData(snapshot,preparePoolConfig(config,snapshot).config).audit.hindsightSelected,true);
  const wrong=structuredClone(snapshot);wrong.universe.membership='point_in_time';assert.throws(()=>validatePoolData(wrong,config),/事后选样/);
  for(const patch of [{execution:{fillTime:'same_close'}},{costs:{commissionRate:-1}},{strategy:{...config.strategy,id:'unknown'}}])assert.throws(()=>preparePoolConfig({...config,...patch},snapshot));
});
test('拒绝未来因子、未来收益标签、不完整截面、无明确原因的剔除和缺失基准',()=>{
  for(const change of [s=>s.factorSnapshots['2025-10-09'].rows[0].availableAt='2025-10-10T18:30:00+08:00',s=>s.factorSnapshots['2025-10-09'].rows[0].values.future_return_5=.1,s=>s.factorSnapshots['2025-10-09'].rows.pop(),s=>{const row=s.factorSnapshots['2025-10-09'].rows.pop();s.factorSnapshots['2025-10-09'].excluded.push({code:row.code});},s=>s.benchmark.rows.shift()]){
    const {snapshot,config}=fixture();change(snapshot);assert.throws(()=>validatePoolData(snapshot,config));
  }
});
test('原规则进入共用账户，产生逐笔成交和可核对净值；未来数据变更不影响此前成交',async()=>{
  const {snapshot,config}=fixture(),identity={runId:'synthetic-unit',snapshotId:'a'.repeat(64)},report=await runPoolBacktest(snapshot,config,identity);
  assert.ok(report.fills.length>0);assert.equal(report.fills[0].date,'2025-10-10');assert.ok(report.fills.every(row=>row.signalDate<row.date));assert.equal(report.checks.cashLedger,true);assert.equal(report.checks.realizedAndOpenPnl,true);
  const changed=structuredClone(snapshot);for(const stock of Object.values(changed.stocks)){const row=stock.bars.at(-1);row.close=10.1;row.high=10.3;}
  const second=await runPoolBacktest(changed,config,identity);assert.deepEqual(second.fills.filter(row=>row.date<'2025-10-13'),report.fills.filter(row=>row.date<'2025-10-13'));
  assert.equal(boardRule('689009').minimum,200);assert.equal(boardRule('689009').step,1);
});
test('冻结输入经SHA校验，真实worker任务完成并保留策略身份和公式代码指纹',async t=>{
  const {snapshot,config}=fixture(),root=mkdtempSync(join(tmpdir(),'mquant-pool-test-')),bytes=JSON.stringify(snapshot),hash=poolHash(bytes),directory=join(root,'outputs/pool-backtest/inputs',snapshot.strategyId);
  mkdirSync(directory,{recursive:true});writeFileSync(join(directory,hash+'.json'),bytes);writeFileSync(join(directory,'latest.json'),JSON.stringify({strategyId:snapshot.strategyId,snapshotId:hash}));
  t.after(()=>rmSync(root,{recursive:true,force:true}));const service=createCoreBacktestService({projectRoot:root}),job=service.create(config);
  let state;for(let attempt=0;attempt<200;attempt++){state=service.get(job.runId);if(!['running','queued'].includes(state.status))break;await new Promise(resolve=>setTimeout(resolve,25));}
  assert.equal(state.status,'succeeded',state.error);const report=service.result(job.runId);assert.equal(report.strategy.id,snapshot.strategyId);assert.ok(report.provenance.codeHashes['pool-adapter.mjs']);
  writeFileSync(join(directory,hash+'.json'),'{}');assert.throws(()=>readPoolSnapshot(root,snapshot.strategyId),/SHA-256/);
});

test('自然日起止日期按实际交易日运行并保留请求区间，不要求假期本身有K线',async()=>{
  const {snapshot,config}=fixture();snapshot.period.start='2025-10-01';config.period.start='2025-10-01';
  const report=await runPoolBacktest(snapshot,config,{runId:'synthetic-calendar-bounds',snapshotId:'a'.repeat(64)});
  assert.equal(report.config.period.start,'2025-10-01');assert.equal(report.actualRange.start,'2025-10-09');
  assert.ok(report.fills.length>0);assert.equal(report.checks.cashLedger,true);
});

test('动态策略旧持仓卖出受阻时，不因现金尚足而突破最大持仓数',()=>{
  const {snapshot,config}=fixture(),last=snapshot.stocks['000001'].bars.at(-1);Object.assign(last,{open:9,low:9,close:9.1});
  const data=validatePoolData(snapshot,config),portfolio={...config.portfolio,maxHoldings:1,selectionCount:1,maxSingleWeight:1};
  const runner=accountSteps({snapshot,data,strategy:{id:snapshot.strategyId,name:'合成持仓上限检查',symbols:['000001','600001']},portfolio,rules:feesOnDate,historicalExecutionRule,executionRule:historicalExecutionRule,config:{start:config.period.start,end:config.period.end,initialCash:1000000,statistics:config.statistics,corporateActions:config.corporateActions,signalPositionContext:true}});
  assert.equal(runner.next().value.date,'2025-10-09');
  assert.equal(runner.next({status:'signals_ready',selectedCodes:['000001'],targetQuantities:{'000001':100000}}).value.date,'2025-10-10');
  const report=runner.next({status:'signals_ready',selectedCodes:['600001'],targetQuantities:{'600001':100000}}).value;
  assert.ok(report.daily.every(day=>day.holdings.length<=1));assert.equal(report.checks.maxHoldings,true);
  assert.ok(report.events.some(event=>event.type==='unfilled'&&event.message.includes('最大持仓数量')));
});
