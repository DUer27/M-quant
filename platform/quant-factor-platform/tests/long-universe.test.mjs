import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';
import {resolveLongUniverse,inspectLongUniverse} from '../backtest/long-universe.mjs';
import {openLongDataset,prepareLongConfig,auditLongData} from '../backtest/long-data.mjs';
import {createLongBacktestService} from '../backtest/long-service.mjs';
import {createCoreBacktestService} from '../backtest/core-service.mjs';
import {createProjectExecution} from '../backtest/project-execution.mjs';
import {runLongBacktest} from '../backtest/long-engine.mjs';
import {createLongValidationCache} from '../backtest/long-validation-cache.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
function writeMembership(root,calendar){
  const directory=join(root,'outputs/strategy-pool-data'),file=join(directory,'memberships/000300.json');
  mkdirSync(join(directory,'memberships'),{recursive:true});mkdirSync(join(root,'outputs/long-backtest/pipeline'),{recursive:true});
  writeFileSync(join(root,'outputs/long-backtest/pipeline/verified-symbol-mappings.csv'),'oldCode,canonicalCode,verificationStatus\n');
  const days=calendar.filter(date=>date>='2023-01-02'),codes=Array.from({length:300},(_,i)=>String(600000+i));
  const data={schema:'mquant-historical-membership.v1',indexCode:'000300',membershipPolicy:'official_adjustments_reconstructed',period:{start:'2023-01-01',end:'2023-01-10'},
    calendar:days,events:[{source:'synthetic-test-only'}],audit:{usesLatestConstituentsAsHistorical:false},
    memberships:Object.fromEntries(days.map(date=>[date,date<'2023-01-06'?codes:[...codes.slice(1),'600300']]))};
  const save=()=>{writeFileSync(file,JSON.stringify(data));writeFileSync(join(directory,'membership-manifest.json'),JSON.stringify({memberships:[{indexCode:'000300',file:'memberships/000300.json',sha256:hash(readFileSync(file))}]}));};
  save();return {data,file,save};
}

test('K线两种股票池经过同一年度入口，CSI300真实按日换成分、保持原价库不变；仅五日合成账户测试',async t=>{
  const root=mkdtempSync(join(tmpdir(),'long-universe-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const fixture=writeLongSnapshotFixture(root,{symbolCount:301,calendarEnd:'2023-01-10'}),membership=writeMembership(root,fixture.calendar);
  const config=prepareLongConfig({strategy:{id:'kline_assisted_confirmation'},period:{start:'2023-01-04',end:'2023-01-10'},universe:{id:'csi300',minListedTradingDays:121}}).config;
  const args={strategyId:config.strategy.id,universeId:'csi300',period:config.period};
  const binding=resolveLongUniverse(root,args,'all_a');assert.equal(binding.members['2023-01-05'].length,300);
  assert.ok(binding.members['2023-01-05'].some(row=>row.code==='600000'));
  assert.ok(!binding.members['2023-01-06'].some(row=>row.code==='600000'));
  assert.equal(resolveLongUniverse(root,{...args,universeId:'all_a'},'all_a'),null);
  assert.equal(inspectLongUniverse(root,{...args,strategyId:'core_volume_price_trend_v1'},{universe:{id:'all_a'}}).available,false);
  const submitted=[];
  const annual=createLongBacktestService({projectRoot:root,recoverInterrupted:false,workerFactory:job=>{submitted.push(job);const worker=new EventEmitter();worker.terminate=async()=>0;return worker;}}),core=createCoreBacktestService({projectRoot:root,recoverInterrupted:false}),execution=createProjectExecution({core,annual});
  for(const universeId of ['all_a','csi300'])assert.equal(execution.preflight({strategyId:config.strategy.id,start:config.period.start,end:config.period.end,universeId}).canRunBacktest,true);
  assert.equal(execution.spec().strategies.find(row=>row.id===config.strategy.id).availableRanges.some(row=>row.engine==='annual'&&row.universes.includes('csi300')),false); // 只部署短覆盖，不能公开完整三年CSI300。
  const job=annual.create(config);assert.equal(submitted[0].universeBinding.sha256,binding.identity.sha256);await annual.cancel(job.runId);
  const dataset=openLongDataset(root,{...args,includeFactors:false,expectedUniverseBinding:binding.identity.sha256});
  try{
    const audit=auditLongData(dataset.store,config,{factorMode:'computed'});assert.equal(audit.audit.minMembers,300);assert.equal(audit.audit.maxMembers,300);
    const report=await runLongBacktest(dataset.store,config,{runId:'synthetic-only',snapshotId:fixture.snapshotId});
    assert.equal(report.config.universe.id,'csi300');assert.equal(report.dataAudit.universe,'csi300');
    assert.equal(report.observations,5);
  }finally{dataset.close();}
  const base=openLongDataset(root,{verifyHash:false});assert.equal(base.store.meta.universe.id,'all_a');assert.equal(base.store.loadMarketDay('2023-01-06').members.length,301);base.close();
  const database=join(root,'outputs/long-backtest/snapshots',fixture.snapshotId,'data.sqlite');
  const receipt=createLongValidationCache({projectRoot:root,database,snapshotId:fixture.snapshotId,dependencyFiles:binding.files});
  assert.equal(receipt.unchanged(),true);
  membership.data.memberships['2023-01-06'][0]='600000';membership.save();assert.equal(receipt.unchanged(),false);
  assert.throws(()=>openLongDataset(root,{...args,expectedUniverseBinding:binding.identity.sha256}),error=>error.code==='LONG_UNIVERSE_CHANGED');
  delete membership.data.memberships['2023-01-06'];membership.save();assert.throws(()=>resolveLongUniverse(root,args,'all_a'),/历史成分不完整/);
});
