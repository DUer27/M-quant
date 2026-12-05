import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {createCoreBacktestService} from '../backtest/core-service.mjs';
import {createLiveComparisonService,createLiveComparisonApi} from '../backtest/live-comparison-service.mjs';
import {comparisonEligibility} from '../assets/live-comparison-selection.js';
import {readCoreSnapshot} from '../backtest/core-data.mjs';
import {poolDefaultConfig} from '../backtest/pool-data.mjs';
import {POOL_STRATEGIES} from '../backtest/pool-strategies.mjs';
import {buildLiveComparison} from '../backtest/live-comparison-metrics.mjs';
import {createQuantEngineerDb} from '../quant-engineer-db.mjs';
import {makeAssembledResult} from './fixtures/assembled-strategy-fixture.mjs';

const projectRoot=resolve(import.meta.dirname,'../../..');
const input={strategyIds:['core_volume_price_trend_v1'],start:'2026-11-02',end:'2026-11-27',initialCash:1000000,groupBy:'full'};
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mquant-live-')),source=readCoreSnapshot(projectRoot),payload=JSON.stringify(source.snapshot),id=createHash('sha256').update(payload).digest('hex');
  const folder=join(root,'outputs/core-backtest/snapshots',id);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'data.json'),payload);
  writeFileSync(join(root,'outputs/core-backtest/latest-snapshot.json'),JSON.stringify({...source.manifest,snapshotId:id,sha256:id}));
  const core=createCoreBacktestService({projectRoot:root}),status=core.spec();
  const service=createLiveComparisonService({projectRoot:root,getExecutionStatus:()=>status,getStrategies:()=>[{id:'capital_follow_v0',name:'缺资金数据',executionReason:'缺少历史资金流'}]});
  t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  return {root,service,status};
}
const files=root=>readdirSync(root,{recursive:true}).map(String).sort();
async function finish(service,id){const until=Date.now()+30000;let job;do{await new Promise(resolve=>setTimeout(resolve,20));job=service.get(id);}while(job.status==='running'&&Date.now()<until);assert.equal(job.status,'succeeded',job.error);return service.takeResult(id);}

test('缺数据、缺规则和日期越界均禁选；正常策略只有在覆盖区间内才可选',()=>{
  const good={canRunBacktest:true,defaultConfig:{},availableRange:{start:input.start,end:input.end}};
  assert.equal(comparisonEligibility(good,input).enabled,true);
  for(const strategy of [{...good,canRunBacktest:false,reason:'缺资金流'},{...good,defaultConfig:null},{...good,availableRange:null}])assert.equal(comparisonEligibility(strategy,input).enabled,false);
  assert.equal(comparisonEligibility(good,{...input,start:'2023-01-01'}).enabled,false);
  assert.equal(comparisonEligibility(good,{...input,end:'2026-11-30'}).enabled,false);
});

test('缺数据策略不能绕过置灰直接提交，不创建临时任务',async t=>{
  const {root,service}=fixture(t),before=files(root),spec=service.spec();
  assert.ok(spec.strategies.length>=13);assert.equal(spec.strategies.find(row=>row.id==='capital_follow_v0').canRunBacktest,false);assert.equal(spec.strategies.find(row=>row.id==='capital_follow_v0').canSelect,false);
  assert.throws(()=>service.create({...input,strategyIds:['capital_follow_v0']}),/缺少历史资金流/);
  assert.throws(()=>service.create({...input,end:'2026-11-30'}),/所选区间缺数据/);
  assert.throws(()=>service.create({...input,strategyIds:['unknown']}),/没有策略/);
  assert.deepEqual(files(root),before);
});

test('实际重新执行多策略，无归档、无报告文件，读完立即释放，重复计算使用新运行ID',async t=>{
  const {root,service}=fixture(t),before=files(root);
  const first=await finish(service,service.create({...input,strategyIds:['core_volume_price_trend_v1','kline_assisted_confirmation']}).id);
  assert.equal(first.persisted,false);assert.equal(first.source,'fresh_strategy_execution');assert.equal(first.rows.length,2);assert.equal(first.unavailable.length,0);
  assert.ok(first.rows.every(row=>row.evidence.fills>0&&row.evidence.checks.cashLedger&&row.evidence.checks.allSignalsBeforeFills));
  assert.throws(()=>service.get(first.comparisonId),/已释放/);assert.deepEqual(files(root),before);
  const second=await finish(service,service.create(input).id);
  assert.notEqual(second.rows[0].runId,first.rows[0].runId);assert.deepEqual(second.rows[0].metrics,first.rows[0].metrics);
  const changed=await finish(service,service.create({...input,initialCash:200000}).id);
  assert.equal(changed.rows[0].initialCash,200000);assert.notDeepEqual(changed.rows[0].metrics,second.rows[0].metrics);assert.deepEqual(files(root),before);
  const yearly=buildLiveComparison([], {...input,groupBy:'year',unavailable:[]});assert.equal(yearly.rows.length,0);
});

