import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createQuantEngineerDb} from '../quant-engineer-db.mjs';
import {runPythonBacktest} from '../backtest/python-engine.mjs';
import {createPythonSession} from '../backtest/python-runtime/session.mjs';
import {createPythonBacktestService} from '../backtest/python-service.mjs';
import {createBacktestRunCoordinator} from '../backtest/run-coordinator.mjs';
import {pythonBundle,publishedPythonStrategy} from '../backtest/python-contract.mjs';
import {validatePythonSnapshot} from '../backtest/python-data.mjs';
import {createResultsDatabase} from '../backtest/results-database.mjs';
import {createStrategyBacktestService} from '../backtest/service.mjs';
import {createLiveComparisonService} from '../backtest/live-comparison-service.mjs';
import {writeLongSnapshotFixture} from './fixtures/long-snapshot-fixture.mjs';
import {createServer} from 'node:http';
import {NL,pythonSnapshot,pythonInput,pythonProduct,unequalCode,writePythonSnapshot} from './fixtures/python-strategy-fixture.mjs';
const trusted=options=>createPythonSession({...options,mode:'trusted-process',allowTrustedProcess:true});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function done(service,id){const until=Date.now()+12000;let job;do{await pause(20);job=service.get(id);}while(['queued','running','cancelling'].includes(job.status)&&Date.now()<until);return job;}
async function run(code,options={}){const definition=pythonProduct(code,options.id||'brand_new_no_adapter'),snapshot=options.snapshot||pythonSnapshot();return runPythonBacktest({definition,input:pythonInput,identity:{runId:'python-unit'},runtimeFactory:trusted,openDataset:async(root,config)=>({...await validatePythonSnapshot(snapshot,config),snapshotId:'fixture-sha',close(){}}),...options});}
function published(t,code=unequalCode){const root=mkdtempSync(join(tmpdir(),'mquant-python-')),db=createQuantEngineerDb({platformRoot:root});t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});const saved=db.saveAnalysis({result:{meta:{mode:'test_only'},strategy_products:[pythonProduct(code)]}});assert.equal(saved.strategyProducts.length,1,JSON.stringify(saved.productIssues));const strategy=db.publishStrategyProduct(saved.strategyProducts[0].id).strategy;writePythonSnapshot(root);return {root,db,strategy};}

test('全新策略ID真实执行Python，不等权持仓、日志及账户账本来自源码',async()=>{
  const report=await run(unequalCode);assert.equal(report.adapterCallbacks,5);assert.equal(report.fills.length,2);assert.ok(report.fills.every(row=>row.date==='2026-11-03'&&row.date>row.signalDate));
  const values=report.daily.at(-1).holdings.map(row=>row.marketValue).sort((a,b)=>a-b);assert.ok(values[1]>values[0]*2);assert.ok(report.fees.accountingFees>0);assert.equal(report.checks.cashLedger,true);
  assert.equal(report.events.filter(row=>row.type==='strategy_log'&&row.message.startsWith('已执行')).length,5);assert.equal(report.provenance.python.sourceSha256,pythonBundle(pythonProduct(unequalCode)).sourceSha256);
  const other=await run(['from mquant_api import order','def handle_data(context, data):','    if context.session_date == "2026-11-02": order("sh.600000", 100)'].join(NL),{id:'another_unregistered_id'});
  assert.equal(other.fills.length,1);assert.equal(other.fills[0].quantity,100);assert.notDeepEqual(other.daily,report.daily);
});

test('增量小额卖出不会变清仓；重复目标去重、单独撤单及T+1生效',async()=>{
  const code=[
    'from mquant_api import *','def handle_data(context, data):','    s="sh.600000"',
    '    if context.session_date=="2026-11-02":','        first=order_target(s,100)','        same=order_target(s,100)','        assert first["order_id"]==same["order_id"]','        extra=order("sz.000001",100)','        assert cancel_order(extra["order_id"])["cancelled"]',
    '    if context.session_date=="2026-11-03":','        assert context.portfolio.positions[s].sellable==0','        assert order(s,-50)["code"]=="ORDER_QUANTITY_INVALID"','        assert order(s,-200)["code"]=="SHORT_SELLING_UNSUPPORTED"','        assert order_target(s,50)["code"]=="ORDER_QUANTITY_INVALID"',
    '    if context.session_date=="2026-11-04":','        assert context.portfolio.positions[s].sellable==100','        order_target(s,0)',
  ].join(NL);
  const report=await run(code);assert.deepEqual(report.fills.map(row=>[row.side,row.quantity,row.date]),[['buy',100,'2026-11-03'],['sell',100,'2026-11-05']]);assert.equal(report.orders.find(row=>row.code==='000001').status,'cancelled');assert.equal(report.finalAccount.marketValue,0);
});

