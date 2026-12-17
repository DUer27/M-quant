// 只由 verify_engineer_three_year.py 放入空白临时项目。禁止在已有正式数据库的项目运行。
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, readdirSync as readDir} from 'node:fs';
import {createServer} from 'node:http';
import {join, basename} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createGeneratorFixture} from './platform/quant-factor-platform/tests/fixtures/quant-engineer-generator-fixture.mjs';
import {pythonProduct} from './platform/quant-factor-platform/tests/fixtures/python-strategy-fixture.mjs';
import {writeLongSnapshotFixture} from './platform/quant-factor-platform/tests/fixtures/long-snapshot-fixture.mjs';
import {createQuantEngineerDb} from './platform/quant-factor-platform/quant-engineer-db.mjs';
import {createQuantEngineerPoolApi} from './platform/quant-factor-platform/quant-engineer-pool-api.mjs';
import {createStrategyBacktestService} from './platform/quant-factor-platform/backtest/service.mjs';
import {createPythonSession} from './platform/quant-factor-platform/backtest/python-runtime/session.mjs';
import {publishedPythonStrategy} from './platform/quant-factor-platform/backtest/python-contract.mjs';
import {createBrowserProbe} from './probe-ui.mjs';

const root = process.cwd();
assert.match(basename(root), /^mq-e-/);
const runtime = join(root, 'synthetic-project');
assert(!existsSync(runtime));
mkdirSync(runtime);
const sha = data => createHash('sha256').update(data).digest('hex');
const read = file => JSON.parse(readFileSync(file,'utf8'));
const dates = read('dates.json');
const annual = dates.filter(d=>d>='2023-01-01');
assert.equal(annual.length,727);
assert.equal(annual[0],'2023-01-03');

