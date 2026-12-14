import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {createResultsDatabase} from '../backtest/results-database.mjs';
import {createResultsApi} from '../backtest/results-api.mjs';
import {calculateBacktestMetrics} from '../backtest/metrics.mjs';
import {createShortBacktestService} from '../backtest/short-service.mjs';
import {buildResultsStrategyPool,compareResultsSelection} from '../backtest/results-selection.mjs';
import {strategySelectionName} from '../assets/strategy-labels.js';

// 仅用于临时数据库中的边界测试，合成稀疏日期不能作为真实行情或策略业绩。
function reportFixture({runId=randomUUID(),strategyId='test_strategy',initialCash=1_000_000}={}){
  const initial={date:'2009-12-30',nav:1,benchmarkNav:1};
  const dates=['2009-12-31','2010-01-04','2010-01-05','2019-12-31','2020-01-02','2020-01-03'];
  const navs=[1.1,.99,1.089,1.1979,.95832,1.054152],benchmarks=[1.05,1.1,1.09,1.2,1.1,1.15];
  const daily=dates.map((date,i)=>({date,nav:navs[i],benchmarkNav:benchmarks[i],equity:initialCash*navs[i],cash:initialCash*navs[i],marketValue:0}));
  const closedPositions=[{id:'test-exit',entryDate:'2009-12-31',exitDate:'2010-01-05',netPnl:-11}];
  const statistics={annualizationDays:252,riskFree:{mode:'constant_annual',annualRate:0}};
  const result=calculateBacktestMetrics({initial,daily,closedPositions},statistics);
  return {...result,status:'succeeded',runId,strategy:{id:strategyId,name:'临时合成测试策略',version:'test-v1',variant:'test-only'},
    initial,daily,config:{strategy:{id:strategyId,version:'test-v1'},period:{start:'2009-01-01',end:'2020-12-31'},account:{initialCash,currency:'CNY'},universe:{id:'test-only'},benchmark:{id:'test-benchmark',returnType:'price'},statistics},
    createdAt:'2026-12-01T01:00:00Z',finishedAt:'2026-12-01T01:01:00Z',
    provenance:{source:'strategy_execution',snapshotId:'a'.repeat(64),executionModel:'synthetic-test-only'},
    checks:{cashLedger:true,portfolioValuation:true,realizedAndOpenPnl:true,nonnegativeCash:true,allSignalsBeforeFills:true}};
}
const jobFor=report=>({runId:report.runId,status:'succeeded',snapshotId:report.provenance.snapshotId,config:report.config,createdAt:report.createdAt,finishedAt:report.finishedAt});
function temporary(t){const root=mkdtempSync(join(tmpdir(),'mquant-results-'));const db=createResultsDatabase({projectRoot:root});t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});return {root,db};}
const closeTo=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-10,`${actual} != ${expected}`);

test('模拟盘行情来源随归档保存，跨来源和不同冻结快照不进入同一拼接组',t=>{
  const {db}=temporary(t),audit=reportFixture(),paper=reportFixture(),other=reportFixture();
  paper.provenance.inputDataSource='paper-daily';other.provenance.inputDataSource='paper-daily';other.provenance.snapshotId='b'.repeat(64);
  assert.throws(()=>db.archive('core',jobFor(paper),paper),/行情来源/);
  const a=db.archive('core',jobFor(audit),audit),p=db.archive('core',{...jobFor(paper),dataSource:'paper-daily'},paper),o=db.archive('core',{...jobFor(other),dataSource:'paper-daily'},other);
  assert.equal(db.detail(p.id).provenance.inputDataSource,'paper-daily');assert.notEqual(db.detail(a.id).comparisonKey,db.detail(p.id).comparisonKey);assert.notEqual(db.detail(p.id).comparisonKey,db.detail(o.id).comparisonKey);
});

test('对比策略池合并全部注册策略与归档；未回测策略保留，选择名称不附指数',()=>{
  const pool=buildResultsStrategyPool([{id:'core',name:'核心策略'},{id:'other',name:'中证500低拥挤反转指数增强策略 v1'},{id:'new',name:'资金跟随策略'}],
    [{id:'core',name:'核心策略重建版',engine:'core',runs:2},{id:'core',name:'核心策略重建版',engine:'annual',runs:1},{id:'validation',name:'独立验证',engine:'short',runs:5}]);
  assert.equal(pool.length,4);assert.equal(pool.find(s=>s.id==='core').runs,3);assert.equal(pool.find(s=>s.id==='other').runs,0);assert.equal(pool.find(s=>s.id==='new').runs,0);
  assert.equal(pool.find(s=>s.id==='other').displayName,'低拥挤反转指数增强策略 v1');assert.equal(pool.find(s=>s.id==='other').name,'中证500低拥挤反转指数增强策略 v1');assert.equal(pool.find(s=>s.id==='validation').category,'validation');
  assert.equal(strategySelectionName('策略（沪深300）'),'策略');assert.equal(strategySelectionName('K线辅助确认策略'),'K线辅助确认策略');
});

