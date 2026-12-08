import test from 'node:test';
import assert from 'node:assert/strict';
import {serialize,deserialize} from 'node:v8';
import {resolve} from 'node:path';
import {readCoreSnapshot,prepareCoreConfig} from '../backtest/core-data.mjs';
import {runCoreBacktest} from '../backtest/core-engine.mjs';
import {comparePaperDay} from '../paper-backtest.mjs';
const project=resolve(process.env.MQUANT_TEST_DATA_ROOT||resolve(import.meta.dirname,'../../..'));
const {snapshot,manifest}=readCoreSnapshot(project);
for(const strategyId of ['core_volume_price_trend_v1','kline_assisted_confirmation'])test(strategyId+'逐日真实执行、序列化恢复20日与整段回测一致',async()=>{
  const config=prepareCoreConfig({strategy:{id:strategyId}}).config,identity={runId:'checkpoint-test',snapshotId:manifest.snapshotId};
  const reference=await runCoreBacktest(snapshot,config,identity);let checkpoint=null,last;
  for(const row of reference.daily){
    const progress=[];last=await runCoreBacktest(snapshot,config,identity,value=>progress.push(value),null,{checkpoint,date:row.date});
    assert.deepEqual(progress.map(value=>value.date),[row.date]);assert.equal(last.frame.date,row.date);assert.equal(comparePaperDay(last.frame,reference).matched,true);
    assert.ok(last.frame.fills.every(fill=>fill.date<=row.date));assert.ok(last.frame.signals.every(signal=>signal.date<=row.date));
    checkpoint=deserialize(serialize(last.checkpoint));
  }
  assert.equal(last.completed,true);for(const key of ['daily','fills','orders','events','signals','fees','corporateActions','finalAccount','metrics'])assert.deepEqual(last.report[key],reference[key],key);
  await assert.rejects(runCoreBacktest(snapshot,config,identity,()=>{},null,{checkpoint,date:reference.daily.at(-1).date}),/续跑状态/);
});
test('检查点绑定数据、账户、配置和下一交易日，不能跳日或换账户继续',async()=>{
  const config=prepareCoreConfig().config,identity={runId:'identity-test',snapshotId:manifest.snapshotId};
  const first=await runCoreBacktest(snapshot,config,identity,()=>{},null,{date:'2026-11-02'});
  assert.ok(first.frame.orders.some(row=>row.status==='submitted'));assert.equal(first.frame.fills.length,0);
  for(const [settings,id,date]of [[config,{...identity,runId:'other'},'2026-11-03'],[config,{...identity,snapshotId:'0'.repeat(64)},'2026-11-03'],[{...config,account:{...config.account,initialCash:2000000}},identity,'2026-11-03'],[config,identity,'2026-11-04']])await assert.rejects(runCoreBacktest(snapshot,settings,id,()=>{},null,{checkpoint:first.checkpoint,date}),/续跑状态|紧接当前/);
});
