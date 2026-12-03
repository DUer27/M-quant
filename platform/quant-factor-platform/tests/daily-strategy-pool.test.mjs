import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {readCoreSnapshot,prepareCoreConfig,validateCoreData} from '../backtest/core-data.mjs';
import {runCoreBacktest,createCoreMarketProvider} from '../backtest/core-engine.mjs';
import {computeKlineFactors} from '../backtest/kline-factors.mjs';
import {rankKlineCandidates} from '../backtest/adapters/kline-confirmation.mjs';
import {createProjectStrategyAdapter,describeProjectAdapter} from '../backtest/adapters/index.mjs';
import {KLINE_STRATEGY_SPEC} from '../backtest/spec.mjs';
const root=resolve(import.meta.dirname,'../../..'),{snapshot,manifest}=readCoreSnapshot(root),id=KLINE_STRATEGY_SPEC.id;
const query=day=>({strategyId:id,universeId:'csi300',sessionDate:day,asOf:day+'T18:30:00+08:00',dataSnapshotId:manifest.snapshotId,codes:snapshot.factors[day].codes});

test('新策略配置有独立ID、口径和哈希，仍拒绝未知策略与混用口径',()=>{
  const kline=prepareCoreConfig({strategy:{id}}),core=prepareCoreConfig();
  assert.equal(kline.config.strategy.variant,KLINE_STRATEGY_SPEC.variant);assert.notEqual(kline.configHash,core.configHash);
  assert.throws(()=>prepareCoreConfig({strategy:{id,variant:core.config.strategy.variant}}));
  for(const other of ['capital_follow_v0','jq_quality_profit_liquidity_v1','unknown'])assert.throws(()=>prepareCoreConfig({strategy:{id:other}}));
  assert.equal(describeProjectAdapter(id).localAdapterReady,true);
  assert.throws(()=>createProjectStrategyAdapter('core_volume_price_trend_v1',{config:kline.config,dataAccess:{getFactorsAsOf(){}}}),/适配器不一致/);
});

test('K线原Python脚本与新增JS实现对首末日全部股票的5个因子逐值一致',()=>{
  const reference=JSON.parse(execFileSync(process.env.PYTHON||'python',['-X','utf8',resolve(root,'tools/verify_kline_short_formula.py')],{cwd:root,encoding:'utf8',maxBuffer:4*1024*1024}));
  assert.equal(reference.snapshotId,manifest.snapshotId);assert.equal(reference.sourceScriptSha256,KLINE_STRATEGY_SPEC.sourceScriptSha256);
  for(const [day,expected]of Object.entries(reference.days)){
    const actual=new Map(computeKlineFactors(snapshot,day,snapshot.factors[day].codes).rows.map(row=>[row.code,row.values]));
    assert.equal(actual.size,expected.length);
    for(const row of expected)for(const [factor,value]of Object.entries(row.values))assert.ok(Math.abs(actual.get(row.code)[factor]-value)<1e-10,`${day} ${row.code} ${factor}: ${actual.get(row.code)[factor]} vs ${value}`);
    const pythonRanks=rankKlineCandidates(expected);assert.deepEqual(rankKlineCandidates([...actual].map(([code,values])=>({code,values}))).map(row=>row.code),pythonRanks.map(row=>row.code));
  }
});

test('K线未来行情与未来公司行动变化不影响此前因子，短历史与缺行情保持阻断',()=>{
  const day='2026-11-02',codes=snapshot.factors[day].codes,baseline=computeKlineFactors(snapshot,day,codes),changed=structuredClone(snapshot);
  for(const stock of Object.values(changed.stocks)){
    for(const bar of stock.bars)if(bar.date>day)bar.close='999999';
    stock.adjustments.push({dividOperateDate:'2026-11-27',backAdjustFactor:'99999'});
  }
  assert.deepEqual(computeKlineFactors(changed,day,codes),baseline);
  const missing=structuredClone(snapshot),code=codes[0];missing.stocks[code].bars.shift();assert.throws(()=>computeKlineFactors(missing,day,codes),/历史交易日缺失/);
  const short=structuredClone(snapshot);short.stocks[code].bars=short.stocks[code].bars.slice(-120);assert.throws(()=>computeKlineFactors(short,day,codes),/窗口不足/);
});

test('共用提供者仍拒绝跨策略、跨池、尚未收盘和错误快照读取',async()=>{
  const provider=createCoreMarketProvider(snapshot,manifest.snapshotId,id),q=query('2026-11-02');
  assert.equal((await provider.getFactorsAsOf(q)).variant,KLINE_STRATEGY_SPEC.variant);
  for(const patch of [{strategyId:'core_volume_price_trend_v1'},{universeId:'csi500'},{asOf:'2026-11-02T15:30:00+08:00'},{dataSnapshotId:'other'}])await assert.rejects(provider.getFactorsAsOf({...q,...patch}));
});

test('K线阈值与风险项按原脚本直接相减，平分按代码排序',()=>{
  const values={weighted_kline_score:.62,emotion_coefficient_240d:.5,trend_context:.45,distribution_risk:.62};
  const rows=['000003','000001','000002'].map(code=>({code,values:{...values}}));
  const ranked=rankKlineCandidates(rows);assert.deepEqual(ranked.map(row=>row.code),['000001','000002','000003']);
  assert.ok(Math.abs(ranked[0].score-(.48+.24+.18-.18)*2/3)<1e-12);
  rows[0].values.weighted_kline_score=.6199;assert.equal(rankKlineCandidates(rows).length,2);
});

test('同源真实数据分别运行两条策略，保留各自信号、成交、指标和策略标识',async()=>{
  const identity={runId:'unit-daily-comparison',snapshotId:manifest.snapshotId};
  const core=await runCoreBacktest(snapshot,{},identity),kline=await runCoreBacktest(snapshot,{strategy:{id}},identity);
  assert.equal(core.observations,20);assert.equal(kline.observations,20);assert.equal(kline.strategy.id,id);assert.equal(kline.config.strategy.id,id);assert.equal(kline.dataAudit.strategyId,id);
  assert.notDeepEqual(kline.signals.map(s=>s.selectedCodes),core.signals.map(s=>s.selectedCodes));assert.notEqual(kline.fills.length,core.fills.length);
  assert.equal(kline.provenance.formulaSha256,kline.dataAudit.formula.formulaSha256);assert.equal(kline.provenance.sourceScriptSha256,KLINE_STRATEGY_SPEC.sourceScriptSha256);
  assert.ok(kline.fills.every(fill=>fill.signalDate<fill.date));assert.ok(Object.values(kline.checks).every(value=>value!==false));
  assert.throws(()=>validateCoreData(snapshot,prepareCoreConfig({strategy:{id},universe:{id:'csi500'}}).config));
});
