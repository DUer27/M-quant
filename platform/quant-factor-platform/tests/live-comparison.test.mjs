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
import {readCoreSnapshot,CORE_DEFAULT_CONFIG} from '../backtest/core-data.mjs';
import {poolDefaultConfig} from '../backtest/pool-data.mjs';
import {POOL_STRATEGIES} from '../backtest/pool-strategies.mjs';
import {buildLiveComparison} from '../backtest/live-comparison-metrics.mjs';
import {createQuantEngineerDb} from '../quant-engineer-db.mjs';
import {makeAssembledResult} from './fixtures/assembled-strategy-fixture.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';

const projectRoot=resolve(process.env.MQUANT_TEST_DATA_ROOT||resolve(import.meta.dirname,'../../..'));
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
// 允许新增共用数据的成功核验凭证；任务、结果和错误仍不得落盘。
const files=root=>readdirSync(root,{recursive:true}).map(String).filter(file=>!/^outputs[\\/]long-backtest[\\/]validation-cache(?:[\\/]|$)/.test(file)).sort();
async function finish(service,id){const until=Date.now()+30000;let job;do{await new Promise(resolve=>setTimeout(resolve,20));job=service.get(id);}while(job.status==='running'&&Date.now()<until);assert.equal(job.status,'succeeded',job.error);return service.takeResult(id);}

test('池内策略不因未预验收、缺数据或日期越界而禁选，范围信息仅作提示',()=>{
  const good={id:'registered_strategy',canRunBacktest:true,defaultConfig:{},availableRange:{start:input.start,end:input.end}};
  assert.equal(comparisonEligibility(good,input).enabled,true);
  for(const strategy of [{...good,canRunBacktest:false,reason:'缺资金流'},{...good,canSelect:false},{...good,canSelect:false,canRunBacktest:false,defaultConfig:null},{...good,defaultConfig:null},{...good,availableRange:null}])assert.equal(comparisonEligibility(strategy,input).enabled,true);
  assert.equal(comparisonEligibility(good,{...input,start:'2023-01-01'}).enabled,true);
  assert.equal(comparisonEligibility(good,{...input,end:'2026-11-30'}).enabled,true);
  assert.equal(comparisonEligibility(good,{}).enabled,true);
});

test('策略清单不读取静态失败原因、默认参数或预验收标记，不启动执行进程',async t=>{
  const strategy={id:'custom_unchecked',name:'未运行策略'};let launches=0;
  for(const key of ['reason','executionReason','canRunBacktest','defaultConfig'])Object.defineProperty(strategy,key,{enumerable:true,get(){throw Error('不应读取预存字段：'+key);}});
  const service=createLiveComparisonService({projectRoot,getStrategies:()=>[strategy],workerFactory:()=>{launches++;throw Error('不应预先执行');}});t.after(()=>service.close());
  const row=service.spec().strategies.find(row=>row.id===strategy.id);
  assert.deepEqual(row,{id:strategy.id,name:strategy.name,displayName:strategy.name,canSelect:true});assert.equal(launches,0);
});

test('运行异常立即进入本次进度并继续启动下一策略，保留原始错误代码和堆栈',async t=>{
  const workers=[];
  const service=createLiveComparisonService({projectRoot,maxParallel:1,workerFactory:()=>{const worker=new EventEmitter();worker.terminate=async()=>0;workers.push(worker);return worker;}});t.after(()=>service.close());
  const job=service.create({...input,strategyIds:['core_volume_price_trend_v1','kline_assisted_confirmation']});assert.equal(workers.length,1);
  const error=Object.assign(new TypeError('current indicator failed'),{code:'INDICATOR_ERROR'});workers[0].emit('error',error);
  const progress=service.get(job.id);assert.equal(progress.status,'running');assert.equal(progress.progress.processed,1);assert.equal(workers.length,2);
  const failed=progress.progress.strategies[0];assert.equal(failed.exception.code,'INDICATOR_ERROR');assert.equal(failed.exception.name,'TypeError');assert.equal(failed.exception.stack,error.stack);assert.equal(progress.progress.strategies[1].status,'running');
  assert.ok(service.spec().strategies.every(row=>!Object.hasOwn(row,'reason')&&!Object.hasOwn(row,'exception')));
});

