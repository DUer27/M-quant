import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {inspectThreeYearInputs} from '../backtest/three-year-inputs.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';
import {archiveBacktestResult} from '../assets/backtest-task-client.js';
import {poolStrategy} from '../backtest/pool-strategies.mjs';

test('三年输入盘点区分共用年度数据库绑定和本策略短期快照，目录存在不代表三年就绪',t=>{
  const root=mkdtempSync(join(tmpdir(),'three-year-inputs-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeLongSnapshotFixture(root);
  const id='ak_volume_trend_quality_combo',folder=join(root,'outputs/pool-backtest/inputs',id),snapshotId='a'.repeat(64);
  mkdirSync(folder,{recursive:true});writeFileSync(join(folder,snapshotId+'.json'),'{}');
  writeFileSync(join(folder,'latest.json'),JSON.stringify({strategyId:id,snapshotId,period:{start:'2026-11-02',end:'2026-11-27'}}));
  const report=inspectThreeYearInputs(root,[{id:'core_volume_price_trend_v1'},{id:'kline_assisted_confirmation'},poolStrategy(id),{id:'structured_reversal_csi500_v1'},{id:'unimplemented'}]);
  assert.equal(report.allReady,false);assert.equal(report.ready,2);assert.equal(report.total,4);
  assert.equal(report.strategies[0].archiveEngine,'annual');assert.equal(report.strategies[1].universeId,'all_a');
  assert.notEqual(report.strategies[0].binding.sha256,report.strategies[1].binding.sha256);
  assert.equal(report.strategies[2].blocker.code,'THREE_YEAR_SNAPSHOT_REQUIRED');
  assert.equal(report.strategies[3].executor,null);
  assert.ok(!report.strategies.some(row=>row.strategyId==='structured_reversal_csi500_v1'));
});

test('批量成功任务的归档回调失败时补存正确类别，拒绝把未确认入库显示为归档成功',async()=>{
  const calls=[],job={runId:'test-run',engine:'annual',status:'succeeded',database:{status:'pending'}};
  const saved=await archiveBacktestResult(job,async body=>{calls.push(body);return {id:'annual:test-run',saved:true};});
  assert.deepEqual(calls,[{engine:'annual',runId:'test-run'}]);assert.equal(saved.status,'saved');
  await assert.rejects(archiveBacktestResult(job,async()=>({saved:false})),/未确认保存/);
  const existing={...job,database:saved};assert.deepEqual(await archiveBacktestResult(existing,()=>{throw Error('不能重复保存');}),saved);
  assert.equal(await archiveBacktestResult({...job,status:'failed'},()=>{throw Error('不能保存失败');}),null);
});