test('勾选策略使用最新真实回测；无结果策略明确返回缺失，不伪造指标',t=>{
  const {db}=temporary(t),first=reportFixture(),second=reportFixture();second.finishedAt='2026-12-01T02:00:00Z';
  const older=db.archive('core',jobFor(first),first),latest=db.archive('core',jobFor(second),second);
  const pool=buildResultsStrategyPool([{id:'test_strategy',name:'测试策略'},{id:'pending',name:'未回测策略'}],db.overview().strategies);
  const invoke=input=>compareResultsSelection({database:db,pool,input});
  const result=invoke({strategyIds:['test_strategy','pending'],groupBy:'full'});assert.equal(result.rows.length,1);assert.equal(result.rows[0].id,latest.id);assert.equal(result.unavailable.length,1);assert.equal(result.unavailable[0].strategyId,'pending');assert.equal(result.unavailable[0].metrics,undefined);
  const empty=invoke({strategyIds:['pending'],groupBy:'year'});assert.equal(empty.rows.length,0);assert.equal(empty.unavailable.length,1);
  const specific=invoke({ids:[older.id],strategyIds:['test_strategy'],groupBy:'full'});assert.equal(specific.rows.length,1);assert.equal(specific.rows[0].id,older.id);
  const filtered=invoke({strategyIds:['test_strategy'],startYear:'2021'});assert.equal(filtered.rows.length,0);assert.match(filtered.unavailable[0].reason,/年份筛选/);
  for(const input of [{strategyIds:['unknown']},{strategyIds:['pending','pending']},{ids:[],strategyIds:[]},{strategyIds:['pending'],groupBy:'custom',start:'2020-02-30',end:'2020-03-01'}])assert.throws(()=>invoke(input));
});

test('归档读回保留零碎股模拟口径、笔数和估值差，列表与完整报告一致',t=>{
  const {db}=temporary(t),report=reportFixture();
  const fractionalAllocation={policy:'floor_with_audit',count:1,discardedFractionalQuantity:.4,estimatedValueDifference:17.46};
  report.config.corporateActions={fractionalSharePolicy:fractionalAllocation.policy};
  report.corporateActions={fractionalAllocation};
  report.provenance.fractionalAllocation=fractionalAllocation;
  const {id}=db.archive('core',jobFor(report),report);
  assert.deepEqual(db.list().runs[0].fractionalAllocation,fractionalAllocation);
  assert.deepEqual(db.detail(id).fractionalAllocation,fractionalAllocation);
  assert.deepEqual(db.report(id).corporateActions.fractionalAllocation,fractionalAllocation);
});