test('失败后修复当前输入即可重新成功运行，不记忆上一次失败状态',async t=>{
  const {root,service}=fixture(t),manifestFile=join(root,'outputs/core-backtest/latest-snapshot.json'),manifest=readFileSync(manifestFile),before=files(root);
  rmSync(manifestFile);
  const first=await finish(service,service.create(input).id);assert.equal(first.rows.length,0);assert.equal(first.unavailable[0].exception.code,'ENOENT');assert.match(first.unavailable[0].exception.stack,/readCore/);
  writeFileSync(manifestFile,manifest);
  const second=await finish(service,service.create(input).id);assert.equal(second.rows.length,1);assert.equal(second.unavailable.length,0);assert.deepEqual(files(root),before);
});

test('单条策略的指标计算异常不会阻断其余成功项',()=>{
  // 以下净值是临时合成单元输入，不作真实行情或投资绩效展示。
  const good={status:'succeeded',runId:'synthetic-good',strategy:{id:'synthetic-good',name:'合成单元样例',version:'test'},config:structuredClone(CORE_DEFAULT_CONFIG),initial:{date:'2026-10-30',nav:1,benchmarkNav:1},daily:[{date:'2026-11-02',nav:1.01,benchmarkNav:1.005},{date:'2026-11-03',nav:1.02,benchmarkNav:1.01}],closedPositions:[],signals:[],fills:[],checks:{},provenance:{snapshotId:'unit-only'}};
  good.actualRange={requestedStart:input.start,requestedEnd:input.end};
  const bad=structuredClone(good);bad.strategy.id='synthetic-bad';bad.daily[0].nav=NaN;
  const result=buildLiveComparison([bad,good],input);assert.equal(result.rows.length,1);assert.equal(result.rows[0].strategyId,'synthetic-good');assert.equal(result.unavailable.length,1);assert.equal(result.unavailable[0].exception.code,'COMPARISON_METRICS_FAILED');assert.match(result.unavailable[0].exception.stack,/Error/);
});

test('缺数据或规则的策略可提交，运行后逐条返回错误，未知ID仍拒绝且不写文件',async t=>{
  const {root,service}=fixture(t),before=files(root),spec=service.spec();
  assert.ok(spec.strategies.length>=13);assert.equal(Object.hasOwn(spec.strategies.find(row=>row.id==='capital_follow_v0'),'canRunBacktest'),false);assert.equal(Object.hasOwn(spec.strategies.find(row=>row.id==='capital_follow_v0'),'reason'),false);assert.equal(spec.strategies.find(row=>row.id==='capital_follow_v0').canSelect,true);
  const missing=await finish(service,service.create({...input,strategyIds:['capital_follow_v0']}).id);assert.equal(missing.rows.length,0);assert.equal(missing.unavailable[0].status,'HISTORICAL_CAPITAL_FLOW_REQUIRED');assert.match(missing.unavailable[0].exception.stack,/executeLiveComparisonStrategy/);
  assert.match(missing.unavailable[0].reason,/冻结输入/);
  assert.equal(missing.unavailable[0].error.code,'HISTORICAL_CAPITAL_FLOW_REQUIRED');assert.match(missing.unavailable[0].error.traceback,/live-comparison-execution\.mjs:\d+/);
  const outside=await finish(service,service.create({...input,end:'2026-11-30'}).id);assert.equal(outside.rows.length,0);assert.equal(outside.unavailable[0].status,'DATA_RANGE_MISSING');
  assert.throws(()=>service.create({...input,strategyIds:['unknown']}),/没有策略/);
  assert.deepEqual(files(root),before);
});

