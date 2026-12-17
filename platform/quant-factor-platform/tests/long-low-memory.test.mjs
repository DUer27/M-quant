import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {openLongDataset,prepareLongConfig,auditLongData} from '../backtest/long-data.mjs';
import {runLongBacktest} from '../backtest/long-engine.mjs';
import {createLongBacktestService} from '../backtest/long-service.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';

// 只用临时合成数据库。真实库的独立输入测量不调用账户引擎。
function fixture(t,symbolCount=6){
  const root=mkdtempSync(join(tmpdir(),'mquant-low-memory-annual-'));
  const initial=process.env.MQUANT_LOW_MEMORY;
  t.after(()=>{
    if(initial===undefined)delete process.env.MQUANT_LOW_MEMORY;else process.env.MQUANT_LOW_MEMORY=initial;
    rmSync(root,{recursive:true,force:true,maxRetries:4});
  });
  return {root,...writeLongSnapshotFixture(root,{calendarEnd:'2023-02-10',symbolCount})};
}
const period={start:'2023-01-03',end:'2023-02-10'};
for(const id of ['core_volume_price_trend_v1','kline_assisted_confirmation']){
  test(id+' 低内存模式的逐日截面、成交、资金与报告和普通模式完全一致',async t=>{
    const {root,snapshotId}=fixture(t,id.startsWith('core')?6:80),input={period,strategy:{id}},reports=[];
    const config=prepareLongConfig(input).config;
    for(const low of [false,true]){
      process.env.MQUANT_LOW_MEMORY=low?'1':'0';
      const dataset=openLongDataset(root,{validationCache:false,includeFactors:id.startsWith('core')});
      try{
        const {store}=dataset;
        const checked=auditLongData(store,config,{factorMode:id.startsWith('core')?'snapshot':'computed'});
        assert.equal(store.cacheSize(),low?2:3);
        assert.equal(checked.audit.validation.integrity,'full');
        const universes=JSON.parse(JSON.stringify(checked.universes));
        const result=await runLongBacktest(store,input,{runId:'synthetic-annual',snapshotId});
        delete result.dataAudit.validation.verifiedAt;
        reports.push({universes,result});
      }finally{dataset.close();}
    }
    assert.deepEqual(reports[1],reports[0]);
  });
}

test('低内存核验不展开整期缓存，仍检查逐日成员、因子日期与数据库散列',t=>{
  const {root,snapshotId}=fixture(t),config=prepareLongConfig({period}).config;
  process.env.MQUANT_LOW_MEMORY='1';
  const {store,close}=openLongDataset(root);
  try{
    store.validationCache.readMarket=store.validationCache.saveMarket=()=>assert.fail('整期市场缓存不应读写');
    const load=store.loadMarketDay;
    store.loadMarketDay=date=>date==='2023-01-09'?{...load(date),members:load(date).members.slice(1)}:load(date);
    assert.throws(()=>auditLongData(store,config),/全A成员/);
    store.loadMarketDay=load;
    const factors=store.loadFactors;
    store.loadFactors=date=>factors(date).map((row,i)=>date==='2023-01-19'&&i===1?
      {...row,availableAt:'2023-01-19T21:00:00+08:00'}:row);
    assert.throws(()=>auditLongData(store,config),/来自未来/);
  }finally{close();}
  appendFileSync(join(root,'outputs/long-backtest/snapshots',snapshotId,'data.sqlite'),'changed');
  assert.throws(()=>openLongDataset(root),/SHA-256/);
});

test('有堆限制的年度 Worker 可保存合成报告和完整归档对象',async t=>{
  const {root}=fixture(t);
  process.env.MQUANT_LOW_MEMORY='1';
  let archived;
  const service=createLongBacktestService({projectRoot:root,onCompleted:(_job,report)=>{archived=report;}});
  const job=service.create({period});
  let result;
  for(let i=0;i<300;i++){
    result=service.get(job.runId);
    if(result.status!=='running')break;
    await delay(50);
  }
  assert.equal(result.status,'succeeded',result.error);
  assert.ok(archived.fills.length>0);
  assert.ok(archived.provenance.codeHashes['compact-json.mjs']);
  assert.deepEqual(service.result(job.runId),JSON.parse(JSON.stringify(archived)));
});