test('创建SQLite并持久保存全部21项指标、参数、净值和原报告；关闭重开不丢失',t=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-persistent-'));let db=createResultsDatabase({projectRoot:root});
  try{
    const report=reportFixture(),saved=db.archive('core',jobFor(report),report);assert.equal(saved.added,true);
    const item=db.detail(saved.id);assert.equal(Object.keys(item.metrics).length,21);assert.equal(item.config.account.initialCash,1_000_000);assert.deepEqual(db.report(saved.id),report);
    assert.equal(db.archive('core',jobFor(report),report).added,false);db.close();db=createResultsDatabase({projectRoot:root});assert.equal(db.overview().runs,1);assert.equal(db.list().total,1);
    const sql=new DatabaseSync(db.file,{readOnly:true});try{assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM daily_equity').get().n,7);assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check,'ok');assert.equal(sql.prepare('PRAGMA foreign_key_check').all().length,0);}finally{sql.close();}
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});

test('保存入口只读取指定真实成功任务，重复保存不新增，也不接受客户端伪造报告',t=>{
  const {root,db}=temporary(t),report=reportFixture(),directory=join(root,'outputs/core-backtest/runs',report.runId);
  mkdirSync(directory,{recursive:true});writeFileSync(join(directory,'job.json'),JSON.stringify(jobFor(report)));writeFileSync(join(directory,'result.json'),JSON.stringify(report));
  const saved=db.saveCompleted({engine:'core',runId:report.runId});assert.equal(saved.saved,true);assert.equal(saved.alreadySaved,false);assert.equal(saved.requestedStart,'2009-01-01');assert.equal(saved.requestedEnd,'2020-12-31');
  assert.equal(db.saveCompleted({engine:'core',runId:report.runId}).alreadySaved,true);assert.equal(db.overview().runs,1);assert.deepEqual(db.report(saved.id).daily,report.daily);
  assert.throws(()=>db.saveCompleted({engine:'core',runId:report.runId,report:{metrics:{strategy_return:99}}}));
  writeFileSync(join(directory,'job.json'),JSON.stringify({...jobFor(report),status:'running'}));assert.throws(()=>db.saveCompleted({engine:'core',runId:report.runId}),/成功完成/);
  assert.throws(()=>db.saveCompleted({engine:'core',runId:'../../secret'}));
});

test('同区间对比逐日核对日期；选用匹配区间的历史记录，不误取最新不同区间',t=>{
  const {db}=temporary(t),reference=reportFixture(),matching=reportFixture({strategyId:'other_strategy'});
  const a=db.archive('core',jobFor(reference),reference),b=db.archive('core',jobFor(matching),matching);
  const newer=reportFixture({strategyId:'other_strategy'});newer.config.period.start='2008-01-01';newer.finishedAt='2026-12-01T04:00:00Z';db.archive('core',jobFor(newer),newer);
  const interior=reportFixture({strategyId:'calendar_mismatch'});interior.daily[2].date='2010-01-06';
  const recalculated=calculateBacktestMetrics({initial:interior.initial,daily:interior.daily,closedPositions:interior.closedPositions},interior.statistics);
  for(const key of ['metrics','metricAvailability','series','periods'])interior[key]=recalculated[key];
  const c=db.archive('core',jobFor(interior),interior);
  const pool=buildResultsStrategyPool([{id:'test_strategy',name:'参照策略'},{id:'other_strategy',name:'其他策略'},{id:'calendar_mismatch',name:'日期不同策略'}],db.overview().strategies);
  assert.equal(db.findSamePeriod({referenceId:a.id,strategyId:'other_strategy'}).id,b.id);
  assert.equal(db.findSamePeriod({referenceId:a.id,strategyId:'calendar_mismatch'}),null);
  const result=compareResultsSelection({database:db,pool,input:{referenceId:a.id,ids:[a.id,c.id],strategyIds:['other_strategy'],groupBy:'same_period'}});
  assert.equal(result.groupBy,'same_period');assert.equal(result.rows.length,2);assert.deepEqual(new Set(result.rows.map(r=>r.id)),new Set([a.id,b.id]));assert.equal(result.unavailable[0].status,'period_mismatch');
  assert.equal(result.reference.signature,db.periodIdentity(a.id).signature);assert.equal(db.periodIdentity(a.id).signature,db.periodIdentity(b.id).signature);assert.notEqual(db.periodIdentity(a.id).signature,db.periodIdentity(c.id).signature);
  assert.throws(()=>compareResultsSelection({database:db,pool,input:{strategyIds:['test_strategy'],groupBy:'same_period'}}),/参照回测/);
});

test('年度和年代收益使用前一交易日基点；跨年回撤重新计峰，不相加收益',t=>{
  const {db}=temporary(t),report=reportFixture(),{id}=db.archive('annual',jobFor(report),report);
  const yearly=db.compare({ids:[id],groupBy:'year'}).rows;
  assert.deepEqual(yearly.map(p=>p.period),['2009','2010','2019','2020']);
  closeTo(yearly[1].metrics.strategy_return,1.089/1.1-1);closeTo(yearly[1].metrics.max_drawdown,.1);assert.equal(yearly[1].baseDate,'2009-12-31');
  closeTo(yearly.at(-1).metrics.strategy_return,1.054152/1.1979-1);closeTo(yearly.at(-1).metrics.max_drawdown,.2);
  const decades=db.compare({ids:[id],groupBy:'decade'}).rows;assert.deepEqual(decades.map(r=>r.period),['2000年代','2010年代','2020年代']);
  closeTo(decades[1].metrics.strategy_return,1.1979/1.1-1);assert.equal(decades[1].baseDate,'2009-12-31');
  assert.ok(yearly.every(r=>r.metrics.max_drawdown>=0));assert.equal(yearly[1].metrics.trade_win_rate,0);assert.equal(yearly.at(-1).metrics.trade_win_rate,null);
});

test('每次操作后释放SQLite文件句柄，Windows临时目录可在实例存活时清理',()=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-unlocked-')),db=createResultsDatabase({projectRoot:root});
  try{const report=reportFixture();db.archive('core',jobFor(report),report);assert.equal(db.overview().runs,1);rmSync(root,{recursive:true,force:true});}
  finally{db.close();}
});

