import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {poolStrategy,POOL_VARIANT} from '../backtest/pool-strategies.mjs';
import {poolHash,poolDefaultConfig,validatePoolData} from '../backtest/pool-data.mjs';
import {readCompactPool,compactPool} from '../backtest/pool-compact.mjs';
import {atomicCompactJson,hashCompactJson} from '../backtest/compact-json.mjs';
import {runPoolBacktest} from '../backtest/pool-engine.mjs';
import {createCoreBacktestService} from '../backtest/core-service.mjs';
import {createResultsDatabase} from '../backtest/results-database.mjs';
import {createStrategyBacktestService} from '../backtest/service.mjs';

const prefix='csi500_low_crowding_reversal_index_enhancement_';

// 以下为独立合成单元输入，绝不作为真实历史行情或实际策略业绩发布。
function fixture(){
  const spec=poolStrategy(prefix+'v2'),calendar=['2025-09-30','2025-10-09','2025-10-10','2025-10-13'],codes=['000001','600001'];
  const stocks=Object.fromEntries(codes.map((code,index)=>[code,{name:'合成单测',security:(index?'sh.':'sz.')+code,exchange:index?'sh':'sz',ipoDate:'2000-01-01',outDate:null,adjustments:[],dividends:[],bars:calendar.map(date=>({date,code,open:10,high:10.2,low:9.8,close:10,preclose:10,volume:1000000,amount:10000000,adjustflag:'3',tradestatus:'1',isST:'0',listedSessions:1000,limitUp:11,limitDown:9,ruleEvidence:'synthetic-unit-fixture',ruleAvailableAt:date+'T08:00:00+08:00'}))}]));
  const snapshot={schema:'pool-backtest-snapshot.v1',strategyId:spec.id,variant:POOL_VARIANT,universe:{id:'fixed_research',membership:'fixed_research_hindsight'},period:{start:calendar[1],end:calendar.at(-1)},calendar,stocks,sourceFiles:[{file:'synthetic-unit-input',sha256:'a'.repeat(64)}],sourceScriptSha256:'b'.repeat(64),sourcePolicy:'仅合成单元测试，不是历史数据',benchmark:{id:'000905.XSHG',rows:calendar.map(date=>({date,close:5000}))},factorSnapshots:Object.fromEntries(calendar.slice(1).map(date=>[date,{asOf:date+'T18:30:00+08:00',sourceVersion:'synthetic',membershipAvailableAt:'2026-07-23T18:30:00+08:00',membershipSource:'synthetic_hindsight_list',members:codes,rows:codes.map((code,index)=>({code,dataAsOf:date+'T15:00:00+08:00',availableAt:date+'T18:30:00+08:00',values:{close:10,money:10000000,mean_reversion_score:.8-index*.1}})),excluded:[]}]))};
  const config=poolDefaultConfig(spec,snapshot.period);Object.assign(config.portfolio,{selectionCount:2,maxHoldings:2,maxSingleWeight:.5});
  return {spec,snapshot,config};
}