test('未来行情变化不改变过去信号与成交，未来请求明确抛错',async()=>{
  const a=await run(unequalCode),snapshot=pythonSnapshot();for(const stock of Object.values(snapshot.stocks)){const bar=stock.bars.at(-1);bar.high=100;bar.close=50;}const b=await run(unequalCode,{snapshot});assert.deepEqual(a.signals,b.signals);assert.deepEqual(a.fills,b.fills);
  await assert.rejects(run(['from mquant_api import get_history','def handle_data(context,data):','    get_history("sh.600000",["close"],1,end="2026-11-06")'].join(NL)),error=>error.code==='FUTURE_DATA'&&error.traceback.includes('chosen_strategy.py'));
  await run(['from mquant_api import get_history','def handle_data(c,d):','    if c.session_date=="2026-11-02":','        rows=get_history("sh.600000",["close"],2,end="2026-11-02T10:00:00+08:00")','        assert rows[0]["datetime"].startswith("2026-10-29")','        assert rows[1]["datetime"].startswith("2026-10-30")'].join(NL));
});

test('语法、缺依赖、运行异常和未实现API保留真实源码文件及行号',async()=>{
  for(const [lines,errorCode,match]of [
    [['def handle_data(:'],'STRATEGY_SYNTAX_ERROR','line 1'],
    [['import mquant_missing_package_xyz','def handle_data(c,d): pass'],'DEPENDENCY_UNAVAILABLE','chosen_strategy.py'],
    [['def handle_data(c,d):','    raise ValueError("真实异常")'],'STRATEGY_RUNTIME_ERROR','line 2'],
    [['from mquant_api import get_fundamentals','def handle_data(c,d): get_fundamentals(["sh.600000"],["pe"])'],'CAPABILITY_UNAVAILABLE','chosen_strategy.py'],
    [['def on_trade(c,t): pass','def handle_data(c,d): pass'],'CAPABILITY_UNAVAILABLE','on_trade'],
  ])await assert.rejects(run(lines.join(NL)),error=>error.code===errorCode&&error.traceback.includes(match));
});

test('源码依赖版本被锁定；不允许普通请求降级为非隔离进程',async()=>{
  assert.throws(()=>createPythonSession({runId:'denied',mode:'trusted-process'}),error=>error.code==='PYTHON_ISOLATION_REQUIRED');
  const bundle=pythonBundle(pythonProduct('def handle_data(c,d): pass'));bundle.requirements={packages:[{name:'mquant_missing_package_xyz',version:'1.0'}]};const session=trusted({runId:'missing-dep'});try{await assert.rejects(session.call('load',{runId:'missing-dep',bundle}),error=>error.code==='DEPENDENCY_UNAVAILABLE');}finally{await session.stop();}
  const noDocker=createPythonSession({runId:'no-docker',docker:'mquant-nonexistent-docker-command'});try{await assert.rejects(noDocker.call('load',{}),error=>error.code==='PYTHON_RUNTIME_UNAVAILABLE');}finally{await noDocker.stop();}
});

test('死循环超时终止Python进程，确认退出后才返回',async()=>{
  const session=trusted({runId:'loop',timeoutMs:2000}),bundle=pythonBundle(pythonProduct(['def handle_data(c,d):','    while True: pass'].join(NL)));
  await session.call('load',{runId:'loop',bundle});await assert.rejects(session.call('bar',{context:{},data:{}}),error=>error.code==='RESOURCE_LIMIT_EXCEEDED');await session.stop();assert.equal(session.closed,true);assert.throws(()=>process.kill(session.pid,0));
});