test('未预验收的有效策略照常执行，单条缺输入与未实现规则不会中断成功项',async t=>{
  const {root}=fixture(t),before=files(root);
  const service=createLiveComparisonService({projectRoot:root,getExecutionStatus:()=>{throw Error('不能调用预验收');},getStrategies:()=>[
    {id:input.strategyIds[0],name:'未预验收核心策略',canRunBacktest:false,defaultConfig:null},
    {id:'custom_registered_strategy',name:'新登记但尚无适配器的策略'},
  ]});t.after(()=>service.close());
  assert.ok(service.spec().strategies.every(row=>row.canSelect));
  const result=await finish(service,service.create({...input,strategyIds:[input.strategyIds[0],'kline_assisted_confirmation',POOL_STRATEGIES[0].id,'custom_registered_strategy']}).id);
  assert.equal(result.rows.length,2);assert.equal(result.unavailable.length,2);assert.deepEqual(result.executionSummary,{requested:4,succeeded:2,failed:2});
  assert.ok(result.unavailable.some(row=>row.status==='POOL_SNAPSHOT_REQUIRED'));assert.ok(result.unavailable.some(row=>row.status==='STRATEGY_ADAPTER_REQUIRED'));
  assert.deepEqual(files(root),before);
});

test('上市已有三年数据的年度核心入口在工作进程执行，无需逐策略预检标志',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-live-long-'));writeLongSnapshotFixture(root);const before=files(root);
  const service=createLiveComparisonService({projectRoot:root});t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const result=await finish(service,service.create({...input,start:'2023-01-02',end:'2023-01-13'}).id);
  assert.equal(result.unavailable.length,0);assert.equal(result.rows.length,1);assert.equal(result.rows[0].universeId,'all_a');assert.equal(result.rows[0].requestedStart,'2023-01-02');
  assert.ok(result.rows[0].evidence.fills>0);assert.deepEqual(files(root),before);
  assert.equal(result.rows[0].provenance.dataValidation.market,'full');
  assert.equal(result.rows[0].fractionalAllocation.policy,'block');
  assert.equal(result.rows[0].fractionalAllocation.count,0);
  const repeated=await finish(service,service.create({...input,start:'2023-01-02',end:'2023-01-13'}).id);
  assert.equal(repeated.rows[0].provenance.dataValidation.integrity,'cached');assert.equal(repeated.rows[0].provenance.dataValidation.market,'cached');assert.equal(repeated.rows[0].provenance.dataValidation.factors,'cached');
  assert.notEqual(repeated.rows[0].runId,result.rows[0].runId);assert.deepEqual(repeated.rows[0].metrics,result.rows[0].metrics);
  const receipts=readdirSync(join(root,'outputs/long-backtest/validation-cache'),{recursive:true}).map(String).filter(name=>name.endsWith('.gz'));
  assert.equal(receipts.length,3);assert.ok(receipts.every(name=>/(?:^|[\\/])(integrity|market-[a-f0-9]+|factors-[a-f0-9]+)\.json\.gz$/.test(name)));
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

test('上次异常不写回策略或缓存成禁用原因，修复当前输入后同一策略直接重跑成功',async t=>{
  const {root,service}=fixture(t),source=readCoreSnapshot(root),file=join(root,'outputs/core-backtest/snapshots',source.manifest.snapshotId,'data.json');
  const original=readFileSync(file),before=files(root);writeFileSync(file,'{}');
  const failed=await finish(service,service.create(input).id);assert.equal(failed.rows.length,0);assert.ok(failed.unavailable[0].error.traceback);
  writeFileSync(file,original);
  assert.ok(service.spec().strategies.every(row=>row.canSelect&&!Object.hasOwn(row,'reason')));
  const retry=await finish(service,service.create(input).id);assert.equal(retry.rows.length,1);assert.equal(retry.unavailable.length,0);assert.deepEqual(files(root),before);
});

test('三年混合请求保留能运行的年度结果，另一策略缺历史股票池只返回当次异常',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-live-long-errors-'));writeLongSnapshotFixture(root);const before=files(root);
  const service=createLiveComparisonService({projectRoot:root,getStrategies:()=>[{id:'capital_follow_v0',name:'资金策略',reason:'旧的固定失败原因不应读取'}]});
  t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const result=await finish(service,service.create({...input,start:'2023-01-02',end:'2023-01-13',strategyIds:[input.strategyIds[0],'kline_assisted_confirmation','capital_follow_v0']}).id);
  assert.deepEqual(result.executionSummary,{requested:3,succeeded:1,failed:2});assert.equal(result.rows[0].strategyId,input.strategyIds[0]);
  const kline=result.unavailable.find(row=>row.strategyId==='kline_assisted_confirmation');assert.equal(kline.status,'HISTORICAL_UNIVERSE_REQUIRED');assert.match(kline.error.traceback,/resolveLongUniverse/);
  assert.match(kline.reason,/沪深300历史成分/);assert.ok(result.unavailable.every(row=>!row.reason.includes('旧的固定失败原因')));assert.deepEqual(files(root),before);
});