test('自定义区间保留前一基点；未覆盖日期不补零，部分覆盖有提示',t=>{
  const {db}=temporary(t),report=reportFixture(),{id}=db.archive('core',jobFor(report),report);
  const sliced=db.compare({ids:[id],groupBy:'custom',start:'2010-01-05',end:'2010-01-05'});
  assert.equal(sliced.rows.length,1);assert.equal(sliced.rows[0].baseDate,'2010-01-04');closeTo(sliced.rows[0].metrics.strategy_return,.1);
  const empty=db.compare({ids:[id],groupBy:'custom',start:'2021-01-01',end:'2022-01-01'});assert.equal(empty.rows.length,0);assert.match(empty.warnings.join(''),/没有记录/);
  const partial=db.compare({ids:[id],groupBy:'custom',start:'2008-01-01',end:'2021-12-31'});assert.equal(partial.rows[0].partial,true);assert.match(partial.warnings.join(''),/部分区间/);
});

test('未成功、核验失败、错配快照、缺指标、伪造指标及状态均拒绝入库',t=>{
  const {db}=temporary(t);
  for(const mutate of [r=>r.status='failed',r=>r.checks.cashLedger=false,r=>r.provenance.source='user_import',r=>r.metrics.strategy_return+=.1,r=>delete r.metrics.sharpe,r=>r.metrics.sharpe=Infinity,r=>r.metricAvailability.max_drawdown.status='unavailable',r=>r.metrics.max_drawdown_interval.end='2020-01-03']){
    const report=reportFixture();mutate(report);assert.throws(()=>db.archive('core',jobFor(report),report));
  }
  const report=reportFixture();assert.throws(()=>db.archive('core',{...jobFor(report),status:'running'},report));assert.throws(()=>db.archive('core',{...jobFor(report),snapshotId:'b'.repeat(64)},report));assert.equal(db.overview().runs,0);
  assert.throws(()=>db.archive('core',{...jobFor(report),config:{...report.config,account:{initialCash:123}}},report),/参数与提交任务不一致/);
});

test('归档不可覆盖，策略与年份筛选、分页和参数差异可追溯',t=>{
  const {db}=temporary(t),report=reportFixture(),{id}=db.archive('core',jobFor(report),report);
  const other=reportFixture({initialCash:500000});const second=db.archive('core',jobFor(other),other);
  const validation=reportFixture({strategyId:'validation_test'});db.archive('short',jobFor(validation),validation);
  assert.equal(db.list({engine:'project'}).total,2);assert.equal(db.list({engine:'short'}).total,1);assert.equal(db.list({startYear:'2021'}).total,0);assert.equal(db.list({endYear:'2008'}).total,0);
  assert.equal(db.list({strategyId:'test_strategy',limit:1,offset:1}).runs.length,1);
  const compared=db.compare({ids:[id,second.id],groupBy:'full'});assert.equal(compared.rows.length,2);assert.match(compared.warnings.join(''),/存在差异/);
  const changed=structuredClone(report);changed.strategy.name='试图覆盖';assert.throws(()=>db.archive('core',jobFor(changed),changed),/拒绝覆盖/);assert.equal(db.detail(id).strategyName,report.strategy.name);
  for(const input of [{limit:101},{offset:-1},{engine:'invalid'},{startYear:'2021',endYear:'2020'}])assert.throws(()=>db.list(input));
  for(const input of [null,{ids:[]},{ids:[id,id]},{ids:[id],groupBy:'custom',start:'2020-02-30',end:'2020-03-01'}])assert.throws(()=>db.compare(input));
});

test('旧报告同步可重复执行；失败、取消和中断任务不成为业绩',t=>{
  const {root,db}=temporary(t),report=reportFixture(),job=jobFor(report);
  const folder=join(root,'outputs/core-backtest/runs',job.runId);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'job.json'),JSON.stringify(job));writeFileSync(join(folder,'result.json'),JSON.stringify(report));
  for(const status of ['failed','cancelled','interrupted','running']){const id=randomUUID(),path=join(root,'outputs/core-backtest/runs',id);mkdirSync(path,{recursive:true});writeFileSync(join(path,'job.json'),JSON.stringify({...job,runId:id,status}));}
  const invalid=reportFixture(),path=join(root,'outputs/core-backtest/runs',invalid.runId);mkdirSync(path,{recursive:true});writeFileSync(join(path,'job.json'),JSON.stringify(jobFor(invalid)));writeFileSync(join(path,'result.json'),'{}');
  const first=db.sync();assert.equal(first.added,1);assert.equal(first.skipped,4);assert.equal(first.rejected,1);
  assert.equal(db.sync().added,0);assert.equal(db.sync().existing,1);assert.equal(db.overview().runs,1);
});

