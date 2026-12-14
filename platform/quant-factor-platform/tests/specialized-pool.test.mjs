import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {poolStrategy} from '../backtest/pool-strategies.mjs';
import {poolDefaultConfig,inspectPoolSnapshot,validatePoolData} from '../backtest/pool-data.mjs';
import {selectPoolCandidates} from '../backtest/pool-adapter.mjs';
import {createCoreBacktestService} from '../backtest/core-service.mjs';
import {runPoolBacktest} from '../backtest/pool-engine.mjs';

const ids=['jq_quality_profit_liquidity_v1','capital_follow_v0','money_flow_kline_confirmation_v0'];
function original(spec,rows,held=[]){const result=spawnSync(process.env.PYTHON||'python',['tools/original_pool_execution_reference.py'],{cwd:process.cwd(),input:JSON.stringify({strategyId:spec.id,source:spec.source,rows,held}),encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);}

test('三种专属路线的阈值、负权重、平均同分秩逐值对照原Python函数，不混用LCR/OHLCV',()=>{
  for(const id of ids){
    const spec=poolStrategy(id),rows=Array.from({length:19},(_,i)=>({code:String(600000+i),values:{...Object.fromEntries(Object.keys(spec.factors).map((key,j)=>[key,key==='capital_source_count'?2+i%4:key==='kline_event_score'?i%4:key==='capital_overheat_risk'?.3+(i%5)*.05:.58+(i+j)%7*.05])),close:10,money:i?100:0}}));
    if(spec.entryRules){const key=Object.keys(spec.entryRules)[0];rows[18].values[key]=0;}
    const expected=original(spec,rows),actual=selectPoolCandidates(spec,rows);
    assert.deepEqual([...actual.selected.map(row=>row.code)].sort(),[...expected.selected].sort());
    for(const row of actual.ranked)assert.ok(Math.abs(row.score-expected.chosenScores[row.code])<1e-11,id+' '+row.code);
    const invalid=structuredClone(rows);delete invalid[0].values[Object.keys(spec.factors)[0]];assert.throws(()=>selectPoolCandidates(spec,invalid),/缺少原策略字段/);
  }
});

test('三条规则已登记且可配置；没有真实冻结输入时预检阻断，不启动Worker、不制造收益',t=>{
  const root=mkdtempSync(join(tmpdir(),'specialized-pool-'));t.after(()=>rmSync(root,{recursive:true,force:true}));let workers=0;
  const service=createCoreBacktestService({projectRoot:root,recoverInterrupted:false,workerFactory:()=>{workers++;throw Error('不应启动');}});
  for(const id of ids){const spec=poolStrategy(id),row=service.spec().strategies.find(row=>row.id===id);assert.equal(row.canRunBacktest,false);
    assert.throws(()=>inspectPoolSnapshot(root,id),error=>error.code===spec.missingInputCode);
    const check=service.preflight({strategyId:id,start:'2023-01-01',end:'2025-12-31'});assert.equal(check.canRunBacktest,false);assert.equal(check.blockers[0].code,spec.missingInputCode);
    assert.throws(()=>service.create(poolDefaultConfig(spec,{start:'2023-01-01',end:'2025-12-31'})),error=>error.code===spec.missingInputCode);
  }assert.equal(workers,0);
});

test('三种专属输入各自执行并产生成交，拒绝缺少证据的输入',async()=>{
  const calendar=['2022-12-30','2023-01-03','2023-01-04','2023-01-05'];
  for(const id of ids){
    const spec=poolStrategy(id),codes=Array.from({length:spec.universe==='csi500'?500:300},(_,i)=>String(600000+i)),sourceFiles=[{file:spec.source,sha256:'a'.repeat(64)},{file:'synthetic-test-only',sha256:'b'.repeat(64)}];
    const snapshot={schema:'pool-backtest-snapshot.v1',strategyId:id,variant:'pool_original_rules_account_v1',universe:{id:spec.universe,membership:'point_in_time'},period:{start:calendar[1],end:calendar.at(-1)},calendar,
      sourceFiles,sourceScriptSha256:'a'.repeat(64),sourcePolicy:'仅三日合成账户单测，不是真实策略数据或业绩',inputEvidence:Object.fromEntries(spec.requiredEvidence.map(key=>[key,{verified:true,sourceFiles:[sourceFiles[1]]}])),
      stocks:Object.fromEntries(codes.map(code=>[code,{name:'合成测试',security:'sh.'+code,exchange:'sh',ipoDate:'2000-01-01',outDate:null,adjustments:[],dividends:[],bars:calendar.map(date=>({date,code,open:10,high:10.1,low:9.9,close:10,preclose:10,volume:1e8,amount:1e9,adjustflag:'3',tradestatus:'1',isST:'0',listedSessions:1000,limitUp:11,limitDown:9,ruleEvidence:'synthetic',ruleAvailableAt:date+'T09:00:00+08:00'}))}])),
      benchmark:{id:spec.benchmarkId,rows:calendar.map(date=>({date,close:5000}))},factorSnapshots:Object.fromEntries(calendar.slice(1).map(date=>[date,{asOf:date+'T18:30:00+08:00',sourceVersion:'synthetic',membershipAvailableAt:date+'T15:00:00+08:00',membershipSource:'synthetic',members:codes,excluded:[],
        rows:codes.map((code,i)=>({code,availableAt:date+'T18:30:00+08:00',dataAsOf:date+'T15:00:00+08:00',values:{close:10,money:1e9,...Object.fromEntries(Object.keys(spec.factors).map(key=>[key,key==='capital_source_count'?3:key==='capital_overheat_risk'?.3:.6+i/2000]))}}))}]))};
    const config=poolDefaultConfig(spec,snapshot.period);
    const report=await runPoolBacktest(snapshot,config,{runId:'synthetic-'+id,snapshotId:'f'.repeat(64)});assert.equal(report.status,'succeeded');assert.equal(report.config.strategy.id,id);assert.ok(report.fills.length>0);
    assert.equal(report.signals[0].selectedCodes.length,spec.topN);
    delete snapshot.inputEvidence[spec.requiredEvidence[0]];assert.throws(()=>validatePoolData(snapshot,config),error=>error.code===spec.missingInputCode);
  }
});