test('新确认入池的工程师成品自动加入目录并能实时重算，无需手工添加策略ID',async t=>{
  const {root}=fixture(t),engineerRoot=mkdtempSync(join(tmpdir(),'mquant-live-engineer-')),database=createQuantEngineerDb({platformRoot:engineerRoot});t.after(()=>{database.close();rmSync(engineerRoot,{recursive:true,force:true,maxRetries:3});});
  const candidate=makeAssembledResult();candidate.strategy_products[0].signal_contract={inputs:candidate.factors.map(factor=>factor.id),outputs:['signal_date','execution_not_before','selected_codes','target_weights','orders_or_intents','risk_flags'],timing:{signalTime:'after_close',fillTime:'next_open'}};
  const analysis=database.saveAnalysis({result:candidate});assert.deepEqual(analysis.productIssues,[]);
  const product=analysis.strategyProducts[0],definition=database.publishStrategyProduct(product.id).strategy;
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
  const next=service.create(input);time=61*60*1000;assert.equal(service.get(next.id).status,'cancelling');
  await new Promise(resolve=>setImmediate(resolve));assert.equal(service.get(next.id).status,'failed');assert.equal(terminated,2);
  time+=11*60*1000;assert.throws(()=>service.get(next.id),/已释放/);
});

test('超过十条策略仍可完整选择，避免原对比的10项限制漏策略',async t=>{
  const {root,status}=fixture(t);
  const strategies=POOL_STRATEGIES.map(spec=>({id:spec.id,name:spec.name,canRunBacktest:true,availableRange:{start:input.start,end:input.end},defaultConfig:poolDefaultConfig(spec,input)}));
  const service=createLiveComparisonService({projectRoot:root,getExecutionStatus:()=>({...status,strategies:[...status.strategies.slice(0,2),...strategies]}),workerFactory:()=>{const worker=new EventEmitter();worker.terminate=async()=>0;return worker;}});t.after(()=>service.close());
  const created=service.create({...input,strategyIds:[...status.strategies.slice(0,2),...strategies].map(row=>row.id)});assert.equal(created.progress.total,2+POOL_STRATEGIES.length);await service.cancel(created.id);
});

test('实时接口拒绝跨域提交，结果禁止HTTP缓存',async t=>{
  const {service}=fixture(t),handle=createLiveComparisonApi({service,readJsonBody:async()=>input,sendJson:(res,body,status=200)=>{res.body=body;res.status=status;}});
  const response={headers:{},setHeader(key,value){this.headers[key]=value;}};
  assert.equal(await handle({method:'GET',headers:{}},response,'/strategy-backtest-api/live-comparisons/spec'),true);assert.equal(response.headers['Cache-Control'],'no-store, private');assert.ok(response.body.strategies.length>2);
  await handle({method:'POST',headers:{origin:'https://other.invalid',host:'localhost'}},response,'/strategy-backtest-api/live-comparisons');assert.equal(response.status,403);
});