test('工程师Python成品发布→真实Worker执行→结果归档，定义与源码防篡改',async t=>{
  const {root,db,strategy}=published(t);const results=createResultsDatabase({projectRoot:root});t.after(()=>results.close());
  assert.equal(db.listPoolStrategies().length,1);assert.equal(publishedPythonStrategy(strategy).kind,'python_strategy');const tampered=structuredClone(strategy);tampered.strategyDefinition.implementation.code+=NL+'# changed';assert.throws(()=>publishedPythonStrategy(tampered),error=>error.code==='STRATEGY_SNAPSHOT_CHANGED');
  const service=createPythonBacktestService({projectRoot:root,getDefinitions:()=>db.listPoolStrategies(),sessionFactory:trusted,onCompleted:(job,report)=>results.archive('core',job,report)});
  const job=service.create({...pythonInput,strategy:{id:strategy.id}}),finished=await done(service,job.runId);assert.equal(finished.status,'succeeded',JSON.stringify(finished.exception||finished.error));
  const report=service.result(job.runId);assert.equal(report.strategy.id,strategy.id);assert.equal(report.fills.length,2);assert.equal(finished.database.id,'core:'+job.runId);assert.equal(service.summary(job.runId).counts.fills,2);
  const frozen=JSON.parse(readFileSync(join(root,'outputs/core-backtest/runs',job.runId,'strategy-snapshot.json')));assert.deepEqual(frozen,strategy);
});

test('开始新任务先杀死旧Python及Worker，再运行新源码',async t=>{
  const {root,db,strategy}=published(t,['def handle_data(c,d):','    while True: pass'].join(NL));const sessions=[];
  const service=createPythonBacktestService({projectRoot:root,getDefinitions:()=>db.listPoolStrategies(),sessionFactory:options=>{const session=trusted(options);sessions.push(session);return session;}});
  const coordinator=createBacktestRunCoordinator(),start=()=>coordinator.start({create:()=>service.create({...pythonInput,strategy:{id:strategy.id}}),get:service.get,cancel:service.cancel});
  const first=await start();for(let i=0;i<100&&!sessions.length;i++)await pause(20);assert.equal(sessions.length,1);const oldPid=sessions[0].pid;await pause(100);
  const second=await start();assert.equal(service.get(first.runId).status,'cancelled');assert.equal(service.get(first.runId).errorCode,'BACKTEST_REPLACED');assert.equal(sessions[0].closed,true);assert.throws(()=>process.kill(oldPid,0));
  await service.cancel(second.runId);assert.equal(service.get(second.runId).status,'cancelled');assert.equal(existsSync(join(root,'outputs/core-backtest/runs',first.runId,'result.json')),false);
});

test('真实HTTP按入池ID校验、预检、执行和查询；不接收客户端源码或隔离降级参数',async t=>{
  const {root,db,strategy}=published(t);
  const handler=createStrategyBacktestService({projectRoot:root,getDefinitions:()=>db.listPoolStrategies(),getLiveStrategies:()=>[],pythonSessionFactory:trusted,sendJson:(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));},readJsonBody:async req=>{let body='';for await(const part of req)body+=part;return JSON.parse(body||'{}');}});
  const server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const base='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/';
  const request=async(route,input,headers={})=>{const response=await fetch(base+route,input?{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(input)}:{});return {status:response.status,data:await response.json()};};
  const config={...pythonInput,strategy:{id:strategy.id}};
  assert.equal((await request('validate-config',config)).status,200);
  assert.equal((await request('preflight',{strategyId:strategy.id,start:pythonInput.period.start,end:pythonInput.period.end,universeId:'all_a'})).data.requiresRuntimeAudit,true);
  const listed=await request('strategies');assert.ok(listed.data.strategies.find(row=>row.id===strategy.id).implementation.includes('python-engine'));
  const key={'X-Backtest-Request-Id':'same-http-request'};
  const created=await request('runs',config,key);assert.equal(created.status,202,JSON.stringify(created.data));const id=created.data.runId;
  const retried=await request('runs',config,key);assert.equal(retried.data.runId,id);assert.notEqual(retried.data.status,'cancelled');
  const conflict=await request('runs',{...config,account:{initialCash:200000}},key);assert.equal(conflict.status,409);assert.equal(conflict.data.code,'REQUEST_ID_CONFLICT');
  let job;for(let i=0;i<400;i++){job=(await request('runs/'+id)).data;if(!['queued','running'].includes(job.status))break;await pause(20);}assert.equal(job.status,'succeeded',JSON.stringify(job));
  assert.equal((await request('runs/'+id+'/result')).data.fills.length,2);assert.equal((await request('runs/'+id+'/summary')).data.counts.fills,2);
  const invalid=await request('runs',{...config,mode:'trusted-process',implementation:{code:'other'}});assert.equal(invalid.status,400);
});