function temporary(t,low=false){
  const root=mkdtempSync(join(tmpdir(),'mquant-synthetic-compact-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  if(low){
    const previous=process.env.MQUANT_LOW_MEMORY;
    process.env.MQUANT_LOW_MEMORY='1';
    t.after(()=>{if(previous===undefined)delete process.env.MQUANT_LOW_MEMORY;else process.env.MQUANT_LOW_MEMORY=previous;});
  }
  return root;
}
function write(root,snapshot,period=snapshot.period){
  const data=JSON.stringify(snapshot),id=poolHash(data);
  const dir=join(root,'outputs/pool-backtest/inputs',snapshot.strategyId),file=join(dir,id+'.json');
  mkdirSync(dir,{recursive:true});writeFileSync(file,data);
  writeFileSync(join(dir,'latest.json'),JSON.stringify({period,strategyId:snapshot.strategyId,snapshotId:id}));
  return {file,id};
}
test('低内存逐笔撮合、持仓、费用、每日净值和全部审计记录与普通路径一致',async t=>{
  const root=temporary(t),{snapshot,config}=fixture();
  const {file,id}=write(root,snapshot),identity={runId:'synthetic',snapshotId:id};
  const normal=await runPoolBacktest(snapshot,config,identity);
  const compact=readCompactPool(file,id);
  const report=await runPoolBacktest(compact,config,identity);
  assert.ok(report.fills.length);
  assert.deepEqual(report,normal);
  assert.deepEqual(validatePoolData(compact,config).audit,normal.dataAudit);
});
test('字节索引跨块保留中文、转义、嵌套键，校验前后均拒绝变化',t=>{
  const root=temporary(t),{snapshot}=fixture();
  const extra={str:'x'.repeat(512*1024-9)+'中\\"},:[{',list:[null,false,{a:'\\\n'}]};
  const {file,id}=write(root,{extra,...snapshot});
  assert.throws(()=>readCompactPool(file,'c'.repeat(64)),/SHA-256/);
  const compact=readCompactPool(file,id);
  assert.deepEqual(compact.extra,extra);
  assert.deepEqual(compact.stocks['000001'].bars,snapshot.stocks['000001'].bars);
  appendFileSync(file,' ');
  assert.throws(()=>compact.factorSnapshots[snapshot.period.start],/发生变化/);
  assert.throws(()=>compact[compactPool](),/发生变化/);
});
test('拒绝重复截面日期、缺少原价、未来因子和重复行情',t=>{
  const root=temporary(t);
  for(const change of [s=>delete s.stocks['000001'].bars[1].close,s=>s.factorSnapshots[s.period.start].rows[0].availableAt='2025-10-10T18:30:00+08:00',s=>s.stocks['000001'].bars.push(s.stocks['000001'].bars[0])]){
    const {snapshot,config}=fixture();change(snapshot);
    const {file,id}=write(root,snapshot);
    assert.throws(()=>validatePoolData(readCompactPool(file,id),config));
  }
  const text='{"stocks":{},"factorSnapshots":{"2025-10-09":{},"2025-10-09":{}}}';
  const path=join(root,'repeat.json');writeFileSync(path,text);
  assert.throws(()=>readCompactPool(path,poolHash(text)),/重复/);
});
test('分块文件及 SHA-256 与 JSON.stringify 一致，包括空值和长数组',t=>{
  const path=join(temporary(t),'rows.json'),rows=Array.from({length:3500},(_,i)=>({i,x:'中文"\\',y:null,z:[1,2],skip:undefined}));
  for(const input of [rows,{rows,n:NaN,str:'\\\n',skip:undefined,empty:[],more:[undefined,Infinity]},[]]){
    atomicCompactJson(path,input);
    assert.equal(readFileSync(path,'utf8'),JSON.stringify(input));
    assert.equal(hashCompactJson(input),poolHash(JSON.stringify(input)));
  }
});
async function wait(service,config){
  const {runId}=service.create(config);
  for(let i=0;i<500;i++){
    const job=service.get(runId);
    if(!['queued','running'].includes(job.status))return job;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  await service.cancel(runId);assert.fail('合成任务超时');
}
test('低内存 Worker 复核原件，数据库存储完整报告，拒绝清单和 SHA 不匹配',async t=>{
  const projectRoot=temporary(t,true),{snapshot,config}=fixture();
  const db=createResultsDatabase({projectRoot});t.after(()=>db.close());
  const service=createCoreBacktestService({projectRoot,onCompleted:(job,report)=>db.archive('core',job,report)});
  write(projectRoot,snapshot);
  const job=await wait(service,config);
  assert.equal(job.status,'succeeded',job.error);assert.ok(job.database.added);
  assert.deepEqual(db.report(job.database.id),service.result(job.runId));
  assert.ok(db.saveCompleted({engine:'core',runId:job.runId}).alreadySaved);
  assert.ok(job.codeHashes['pool-compact.mjs']);
  const {file}=write(projectRoot,snapshot,{...snapshot.period,start:'2025-09-01'});
  const wrong=await wait(service,config);
  assert.equal(wrong.status,'failed');assert.match(wrong.error,/覆盖区间/);
  writeFileSync(file,'{}');
  const broken=await wait(service,config);
  assert.equal(broken.status,'failed');assert.match(broken.error,/SHA-256/);
  assert.equal(db.overview().runs,1);
});
test('服务状态披露真实堆上限，低内存模式锁定单并发',async t=>{
  const projectRoot=temporary(t,true),res={};
  const handler=createStrategyBacktestService({projectRoot,batchConcurrency:14,getDefinitions:()=>[],getLiveStrategies:()=>[],sendJson:(r,data)=>Object.assign(r,data)});
  await handler({method:'GET',headers:{}},res,'/strategy-backtest-api/execution-status');
  assert.equal(res.lowMemory,true);assert.equal(res.batchConcurrency,1);assert.ok(res.heapLimitBytes>0);
});