// 只保留项目交易日的日期。证券、价格、成交量、股票池、基准、公司行动均来自合成库。
function createFixture(){
  const {calendar,snapshotId} = writeLongSnapshotFixture(runtime,{symbolCount:3});
  const dir = join(runtime,'outputs/long-backtest');
  const temporary = join(dir,'snapshots',snapshotId,'data.sqlite');
  const sql = new DatabaseSync(temporary);
  try {
    const years = JSON.parse(sql.prepare("SELECT value FROM meta WHERE key='calendarYears'").get().value);
    for(const [year, row] of Object.entries(years))row.sessions=dates.filter(d=>d.startsWith(year)).length;
    sql.prepare("UPDATE meta SET value=? WHERE key='calendarYears'").run(JSON.stringify(years));
    sql.exec('BEGIN');
    const discard=calendar.filter(d=>!dates.includes(d));
    for(const table of ['factors','memberships','bars','benchmark','calendar']){
      const remove=sql.prepare('DELETE FROM '+table+' WHERE date=?');
      for(const day of discard)remove.run(day);
    }
    sql.exec('COMMIT');
    assert.deepEqual(sql.prepare('SELECT date FROM calendar ORDER BY date').all().map(r=>r.date),dates);
    assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{sql.close();}
  const id=sha(readFileSync(temporary)), destination=join(dir,'snapshots',id);
  mkdirSync(destination);
  copyFileSync(temporary,join(destination,'data.sqlite'));
  const manifest=JSON.stringify({file:'data.sqlite',snapshotId:id,sha256:id});
  writeFileSync(join(destination,'manifest.json'),manifest);
  writeFileSync(join(dir,'latest-snapshot.json'),manifest);
  return id;
}

const snapshotId=createFixture();
const database = createQuantEngineerDb({platformRoot:runtime});
const evidence={syntheticOnly:true,syntheticQuotes:true,liveProviderCalled:false,dockerVerified:false,
  transport:'loopback-http',generatedWith:'server.mjs + fixture-model',isolation:'trusted-process / fixed source fixtures only',
  productionContacted:false,projectDataWritten:false,snapshotId,strategies:[],runs:[]};
const sendJson=(res,data,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
const readJsonBody=async req=>{let body='';for await(const b of req)body+=b;return JSON.parse(body||'{}');};
const publish=createQuantEngineerPoolApi({database,sendJson,readJsonBody});
const api=createStrategyBacktestService({projectRoot:runtime,sendJson,readJsonBody,getLiveStrategies:()=>[],
  getDefinitions:()=>database.listPoolStrategies(),pythonSessionFactory:opts=>createPythonSession({
    ...opts,mode:'trusted-process',allowTrustedProcess:true})});
const ui=process.env.PLAYWRIGHT_MODULE?createBrowserProbe(database,sendJson,readJsonBody):null;
const server=createServer(async (req,res)=>{
  try {
    const path=new URL(req.url,'http://localhost').pathname;
    if(ui && await ui.route(req,res,path))return;
    if (await publish(req,res,path))return;
    if (await api(req,res,path))return;
    sendJson(res,{error:'测试未注册入口'},404);
  }catch(err){sendJson(res,{error:err.message},500);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const url='http://127.0.0.1:'+server.address().port;
async function request(path,body,status=200,key){
  const headers={'Content-Type':'application/json'};
  if(key)headers['X-Backtest-Request-Id']=key;
  const response=await fetch(url+(path.startsWith('/')?path:'/strategy-backtest-api/'+path),body?{
    method:'POST',headers,body:JSON.stringify(body)}:{});
  const data=await response.json();
  assert.equal(response.status,status,path+' '+JSON.stringify(data).slice(0,300));
  return data;
}

const cases=[
  {tag:'close',security:'sh.600000',quantity:200,source:[
    'from mquant_api import get_universe, get_history, order_target',
    'def handle_data(context, data):',
    '    symbols = sorted(get_universe(context.run_config.universe.id))',
    '    history = get_history(symbols[0], ["close"], 5)',
    '    trend = history[-1]["close"] >= sum(r["close"] for r in history)/5',
    '    if context.session_date == "2023-01-03" and trend:',
    '        order_target(symbols[0], 200)',
    '    elif context.session_date == "2023-01-05":',
    '        order_target(symbols[0], 0)'].join('\n')},
  {tag:'volume',security:'sh.600002',quantity:300,source:[
    'from mquant_api import get_universe, get_history, order',
    'def handle_data(context, data):',
    '    symbol = sorted(get_universe(context.run_config.universe.id))[-1]',
    '    history = get_history(symbol, ["volume"], 10)',
    '    if context.session_date == "2023-01-03" and min(r["volume"] for r in history) > 10000:',
    '        order(symbol, 300)',
    '    elif context.session_date == "2023-01-04":',
    '        order(symbol, -300)'].join('\n')},
  {tag:'missing',blocked:true,source:[
    'from mquant_api import get_history, order',
    'def handle_data(context, data):',
    '    latest = get_history("sh.600000", ["net_pct_main"], 1)',
    '    if latest[0]["net_pct_main"] > 0: order("sh.600000", 100)'].join('\n')},
];
async function publishSample(sample){
  const proposal=pythonProduct(sample.source,'probe_'+sample.tag+'_'+randomUUID().replaceAll('-',''));
  const generator=createGeneratorFixture({reply:{strategy_products:[proposal]}});
  const material='本机合成日线验收 '+proposal.id;
  const normalized=await generator.analyze({material,options:{goal:'factor_then_strategy',horizon:'日频'}});
  assert.equal(generator.requests.length,1);
  assert.match(generator.requests[0].body.messages[0].content,/mquant\.python-strategy\.v1/);
  assert.deepEqual(normalized.strategy_products,[proposal]);
  const before=database.listPoolStrategies().length;
  const saved=database.saveAnalysis({material,result:normalized});
  assert.deepEqual(saved.productIssues,[]);
  assert.equal(saved.strategyProducts.length,1);
  const item=saved.strategyProducts[0];
  assert.equal(item.definition.implementation.code,sample.source);
  const path='/quant-engineer-api/strategy-products/'+encodeURIComponent(item.id)+'/publish';
  await request(path,{confirmed:false},400);
  assert.equal(database.listPoolStrategies().length,before);
  const {strategy}=await request(path,{confirmed:true},201);
  assert.equal((await request(path,{confirmed:true})).strategy.id,strategy.id);
  assert.equal(database.listPoolStrategies().length,before+1);
  const frozen=publishedPythonStrategy(strategy);
  assert.equal(frozen.implementation.code,sample.source);
  assert.equal(frozen.sourceSha256,sha(sample.source));
  const listed=(await request('strategies')).strategies.filter(s=>s.id===strategy.id);
  assert.equal(listed.length,1);
  assert.equal(listed[0].canRunBacktest,true);
  evidence.strategies.push({id:strategy.id,productId:item.id,tag:sample.tag,
    sourceSha256:frozen.sourceSha256,publishedDefinitionSha256:strategy.poolEntry.definitionSha256,
    unconfirmedRejected:true,duplicateConfirmationIdempotent:true});
  return strategy;
}

async function run(sample,strategy,full){
  const period={start:full?'2023-01-01':'2023-01-03',end:full?'2025-12-31':'2023-01-06',endPolicy:'explicit'};
  const expected=full?annual:annual.slice(0,4);
  const config={strategy:{id:strategy.id},period,universe:{id:'all_a',minListedTradingDays:0},account:{initialCash:100000}};
  const preflight=await request('preflight',{strategyId:strategy.id,start:period.start,end:period.end,universeId:'all_a'});
  if(process.env.PROBE_PREFLIGHT){
    const row=(await request('three-year-inputs')).strategies.find(r=>r.strategyId===strategy.id);
    assert(row,'三年预检清单缺少工程师策略');
    assert.equal(row.ready,!sample.blocked,JSON.stringify(row).slice(-700));
    assert.equal(row.pythonInputCheck.sourceSha256,sha(sample.source));
    assert.equal(row.pythonInputCheck.tradingDays,727);
    assert.equal(row.pythonInputCheck.definitionSha256,strategy.poolEntry.definitionSha256);
    assert.equal(preflight.inputAudit.tradingDays,expected.length);
    assert.equal(preflight.inputAudit.passed,!sample.blocked);
    if(sample.blocked){
      assert.equal(preflight.canRunBacktest,false);
      assert.equal(preflight.decision,'blocked');
      assert.equal(row.blocker.code,'FIELD_UNAVAILABLE');
      assert.match(row.blocker.message,/net_pct_main/);
      const directories=()=>readDir(join(runtime,'outputs/core-backtest/runs')).sort();
      const before=directories();
      const denied=await request('runs',config,409);
      assert.equal(denied.code,'FIELD_UNAVAILABLE');
      assert.deepEqual(directories(),before);
      evidence.rejected={strategyId:strategy.id,stage:'preflight',code:denied.code,
        message:denied.error,archiveCreated:false,runCreated:false,preflightDecision:preflight.decision};
      return;
    }
    assert.equal(preflight.inputAudit.maxLookback,sample.tag==='close'?5:10);
  }
  assert.equal(preflight.requiresRuntimeAudit,true);
  const key=randomUUID();
  const job=await request('runs',config,202,key), id=job.runId;
  assert.equal((await request('runs',config,202,key)).runId,id);
  const phases=new Set([job.status]), deadline=Date.now()+75000;
  let status=job;
  while(['running','queued','cancelling'].includes(status.status)){
    assert(Date.now()<deadline,'本机隔离任务超时');
    await delay(65);
    status=await request('runs/'+id);
    phases.add(status.progress?.phase||status.status);
  }
  if(sample.blocked){
    assert.equal(status.status,'failed');
    assert.equal(status.errorCode,'FIELD_UNAVAILABLE',JSON.stringify(status).slice(-700));
    assert.match(status.error,/net_pct_main/);
    assert(!existsSync(join(runtime,'outputs/core-backtest/runs',id,'result.json')));
    evidence.rejected={strategyId:strategy.id,runId:id,stage:'runtime',code:status.errorCode,
      message:status.error,archiveCreated:false,preflightDecision:preflight.decision};
    return;
  }
  assert.equal(status.status,'succeeded',JSON.stringify(status.exception||status.error));
  assert.equal(status.progress.processed,expected.length);
  assert.equal(status.progress.total,expected.length);
  assert.equal(status.database.status,'saved',JSON.stringify(status.database));
  assert.equal(status.database.id,'core:'+id);
  const report=await request('runs/'+id+'/result');
  const detail=await request('database/runs/'+encodeURIComponent(status.database.id)+'/report');
  assert.deepEqual(detail,report);
  assert.equal(report.runId,id);
  assert.equal(report.strategy.id,strategy.id);
  assert.equal(report.provenance.sourceSha256,sha(sample.source));
  assert.equal(report.provenance.publishedDefinitionSha256,strategy.poolEntry.definitionSha256);
  assert.equal(report.provenance.snapshotId,snapshotId);
  assert.equal(report.adapterCallbacks,expected.length);
  assert.equal(report.observations,expected.length);
  assert.deepEqual(report.daily.map(r=>r.date),expected);
  assert.equal(report.checks.cashLedger,true);
  assert(!Object.values(report.checks).includes(false));
  assert.equal(report.fills.length,2);
  assert.equal(report.fills[0].date,expected[1]);
  assert.equal(report.fills[0].quantity,sample.quantity);
  assert.equal(report.fills[0].code,sample.security.slice(-6));
  assert.equal(report.fills[0].side,'buy');
  assert.equal(report.fills[1].side,'sell');
  assert.equal(report.fills[1].date,expected[sample.tag==='volume'?2:3]);
  assert(report.fills.every(row=>row.date>row.signalDate));
  assert(report.fees.accountingFees>0);
  const frozen=read(join(runtime,'outputs/core-backtest/runs',id,'strategy-snapshot.json'));
  assert.deepEqual(frozen,strategy);
  evidence.runs.push({strategyId:strategy.id,runId:id,requested:period,actual:report.actualRange,
    sourceSha256:report.provenance.sourceSha256,observations:report.observations,progressPhases:[...phases],
    callbacks:report.adapterCallbacks,fillCount:report.fills.length,firstFill:report.fills[0],
    archived:status.database.id,identicalReadback:true,checks:report.checks});
  console.log(sample.tag,expected.length,'日期、逐日回调、委托、现金、归档和读回通过');
}
try{
  const settings=await request('execution-status');
  assert.equal(settings.lowMemory,true);assert.equal(settings.batchConcurrency,1);
  const published=[];
  for(const sample of cases)published.push(await publishSample(sample));
  assert.equal(new Set(published.map(r=>r.id)).size,3);
  for(const i of [0,1,2])await run(cases[i],published[i],false);
  for(const i of [0,1])await run(cases[i],published[i],true);
  const pool=(await request('database')).strategyPool;
  assert.deepEqual(published.map(s=>pool.find(r=>r.id===s.id).runs),[2,2,0]);
  assert.equal(new Set(evidence.runs.map(r=>r.runId)).size,4);
  if(ui)evidence.ui=await ui.run(url,cases.slice(0,2),request);
  evidence.finishedAt=new Date().toISOString();
  writeFileSync('evidence.json',JSON.stringify(evidence,null,2),{flag:'wx'});
}finally{
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  database.close();
}
