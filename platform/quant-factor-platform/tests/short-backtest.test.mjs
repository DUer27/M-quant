import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,readdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {readShortSnapshot,validateShortConfig,validateShortData} from '../backtest/short-data.mjs';
import {runShortBacktest,feeFor} from '../backtest/short-engine.mjs';
import {createShortBacktestService} from '../backtest/short-service.mjs';

const project=resolve(import.meta.dirname,'../../..');
const actual=readShortSnapshot(project).snapshot;
const clone=()=>structuredClone(actual);
function fixture(workerFactory){
  const root=mkdtempSync(join(tmpdir(),'mquant-short-')),payload=JSON.stringify(actual),hash=createHash('sha256').update(payload).digest('hex');
  const directory=join(root,'outputs/short-backtest/snapshots',hash);mkdirSync(directory,{recursive:true});writeFileSync(join(directory,'data.json'),payload);
  writeFileSync(join(root,'outputs/short-backtest/latest-snapshot.json'),JSON.stringify({snapshotId:hash,sha256:hash}));
  return {root,directory,controller:createShortBacktestService({projectRoot:root,workerFactory})};
}
test('真实快照生成完整日频净值、订单、成交和21项指标，全部账户检查通过',()=>{
  const r=runShortBacktest(clone());assert.equal(r.status,'succeeded');assert.equal(r.daily.length,20);assert.ok(r.fills.length>0);
  assert.equal(Object.keys(r.metrics).length,21);assert.equal(r.initial.date,'2026-10-30');assert.equal(r.provenance.source,'strategy_execution');
  assert.ok(Object.entries(r.checks).every(([,v])=>v===true||v==='T+1'));assert.ok(r.fills.every(f=>f.signalDate<f.date));
  assert.ok(r.openPositions.length>0);assert.equal(r.fees.accountingFees,Math.round((r.fees.commission+r.fees.stampDuty+r.fees.transferFee)*100)/100);
});
test('同一数据、配置和版本重复执行结果确定，不读取旧收益文件',()=>{const a=runShortBacktest(clone()),b=runShortBacktest(clone());assert.deepEqual(a,b);});
test('修改未来价格不会改变之前的信号或成交',()=>{
  const changed=clone(),date='2026-11-18';
  for(const stock of Object.values(changed.stocks))for(const r of stock.bars)if(r.date>=date){for(const key of ['open','high','low','close'])r[key]=(Number(r[key])*1.05).toFixed(2);if(r.date>date)r.preclose=(Number(r.preclose)*1.05).toFixed(2);}
  const a=runShortBacktest(clone()),b=runShortBacktest(changed);
  assert.deepEqual(a.signals.filter(s=>s.date<date),b.signals.filter(s=>s.date<date));assert.deepEqual(a.fills.filter(f=>f.date<date),b.fills.filter(f=>f.date<date));
});
test('当天的完整成交量不参与当天开盘成交数量',()=>{
  const changed=clone();for(const stock of Object.values(changed.stocks))stock.bars.find(b=>b.date==='2026-11-02').volume='1';
  const a=runShortBacktest(clone()),b=runShortBacktest(changed);assert.deepEqual(a.fills.filter(f=>f.date==='2026-11-02'),b.fills.filter(f=>f.date==='2026-11-02'));
});
test('明确停牌时不成交，未成交原因和剩余数量保留',()=>{
  const changed=clone();for(const stock of Object.values(changed.stocks)){const r=stock.bars.find(b=>b.date==='2026-11-02');r.tradestatus='0';r.volume='0';r.amount='0';}
  const r=runShortBacktest(changed);assert.equal(r.fills.filter(f=>f.date==='2026-11-02').length,0);assert.ok(r.events.some(e=>e.type==='unfilled'&&e.message.includes('停牌')));
});
test('开盘涨停时保守不买入，后续成交不会回填至涨停日',()=>{
  const changed=clone();for(const stock of Object.values(changed.stocks)){const r=stock.bars.find(b=>b.date==='2026-11-02'),up=(Math.round(Number(r.preclose)*110)/100).toFixed(2);r.open=up;r.high=String(Math.max(Number(up),Number(r.high)));}
  const r=runShortBacktest(changed);assert.equal(r.fills.filter(f=>f.date==='2026-11-02').length,0);assert.ok(r.events.some(e=>e.message.includes('价格限制')));
});
test('历史量能不足时产生部分成交，调仓取消剩余委托',()=>{
  const changed=clone();for(const stock of Object.values(changed.stocks))stock.bars.find(b=>b.date==='2026-10-30').volume='10000';
  const r=runShortBacktest(changed);assert.equal(r.fills[0].quantity,100);assert.ok(r.orders.some(o=>o.status==='cancelled'&&o.remaining>0));assert.ok(r.fills.every(f=>f.cashAfter>=0));
});
test('最低佣金、卖出印花税和双向过户费以分计算',()=>{const b=feeFor('buy',1000,100),s=feeFor('sell',1000,100);assert.deepEqual([b.commission,b.stampDuty,b.transferFee,b.total],[500,0,1,501]);assert.deepEqual([s.commission,s.stampDuty,s.transferFee,s.total],[500,50,1,551]);});
test('缺失日线、状态、基准、预热或公司行动证据均阻断',()=>{
  for(const mutate of [d=>d.stocks['sh.600000'].bars.splice(20,1),d=>delete d.stocks['sh.600000'].bars[20].tradestatus,d=>d.benchmark.splice(20,1),d=>d.stocks['sh.600000'].adjustments.push({date:'2026-11-06'}),d=>d.stocks['sh.600000'].dividends.push({dividOperateDate:'2026-11-06'})]){
    const data=clone();mutate(data);assert.throws(()=>runShortBacktest(data));
  }
});
test('拒绝越界日期、非交易日、无效资金及策略/费用覆盖',()=>{
  for(const input of [{start:'2026-10-01'},{end:'2026-11-30'},{initialCash:0},{initialCash:'1000000'},{strategyId:'core_volume_price_trend_v1'},{commissionRate:0},{start:'2026-11-28'}])assert.throws(()=>runShortBacktest(clone(),input));
  assert.throws(()=>validateShortData(clone(),{...validateShortConfig({}),start:'2026-11-07'}));
});
test('小资金按实际可用现金缩减委托，不能负现金或超额借款',()=>{const r=runShortBacktest(clone(),{initialCash:10000});assert.ok(r.daily.every(d=>d.cash>=0&&d.equity>0));assert.ok(r.fills.every(f=>f.quantity%100===0));});
test('大额委托按主板单笔上限拆分并保留总量和账户对账',()=>{const r=runShortBacktest(clone(),{initialCash:100000000});assert.ok(r.orders.every(o=>o.quantity<=1000000));assert.equal(r.checks.cashLedger,true);});
test('工作进程执行并保存真实结果，可按运行ID读取',async()=>{
  const {controller}=fixture();const job=controller.create({});const deadline=Date.now()+10000;let status;
  do{await new Promise(r=>setTimeout(r,20));status=controller.get(job.runId);}while(['running','queued'].includes(status.status)&&Date.now()<deadline);
  assert.equal(status.status,'succeeded',status.error);const result=controller.result(job.runId);assert.equal(result.runId,job.runId);assert.ok(result.provenance.codeHashes['short-engine.mjs']);assert.equal(controller.spec().metricDefinitions.length,21);
});
test('快照篡改会在创建任务之前阻断',()=>{const f=fixture();writeFileSync(join(f.directory,'data.json'),'{}');assert.throws(()=>f.controller.create({}),/SHA-256/);assert.equal(readdirSync(join(f.root,'outputs/short-backtest/runs')).length,0);});
test('取消任务不发布结果，重复运行受到并发限制',async()=>{const fake=new EventEmitter();fake.terminate=async()=>0;const f=fixture(()=>fake),job=f.controller.create({});assert.throws(()=>f.controller.create({}),/正在运行/);await f.controller.cancel(job.runId);assert.equal(f.controller.get(job.runId).status,'cancelled');assert.throws(()=>f.controller.result(job.runId),/尚未成功/);});
test('启动失败会保留明确失败状态，原策略准入不被修改',()=>{const f=fixture(()=>{throw Error('fixture启动失败');});assert.throws(()=>f.controller.create({}),/启动失败/);assert.equal(f.controller.list()[0].status,'failed');assert.equal(f.controller.spec().formalProjectStrategiesApproved,false);});