test('空合格股票池允许持有现金，缺字段与预热不足报本次真实错误',async()=>{
  const snapshot=pythonSnapshot();for(const stock of Object.values(snapshot.stocks))for(const bar of stock.bars)bar.isST='1';
  const cash=await run(['def handle_data(c,d):','    assert len(d)==0'].join(NL),{snapshot});assert.equal(cash.fills.length,0);assert.equal(cash.finalAccount.equity,100000);
  for(const [field,count,code]of [['missing_field',1,'FIELD_UNAVAILABLE'],['close',100,'INSUFFICIENT_WARMUP']]){
    const source=['from mquant_api import get_history','def handle_data(c,d):','    get_history("sh.600000",["'+field+'"],'+count+')'].join(NL);
    await assert.rejects(run(source),error=>error.code===code&&error.traceback.includes('chosen_strategy.py'));
  }
});

test('模块初始化不能下单，平台账户与当前行情只读',async()=>{
  const initializing=['from mquant_api import order','def initialize(c): order("sh.600000",100)','def handle_data(c,d): pass'].join(NL);
  await assert.rejects(run(initializing),error=>error.code==='CALLBACK_CONTEXT_INVALID');
  await assert.rejects(run(['def handle_data(c,d):','    c.portfolio.cash=999999'].join(NL)),error=>error.name==='AttributeError');
  await assert.rejects(run(['def handle_data(c,d):','    d["sh.600000"].close=0'].join(NL)),error=>error.name==='AttributeError');
});

test('年度SQLite日线按需取数，不依赖固定因子快照，保持原始委托和费用',async t=>{
  const {root,db,strategy}=published(t,['from mquant_api import order, get_history','def handle_data(c,d):','    rows=get_history("sh.600000",["close"],2)','    if c.session_date=="2023-01-02": order("sh.600000",200)'].join(NL));
  writeLongSnapshotFixture(root);
  const service=createPythonBacktestService({projectRoot:root,getDefinitions:()=>db.listPoolStrategies(),sessionFactory:trusted});
  const job=service.create({...pythonInput,strategy:{id:strategy.id},period:{start:'2023-01-01',end:'2023-01-06',endPolicy:'explicit'}}),finished=await done(service,job.runId);assert.equal(finished.status,'succeeded',JSON.stringify(finished.exception||finished.error));
  const report=service.result(job.runId);assert.equal(report.fills[0].quantity,200);assert.equal(report.fills[0].date,'2023-01-03');assert.equal(report.dataAudit.validation.factors,'computed');assert.equal(report.config.period.start,'2023-01-01');
});

test('Python策略参与实时对比；每次重新执行且不落盘保存结果',async t=>{
  const {root,db,strategy}=published(t,unequalCode);
  const next=db.saveAnalysis({result:{meta:{mode:'test_only'},strategy_products:[pythonProduct(['from mquant_api import order','def handle_data(c,d):','    if c.session_date=="2026-11-02": order("sh.600000",100)'].join(NL),'different_source_id')]}});
  const second=db.publishStrategyProduct(next.strategyProducts[0].id).strategy;
  const service=createLiveComparisonService({projectRoot:root,getDefinitions:()=>db.listPoolStrategies(),pythonSessionFactory:trusted});t.after(()=>service.close());
  const input={strategyIds:[strategy.id,second.id],start:'2026-11-02',end:'2026-11-06',initialCash:100000,groupBy:'full'};
  for(let round=0;round<2;round++){const created=service.create(input);let job;for(let i=0;i<400;i++){await pause(20);job=service.get(created.id);if(['succeeded','failed'].includes(job.status))break;}assert.equal(job.status,'succeeded',JSON.stringify(job));const result=service.takeResult(created.id);assert.equal(result.executionSummary.succeeded,2,JSON.stringify(result.unavailable));assert.equal(result.persisted,false);assert.equal(existsSync(join(root,'outputs/core-backtest/runs')),false);}
});