test('输入篡改会使本次执行失败，不读取旧收益，仍不写文件',async t=>{
  const {root,service}=fixture(t),manifest=JSON.parse(readFileSync(join(root,'outputs/core-backtest/latest-snapshot.json'),'utf8'));
  writeFileSync(join(root,'outputs/core-backtest/snapshots',manifest.snapshotId,'data.json'),'{}');
  const before=files(root),result=await finish(service,service.create(input).id);
  assert.equal(result.rows.length,0);assert.match(result.unavailable[0].reason,/SHA-256/);assert.deepEqual(files(root),before);
});

test('新确认入池的工程师成品自动加入目录并能实时重算，无需手工添加策略ID',async t=>{
  const {root}=fixture(t),engineerRoot=mkdtempSync(join(tmpdir(),'mquant-live-engineer-')),database=createQuantEngineerDb({platformRoot:engineerRoot});t.after(()=>{database.close();rmSync(engineerRoot,{recursive:true,force:true,maxRetries:3});});
  const product=database.saveAnalysis({result:makeAssembledResult()}).strategyProducts[0],definition=database.publishStrategyProduct(product.id).strategy;
  const getDefinitions=()=>[definition],core=createCoreBacktestService({projectRoot:root,getDefinitions});
  const service=createLiveComparisonService({projectRoot:root,getDefinitions,getExecutionStatus:()=>core.spec()});t.after(()=>service.close());
  assert.equal(service.spec().strategies.find(row=>row.id===definition.id).canSelect,true);
  const before=files(root),result=await finish(service,service.create({...input,strategyIds:[definition.id]}).id);
  assert.equal(result.rows.length,1);assert.equal(result.rows[0].strategyId,definition.id);assert.ok(result.rows[0].evidence.fills>0);assert.deepEqual(files(root),before);
});

test('取消和超时均终止工作进程并释放，不能读取过期结果',async t=>{
  const {root,status}=fixture(t);let terminated=0,time=0;
  const service=createLiveComparisonService({projectRoot:root,getExecutionStatus:()=>status,now:()=>time,workerFactory:()=>{const worker=new EventEmitter();worker.terminate=async()=>{terminated++;};return worker;}});t.after(()=>service.close());
  const job=service.create(input);assert.throws(()=>service.create(input),/正在计算/);
  await service.cancel(job.id);assert.equal(terminated,1);assert.throws(()=>service.get(job.id),/已释放/);
  const next=service.create(input);time=61*60*1000;assert.equal(service.get(next.id).status,'failed');assert.equal(terminated,2);
  time+=11*60*1000;assert.throws(()=>service.get(next.id),/已释放/);
});

test('超过十条策略仍可完整选择，避免原对比的10项限制漏策略',async t=>{
  const {root,status}=fixture(t);
  const strategies=POOL_STRATEGIES.map(spec=>({id:spec.id,name:spec.name,canRunBacktest:true,availableRange:{start:input.start,end:input.end},defaultConfig:poolDefaultConfig(spec,input)}));
  const service=createLiveComparisonService({projectRoot:root,getExecutionStatus:()=>({...status,strategies:[...status.strategies.slice(0,2),...strategies]}),workerFactory:()=>{const worker=new EventEmitter();worker.terminate=async()=>0;return worker;}});t.after(()=>service.close());
  const created=service.create({...input,strategyIds:[...status.strategies.slice(0,2),...strategies].map(row=>row.id)});assert.equal(created.progress.total,12);await service.cancel(created.id);
});

test('实时接口拒绝跨域提交，结果禁止HTTP缓存',async t=>{
  const {service}=fixture(t),handle=createLiveComparisonApi({service,readJsonBody:async()=>input,sendJson:(res,body,status=200)=>{res.body=body;res.status=status;}});
  const response={headers:{},setHeader(key,value){this.headers[key]=value;}};
  assert.equal(await handle({method:'GET',headers:{}},response,'/strategy-backtest-api/live-comparisons/spec'),true);assert.equal(response.headers['Cache-Control'],'no-store, private');assert.ok(response.body.strategies.length>2);
  await handle({method:'POST',headers:{origin:'https://other.invalid',host:'localhost'}},response,'/strategy-backtest-api/live-comparisons');assert.equal(response.status,403);
});