test('数据库API支持查询、详情、分期对比和完整报告；拒绝跨源写入与非法ID',async t=>{
  const {db}=temporary(t),report=reportFixture(),{id}=db.archive('core',jobFor(report),report);
  const sendJson=(res,data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
  const handler=createResultsApi({database:db,sendJson,getStrategies:()=>[{id:report.strategy.id,name:report.strategy.name},{id:'pending',name:'另一未回测策略'}],readJsonBody:async req=>{let value='';for await(const chunk of req)value+=chunk;return JSON.parse(value||'{}');}});
  const server=createServer(async(req,res)=>{if(!await handler(req,res,new URL(req.url,'http://localhost').pathname))sendJson(res,{},404);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/database';
    const overview=await(await fetch(base)).json();assert.equal(overview.runs,1);assert.equal(overview.metrics.length,21);assert.equal(overview.strategyPool.length,2);assert.equal(overview.strategyPool.find(s=>s.id==='pending').runs,0);
    assert.equal((await(await fetch(base+'/runs?engine=project&startYear=2021')).json()).total,0);
    assert.equal((await(await fetch(base+'/runs/'+encodeURIComponent(id))).json()).strategyId,report.strategy.id);
    assert.deepEqual(await(await fetch(base+'/runs/'+encodeURIComponent(id)+'/report')).json(),report);
    const compared=await fetch(base+'/compare',{method:'POST',body:JSON.stringify({ids:[id],groupBy:'decade'})});assert.equal(compared.status,200);assert.equal((await compared.json()).rows.length,3);
    const missing=await fetch(base+'/compare',{method:'POST',body:JSON.stringify({strategyIds:['pending'],groupBy:'year'})});assert.equal(missing.status,200);const empty=await missing.json();assert.equal(empty.rows.length,0);assert.equal(empty.unavailable[0].strategyId,'pending');
    const same=await fetch(base+'/compare',{method:'POST',body:JSON.stringify({ids:[id],groupBy:'same_period',referenceId:id})});assert.equal(same.status,200);assert.equal((await same.json()).reference.referenceId,id);
    const folder=join(db.file,'../../..','outputs/core-backtest/runs',report.runId);mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'job.json'),JSON.stringify(jobFor(report)));writeFileSync(join(folder,'result.json'),JSON.stringify(report));
    const saved=await fetch(base+'/save',{method:'POST',body:JSON.stringify({engine:'core',runId:report.runId})});assert.equal(saved.status,200);assert.equal((await saved.json()).alreadySaved,true);
    assert.equal((await fetch(base+'/save',{method:'POST',headers:{Origin:'https://outside.invalid'},body:'{}'})).status,403);
    assert.equal((await fetch(base+'/sync',{method:'POST',headers:{Origin:'https://outside.invalid'}})).status,403);
    assert.equal((await fetch(base+'/runs/..%2F..%2Fsecret')).status,400);
    assert.equal((await fetch(base+'/compare',{method:'POST',body:'null'})).status,400);
    assert.equal((await fetch(base+'/runs?limit=0')).status,400);
    assert.equal((await fetch(base+'/unknown')).status,404);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('真实短区间执行完成后通过完成回调自动入库，不依赖手动同步',async t=>{
  const {root,db}=temporary(t),project=resolve(process.env.MQUANT_TEST_DATA_ROOT||resolve(import.meta.dirname,'../../..'));
  const manifest=JSON.parse(readFileSync(join(project,'outputs/short-backtest/latest-snapshot.json'),'utf8'));
  const snapshot=readFileSync(join(project,'outputs/short-backtest/snapshots',manifest.snapshotId,'data.json'));
  const target=join(root,'outputs/short-backtest/snapshots',manifest.snapshotId);mkdirSync(target,{recursive:true});writeFileSync(join(target,'data.json'),snapshot);writeFileSync(join(root,'outputs/short-backtest/latest-snapshot.json'),JSON.stringify(manifest));
  const service=createShortBacktestService({projectRoot:root,onCompleted:(job,report)=>({status:'saved',...db.archive('short',job,report)})});
  const job=service.create({});const deadline=Date.now()+15000;let state;
  do{await new Promise(resolve=>setTimeout(resolve,30));state=service.get(job.runId);}while(['running','queued'].includes(state.status)&&Date.now()<deadline);
  assert.equal(state.status,'succeeded',state.error);assert.equal(state.database.status,'saved');assert.equal(db.overview().runs,1);assert.equal(db.detail('short:'+job.runId).validationOnly,true);
});