test('Python停止失败时保留活动任务，重试确认退出前不能新建任务',async t=>{
  const {root,db,strategy}=published(t,['def handle_data(c,d):','    while True: pass'].join(NL));let session,realStop,rejectStop=true;
  const service=createPythonBacktestService({projectRoot:root,getDefinitions:()=>db.listPoolStrategies(),sessionFactory:options=>{session=trusted(options);realStop=session.stop;session.stop=()=>rejectStop?Promise.reject(Object.assign(Error('模拟进程终止失败'),{code:'PYTHON_STOP_FAILED'})):realStop();return session;}});
  t.after(async()=>{if(realStop)await realStop();});
  const job=service.create({...pythonInput,strategy:{id:strategy.id}});for(let i=0;i<100&&!session;i++)await pause(20);assert.ok(session);
  await assert.rejects(service.cancel(job.runId),error=>error.code==='PYTHON_STOP_FAILED');assert.equal(service.get(job.runId).status,'cancelling');assert.equal(service.activeRunId(),job.runId);assert.throws(()=>service.create({...pythonInput,strategy:{id:strategy.id}}),error=>error.code==='PROJECT_RUN_BUSY');
  rejectStop=false;await service.cancel(job.runId);assert.equal(session.closed,true);assert.equal(service.get(job.runId).status,'cancelled');assert.equal(service.activeRunId(),null);
});

test('正式隔离环境不可用时任务明确失败，不降级也不发布收益',async t=>{
  const {root,db,strategy}=published(t);const service=createPythonBacktestService({projectRoot:root,getDefinitions:()=>db.listPoolStrategies(),sessionFactory:options=>createPythonSession({...options,docker:'mquant-nonexistent-docker-command'})});
  const job=service.create({...pythonInput,strategy:{id:strategy.id}}),finished=await done(service,job.runId);assert.equal(finished.status,'failed');assert.equal(finished.exception.code,'PYTHON_RUNTIME_UNAVAILABLE');assert.throws(()=>service.result(job.runId));assert.equal(existsSync(join(root,'outputs/core-backtest/runs',job.runId,'result.json')),false);
});

test('取消Python实时对比也终止真实子进程，不能留下孤儿或收益文件',async t=>{
  const {root,db,strategy}=published(t,['def handle_data(c,d):','    while True: pass'].join(NL)),sessions=[];
  const service=createLiveComparisonService({projectRoot:root,getDefinitions:()=>db.listPoolStrategies(),pythonSessionFactory:options=>{const session=trusted(options);sessions.push(session);return session;}});t.after(()=>service.close());
  const job=service.create({strategyIds:[strategy.id],start:'2026-11-02',end:'2026-11-06',initialCash:100000,groupBy:'full'});for(let i=0;i<100&&!sessions.length;i++)await pause(20);assert.equal(sessions.length,1);
  await service.cancel(job.id,{reason:'开始新回测',code:'BACKTEST_REPLACED'});assert.equal(service.get(job.id).status,'cancelled');assert.equal(sessions[0].closed,true);assert.throws(()=>process.kill(sessions[0].pid,0));assert.throws(()=>service.takeResult(job.id));assert.equal(existsSync(join(root,'outputs/core-backtest/runs')),false);
});

test('Python strategies see only verified versions available at decision time and record their use',async t=>{
  const {createHash,randomUUID}=await import('node:crypto');
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'python-finance-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const code='600000',dir=join(root,'outputs/live-market-data/financial-reports',code);
  function version(day,value){
    const version=randomUUID(),collectedAt=day+'T12:00:00+08:00';
    const raw=JSON.stringify({version,collectedAt,code,records:[{date:'2026-09-30',notice:'2026-10-30',metrics:{'累计营收':value,'基本每股收益':null}}]});
    mkdirSync(join(dir,version),{recursive:true});
    writeFileSync(join(dir,version,'verified.json'),raw);
    return {code,version,collectedAt,dataHash:createHash('sha256').update(raw).digest('hex')};
  }
  const older=version('2026-11-02','0'),published=version('2026-11-04','102.50');
  writeFileSync(join(dir,'state.json'),JSON.stringify({published,history:[older]}));
  const script=['from mquant_api import get_fundamentals','def handle_data(c,d):',
    '    row=get_fundamentals(["sh.600000"],["revenue"])[0]',
    '    assert row["values"]["revenue"]==(0 if c.session_date<"2026-11-04" else 102.5)',
    '    assert row["security"]=="sh.600000" and row["reportPeriod"]=="2026-09-30"'];
  const report=await run(script.join(NL),{projectRoot:root});
  assert.deepEqual(report.provenance.financialVersions.map(v=>v.version),[older.version,published.version]);
  for(const [query,error] of [['["eps"]','FIELD_UNAVAILABLE'],['["revenue"],as_of="2026-11-06"','FUTURE_DATA'],['["revenue"],as_of="2026-10-30"','DATASET_UNAVAILABLE']]){
    await assert.rejects(run([...script.slice(0,2),'    get_fundamentals(["sh.600000"],'+query+')'].join(NL),{projectRoot:root}),{code:error});
  }
});
