import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readdirSync,readFileSync,writeFileSync,statSync,utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';
import {openLongDataset,prepareLongConfig,auditLongData} from '../backtest/long-data.mjs';
import {runLongBacktest} from '../backtest/long-engine.mjs';
import {backtestProgressText} from '../assets/backtest-task-client.js';
import {createLongBacktestService} from '../backtest/long-service.mjs';

// 仅在临时目录使用合成数据验证缓存与原回测等价，不生成真实策略业绩。
const input={period:{start:'2023-12-25',end:'2024-01-05'}};
const resources=new WeakMap();
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mquant-validation-cache-'));
  resources.set(t,[]);
  t.after(async()=>{for(const close of resources.get(t))await close();rmSync(root,{recursive:true,force:true});});
  const {snapshotId}=writeLongSnapshotFixture(root);
  return {root,database:join(root,'outputs/long-backtest/snapshots',snapshotId,'data.sqlite'),
    cache:join(root,'outputs/long-backtest/validation-cache',snapshotId),config:prepareLongConfig(input).config};
}
function open(t,root,options){const dataset=openLongDataset(root,options);resources.get(t).push(()=>dataset.close());return dataset;}

test('同一冻结数据重新打开后复用哈希和完整核验结果，不再逐日扫描',t=>{
  const {root,cache,config}=fixture(t),first=openLongDataset(root),progress=[];
  assert.equal(first.store.integrityValidation,'full');
  const original=auditLongData(first.store,config,{onProgress:value=>progress.push(value)});
  assert.equal(original.audit.validation.mode,'full');assert.equal(original.audit.validation.cacheStored,true);
  assert.ok(progress.some(value=>value.phase==='auditing'));first.close();
  assert.equal(readdirSync(cache).filter(name=>name.startsWith('audit-')).length,1);
  const second=open(t,root);assert.equal(second.store.integrityValidation,'cached');
  second.store.loadDay=()=>{throw Error('命中缓存不应重读完整行情');};
  const reused=auditLongData(second.store,config);
  assert.equal(reused.audit.validation.mode,'cached');assert.ok(reused.audit.validation.verifiedAt);
  for(const key of ['dates','baseDate','universes','corporateSchedule'])assert.deepEqual(reused[key],original[key]);
});

test('资金、费用及调仓参数变化复用数据核验，日期、策略或上市过滤变化不能误用',t=>{
  const {root,config}=fixture(t),dataset=open(t,root);auditLongData(dataset.store,config);
  const tuning=prepareLongConfig({...input,account:{initialCash:2000000},costs:{slippageBps:5},portfolio:{rebalanceEveryTradingDays:10}}).config;
  assert.equal(auditLongData(dataset.store,tuning).audit.validation.mode,'cached');
  const otherDates=prepareLongConfig({period:{start:'2023-12-26',end:'2024-01-05'}}).config;
  assert.equal(auditLongData(dataset.store,otherDates).audit.validation.mode,'full');
  const otherListing=prepareLongConfig({...input,universe:{minListedTradingDays:127}}).config;
  assert.throws(()=>auditLongData(dataset.store,otherListing),/上市过滤/);
  const computed=auditLongData(dataset.store,config,{factorMode:'computed'});
  assert.equal(computed.audit.validation.mode,'full');assert.equal(computed.audit.factorRows,0);
  const otherStrategy=prepareLongConfig({...input,strategy:{id:'kline_assisted_confirmation'}}).config;
  assert.equal(auditLongData(dataset.store,otherStrategy,{factorMode:'computed'}).audit.validation.mode,'full');
});

test('缓存前后跨年回测的净值、成交、指标和账本检查完全一致',async t=>{
  const {root,config}=fixture(t),first=openLongDataset(root);
  const original=await runLongBacktest(first.store,config,{runId:'synthetic-validation',snapshotId:first.manifest.snapshotId});first.close();
  const second=open(t,root),reused=await runLongBacktest(second.store,config,{runId:'synthetic-validation',snapshotId:second.manifest.snapshotId});
  assert.equal(original.dataAudit.validation.mode,'full');assert.equal(reused.dataAudit.validation.mode,'cached');
  for(const key of ['daily','fills','metrics','checks','yearly','finalAccount','corporateActionLedger'])assert.deepEqual(reused[key],original[key]);
});

test('同大小篡改并恢复旧mtime仍使哈希缓存失效，错误数据库继续阻断',t=>{
  const {root,database,config}=fixture(t),dataset=openLongDataset(root);auditLongData(dataset.store,config);dataset.close();
  const before=statSync(database),bytes=readFileSync(database);bytes[bytes.length-1]^=1;
  writeFileSync(database,bytes);utimesSync(database,before.atime,before.mtime);
  assert.equal(statSync(database).size,before.size);
  assert.throws(()=>openLongDataset(root),/SHA-256/);
});

