import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EventEmitter} from 'node:events';
import {createRunPreview} from '../backtest/run-preview.mjs';
import {createLongBacktestService} from '../backtest/long-service.mjs';
import {openLongDataset} from '../backtest/long-data.mjs';
import {runLongBacktest} from '../backtest/long-engine.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';

const initial={date:'2022-12-30',nav:1,benchmarkNav:1,cash:1000000,marketValue:0,equity:1000000,holdingsCount:0,fillCount:0,fillsToday:0};
const update=(processed,date,nav=1)=>({phase:'running',processed,total:3,date,initial,strategy:{id:'synthetic',name:'合成测试'},
  day:{date,nav,benchmarkNav:1,cash:500000,marketValue:nav*1000000-500000,equity:nav*1000000,holdingsCount:1,fillCount:processed,fillsToday:1}});
const job={runId:'synthetic-run',status:'running'};
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mquant-day-preview-'));writeLongSnapshotFixture(root);
  t.after(()=>rmSync(root,{recursive:true,force:true}));return root;
}

test('只追加已完成的交易日；重复、倒序及未完成的状态不能制造未来曲线',()=>{
  const preview=createRunPreview({runId:job.runId});assert.equal(preview.attach(job).preview,undefined);
  const progress=preview.receive(update(1,'2023-01-02',1.1));
  assert.deepEqual(progress,{phase:'running',processed:1,total:3,date:'2023-01-02'});
  let frame=preview.attach(job).preview;assert.equal(frame.provisional,true);assert.equal(frame.asOf,'2023-01-02');
  assert.deepEqual(frame.series.map(row=>row.date),['2022-12-30','2023-01-02']);
  preview.receive(update(1,'2023-01-02',9));preview.receive(update(3,'2023-01-04',9));
  preview.receive(update(2,'2023-01-01',9));preview.receive({phase:'auditing',date:'2025-12-31',processed:727,total:727});
  frame=preview.attach(job).preview;assert.equal(frame.observations,1);assert.equal(frame.series.at(-1).nav,1.1);
  preview.receive(update(2,'2023-01-03',.99));frame=preview.attach(job).preview;
  assert.equal(frame.series.length,3);assert.ok(Math.abs(frame.series.at(-1).drawdown-.1)<1e-12);
  assert.equal(frame.series.at(-1).cash,500000);assert.equal(frame.series.at(-1).fillsToday,1);
  frame.series[0].nav=5;assert.equal(preview.attach(job).preview.series[0].nav,1);
  for(const status of ['succeeded','failed','cancelled','interrupted'])assert.equal(preview.attach({...job,status}).preview,undefined);
});

test('每个真实引擎日终状态与最终净值、回撤和账户一致，输出只含当时可见日期',async t=>{
  const root=fixture(t),dataset=openLongDataset(root),preview=createRunPreview({runId:job.runId});
  let emitted=0;
  try{
    const report=await runLongBacktest(dataset.store,{period:{start:'2023-01-02',end:'2023-01-10'}},
      {runId:job.runId,snapshotId:dataset.manifest.snapshotId},progress=>{
        preview.receive(progress);if(!progress.day)return;emitted++;
        const frame=preview.attach(job).preview;assert.equal(frame.series.length,emitted+1);
        assert.equal(frame.asOf,progress.date);assert.ok(frame.series.every(row=>row.date<=progress.date));
        assert.equal(frame.series.at(-1).equity,progress.day.equity);
      });
    const frame=preview.attach(job).preview;assert.equal(emitted,report.observations);
    const keys=['date','nav','benchmarkNav','excessNav','drawdown','excessDrawdown'];
    const select=row=>Object.fromEntries(keys.map(key=>[key,row[key]]));
    assert.deepEqual(frame.series.map(select),report.series.map(select));
    assert.equal(frame.series.at(-1).equity,report.finalAccount.equity);
    assert.equal(frame.series.at(-1).fillCount,report.fills.length);
  }finally{dataset.close();}
});

test('年度服务只在当前任务状态接口提供预览，不写历史任务或报告；失败及新任务隔离',t=>{
  const root=fixture(t),workers=[];
  const service=createLongBacktestService({projectRoot:root,workerFactory:()=>{const worker=new EventEmitter();worker.terminate=async()=>0;workers.push(worker);return worker;}});
  const first=service.create({period:{start:'2023-01-02',end:'2023-01-04'}});
  workers[0].emit('message',{type:'progress',progress:update(1,'2023-01-02',1.1)});
  assert.equal(service.get(first.runId).preview.asOf,'2023-01-02');
  const disk=JSON.parse(readFileSync(join(root,'outputs/long-backtest/runs',first.runId,'job.json')));
  assert.equal(disk.preview,undefined);assert.equal(disk.progress.day,undefined);assert.equal(disk.progress.initial,undefined);
  assert.equal(service.list()[0].preview,undefined);assert.throws(()=>service.result(first.runId),/尚未成功/);
  workers[0].emit('message',{type:'failure',message:'合成失败'});
  assert.equal(service.get(first.runId).status,'failed');assert.equal(service.get(first.runId).preview,undefined);
  const second=service.create({period:{start:'2023-01-02',end:'2023-01-04'}});
  assert.equal(service.get(second.runId).preview,undefined);
  workers[0].emit('message',{type:'progress',progress:update(2,'2023-01-03',9)});
  assert.equal(service.get(second.runId).preview,undefined);
  workers[1].emit('message',{type:'failure',message:'结束测试任务'});
});