test('哈希凭证或核验缓存损坏时自动重验，缓存不可写也能完成回测',t=>{
  const {root,cache,config}=fixture(t),first=openLongDataset(root);auditLongData(first.store,config);first.close();
  const auditFile=join(cache,readdirSync(cache).find(name=>name.startsWith('audit-')));
  writeFileSync(join(cache,'integrity.json.gz'),'损坏缓存');writeFileSync(auditFile,'损坏缓存');
  const second=openLongDataset(root);assert.equal(second.store.integrityValidation,'full');
  assert.equal(auditLongData(second.store,config).audit.validation.mode,'full');second.close();
  rmSync(cache,{recursive:true});writeFileSync(cache,'以普通文件模拟不可写缓存目录');
  const third=open(t,root);const result=auditLongData(third.store,config);
  assert.equal(result.audit.validation.mode,'full');assert.equal(result.audit.validation.cacheStored,false);
});

test('结构错误或请求区间不符的缓存不能跳过全量核验',t=>{
  const {root,cache,config}=fixture(t),dataset=open(t,root);auditLongData(dataset.store,config);
  const file=join(cache,readdirSync(cache).find(name=>name.startsWith('audit-'))),read=()=>JSON.parse(gunzipSync(readFileSync(file)));
  let record=read();record.dates.pop();writeFileSync(file,gzipSync(JSON.stringify(record)));
  assert.equal(auditLongData(dataset.store,config).audit.validation.mode,'full');
  record=read();record.universes[record.dates[0]]=[-1];writeFileSync(file,gzipSync(JSON.stringify(record)));
  assert.equal(auditLongData(dataset.store,config).audit.validation.mode,'full');
  record=read();record.validatorVersion='其他核验代码版本';writeFileSync(file,gzipSync(JSON.stringify(record)));
  assert.equal(auditLongData(dataset.store,config).audit.validation.mode,'full');
});

test('数据核验失败不写成功缓存，运行中快照变化也不发布结果',async t=>{
  const {root,cache,database,config}=fixture(t),dataset=open(t,root),evidence=dataset.store.meta.evidence.symbolHistory;
  delete dataset.store.meta.evidence.symbolHistory;
  assert.throws(()=>auditLongData(dataset.store,config),/证据未齐/);
  assert.equal(readdirSync(cache).filter(name=>name.startsWith('audit-')).length,0);
  dataset.store.meta.evidence.symbolHistory=evidence;
  auditLongData(dataset.store,config);
  let changed=false;
  await assert.rejects(runLongBacktest(dataset.store,config,{snapshotId:dataset.manifest.snapshotId},progress=>{
    if(progress.phase==='running'&&!changed){changed=true;const stat=statSync(database);utimesSync(database,stat.atime,new Date(stat.mtimeMs+10000));}
  }),error=>error.code==='LONG_SNAPSHOT_CHANGED');
  assert.equal(changed,true);
});

test('显式完整重验关闭缓存读写，新进度文案区分校验和复用',t=>{
  const {root,config}=fixture(t),first=openLongDataset(root);auditLongData(first.store,config);first.close();
  const dataset=open(t,root,{validationCache:false});
  assert.equal(dataset.store.validationCache,undefined);assert.equal(auditLongData(dataset.store,config).audit.validation.mode,'full');
  assert.match(backtestProgressText({progress:{phase:'verifying_snapshot'}}),/校验数据库/);
  assert.match(backtestProgressText({progress:{phase:'loading_verified_data'}}),/复用已核验/);
});

test('两个真实年度worker共享持久缓存，报告保留缓存来源和模块代码哈希',async t=>{
  const {root,config}=fixture(t),service=createLongBacktestService({projectRoot:root});
  let active;
  resources.get(t).push(async()=>{if(active)await service.cancel(active);});
  const run=async()=>{
    const job=service.create(config);active=job.runId;
    const deadline=Date.now()+15000;let state;
    do{await new Promise(resolve=>setTimeout(resolve,20));state=service.get(job.runId);}while(state.status==='running'&&Date.now()<deadline);
    assert.equal(state.status,'succeeded',state.error);active=null;return service.result(job.runId);
  };
  const first=await run(),second=await run();
  assert.equal(first.dataAudit.validation.mode,'full');assert.equal(second.dataAudit.validation.mode,'cached');
  assert.equal(second.dataAudit.validation.integrity,'cached');
  assert.equal(second.provenance.codeHashes['long-validation-cache.mjs'].length,64);
  const economicFills=report=>report.fills.map(({id,orderId,...fill})=>fill);
  assert.deepEqual(second.daily,first.daily);assert.deepEqual(economicFills(second),economicFills(first));
});
