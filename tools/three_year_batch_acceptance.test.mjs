import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DAILY_STRATEGY_SPECS,DEFAULT_BACKTEST_CONFIG} from '../platform/quant-factor-platform/backtest/spec.mjs';
import {POOL_STRATEGIES} from '../platform/quant-factor-platform/backtest/pool-strategies.mjs';
import {poolDefaultConfig} from '../platform/quant-factor-platform/backtest/pool-data.mjs';
import {canonicalJson} from '../platform/quant-factor-platform/backtest/contracts.mjs';
import {auditThreeYearBatch,preflightBatch,FULL,SMALL} from './three_year_batch_acceptance.mjs';
import {READY_14_IDS} from './three_year_ready14.mjs';

const sha=value=>createHash('sha256').update(canonicalJson(value)).digest('hex');
function sample(range=FULL,extra=false){
  const period={start:range.start,end:range.end,endPolicy:'explicit'};
  const fractionalSharePolicy=range===FULL?'floor_with_audit':'block';
  const defs=DAILY_STRATEGY_SPECS.map(spec=>{
    const config=structuredClone(DEFAULT_BACKTEST_CONFIG);
    config.strategy={id:spec.id,variant:spec.variant,version:'v1'};config.universe.id='all_a';
    return config;
  }).concat(POOL_STRATEGIES.map(spec=>poolDefaultConfig(spec,period)));
  if(extra){
    const other=structuredClone(defs[0]);other.strategy.id='synthetic_python_strategy';other.portfolio.rebalanceEveryTradingDays=3;
    defs.push(other);
  }
  const batchId=randomUUID(),batch={batchId,mode:'parallel',requestedRange:period,status:'succeeded',items:[]};
  const catalog={strategies:[]},inventory={strategies:[]},jobs=[],rows=[];
  const responses=new Map([['/strategies',catalog],['/three-year-inputs',inventory],['/batches/'+batchId,batch]]);
  for(const original of defs){
    const config=structuredClone(original);config.period=period;config.corporateActions.fractionalSharePolicy=fractionalSharePolicy;
    const strategyId=config.strategy.id,runId=randomUUID(),universeId=config.universe.id;
    const engine=DAILY_STRATEGY_SPECS.some(row=>row.id===strategyId)?'annual':'core',id=engine+':'+runId;
    const snapshotId=sha(engine==='annual'?'all_a':strategyId),configHash=sha(config);
    const database={status:'saved',id};
    const item={strategyId,engine,runId,status:'succeeded',database,config};
    batch.items.push(structuredClone(item));
    catalog.strategies.push({id:strategyId,defaultConfig:original});
    inventory.strategies.push({strategyId,archiveEngine:engine,universeId,snapshotId,ready:range===FULL,executor:engine==='annual'?'long-worker.mjs':'pool-worker.mjs'});
    const job={...structuredClone(item),snapshotId,configHash};
    const row={id,runId,engine,strategyId,universeId,snapshotId,configHash,config,benchmarkId:config.benchmark.id,initialCash:config.account.initialCash,
      requestedStart:range.start,requestedEnd:range.end,start:range.actualStart,end:range.actualEnd,observations:range.observations,
      checks:{cashLedger:true,nonnegativeCash:true,portfolioValuation:true,realizedAndOpenPnl:true,allSignalsBeforeFills:true},
      fractionalAllocation:{policy:fractionalSharePolicy,count:0,discardedFractionalQuantity:0,estimatedValueDifference:0},
      provenance:{source:'strategy_execution',snapshotId}};
    jobs.push(job);rows.push(row);
    responses.set('/runs/'+runId,job);responses.set('/database/runs/'+encodeURIComponent(id),row);
  }
  const submission={strategyIds:defs.map(config=>config.strategy.id),config:structuredClone(batch.items[0].config)};
  const request=async path=>{
    const result=responses.get(path.replace(/^\/strategy-backtest-api/,''));
    assert.ok(result,'非预期请求 '+path);return result;
  };
  return {batchId,batch,catalog,inventory,jobs,rows,submission,request,expected:{...range,fractionalSharePolicy}};
}

test('完整目录、727日、两类归档，保留新增策略独立调仓配置',async()=>{
  const ctx=sample(FULL,true);
  const saved=await auditThreeYearBatch(ctx);
  assert.equal(saved.length,ctx.catalog.strategies.length);assert.equal(saved.at(-1).rebalanceEveryTradingDays,3);
  assert.equal(saved.filter(row=>row.engine==='annual').length,2);
});
test('小区间无需三年覆盖，复验不需要原始页面请求',async()=>{
  const ctx=sample(SMALL);delete ctx.submission;
  const saved=await auditThreeYearBatch(ctx);assert.ok(saved.every(row=>row.observations===4));
});
for(const [name,change,reason] of [
  ['批次串号',c=>c.batch.batchId=randomUUID(),/其他批次/],
  ['部分失败',c=>c.batch.status='completed_with_errors',/completed_with_errors/],
  ['暂停',c=>c.batch.status='paused',/paused/],
  ['待补存',c=>c.batch.items[0].status='archive_pending',/archive_pending/],
  ['丢失一项',c=>c.batch.items.pop(),/批次与策略目录/],
  ['目录也缺策略',c=>c.catalog.strategies.pop(),/缺少已登记策略/],
  ['页面只提交一部分',c=>c.submission.strategyIds.pop(),/页面提交的策略/],
  ['复用运行号',c=>c.batch.items[1].runId=c.batch.items[0].runId,/runId 重复/],
  ['K线擅改为252日',c=>c.catalog.strategies[1].defaultConfig.portfolio.rebalanceEveryTradingDays=252,/K线必须每5日/],
  ['调仓规则串用',c=>c.batch.items[4].config.portfolio.rebalanceEveryTradingDays=5,/批次 参数不符 portfolio/],
  ['任务仍待归档',c=>c.jobs[0].database.status='pending',/待补/],
  ['任务资金改写',c=>c.jobs[0].config.account.initialCash++,/参数不符 account/],
  ['归档零碎股口径改写',c=>c.rows[0].config.corporateActions.fractionalSharePolicy='block',/参数不符 corporateActions/],
  ['零碎股摘要不符',c=>c.rows[0].fractionalAllocation.policy='block',/归档零碎股口径/],
  ['缺失零碎股估值差',c=>delete c.rows[0].fractionalAllocation.estimatedValueDifference,/缺少零碎股披露/],
  ['策略错误',c=>c.rows[0].strategyId='another',/策略不符/],
  ['归档运行号错误',c=>c.rows[0].runId=randomUUID(),/运行 ID 不符/],
  ['类别错误',c=>c.rows[0].engine='core',/类别不符/],
  ['快照错误',c=>c.rows[0].snapshotId='a'.repeat(64),/快照不符/],
  ['输入未就绪',c=>c.inventory.strategies[2].ready=false,/覆盖检查/],
  ['参数指纹错误',c=>c.rows[1].configHash=sha('other'),/参数指纹/],
  ['股票池错误',c=>c.rows[1].universeId='csi300',/股票池不符/],
  ['截短一年',c=>c.rows[0].requestedStart='2024-01-01',/请求区间错误/],
  ['实际起点错误',c=>c.rows[0].start='2023-01-04',/实际区间/],
  ['观察日不足',c=>c.rows[0].observations=726,/交易日数/],
  ['修改验收标准',c=>c.expected.observations=726,/727/],
  ['账户不平',c=>c.rows[0].checks.cashLedger=false,/账户核验/],
])test('拒绝'+name,async()=>{const ctx=sample();change(ctx);await assert.rejects(auditThreeYearBatch(ctx),reason);});

test('只读 CLI 无需 Playwright，按指定 ID 查询，暂停时非零退出并保存原因',async t=>{
  const ctx=sample(),key=randomUUID(),output=mkdtempSync(join(tmpdir(),'mquant-batch-audit-'));
  const calls=[];
  const server=createServer(async(req,res)=>{
    calls.push([req.method,req.url]);
    if(req.url==='/auth/login'){res.setHeader('Set-Cookie','session=synthetic; Path=/');return res.end('{}');}
    if(req.method!=='GET'||req.headers.cookie!=='session=synthetic'){res.writeHead(403);return res.end();}
    try{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(await ctx.request(req.url)));}
    catch{res.writeHead(404);res.end();}
  });
  t.after(()=>{server.close();rmSync(output,{recursive:true,force:true});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const env={...process.env,MQUANT_SMOKE_URL:'http://127.0.0.1:'+server.address().port,MQUANT_ACCESS_KEY:key,MQUANT_UI_OUTPUT:output,PLAYWRIGHT_MODULE:'not-installed'};
  for(const status of ['succeeded','paused']){
    ctx.batch.status=status;
    const child=spawn(process.execPath,[fileURLToPath(new URL('./smoke_three_year_page.cjs',import.meta.url)),'--full','--batch-id='+ctx.batchId],{env,windowsHide:true});
    let logs='';for(const stream of [child.stderr,child.stdout])stream.on('data',buffer=>logs+=buffer.toString());
    const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
    assert.equal(code,status==='succeeded'?0:1,logs);assert.ok(!logs.includes(key));
  }
  const files=readdirSync(output).map(name=>readFileSync(join(output,name),'utf8'));
  assert.equal(files.length,2);assert.ok(files.every(file=>!file.includes(key)&&!file.includes('session=synthetic')));
  const reports=files.map(file=>JSON.parse(file));assert.ok(reports.some(report=>report.status==='passed'&&report.verified.length===ctx.rows.length));
  assert.ok(reports.some(report=>report.status==='failed'&&report.error.includes('paused')));
  assert.ok(calls.every(([method,path])=>method==='GET'||path==='/auth/login'));
  assert.equal(calls.filter(([,path])=>path==='/strategy-backtest-api/batches/'+ctx.batchId).length,2);
});

function staged(){
  const short=sample(SMALL),long=sample(FULL);
  const ids=long.catalog.strategies.map(row=>row.id);
  const availableRange={start:FULL.start,end:FULL.end};
  Object.assign(long.inventory,{total:ids.length,ready:ids.length,allReady:true,requestedRange:availableRange});
  const routes={
    '/spec':{contractVersion:DEFAULT_BACKTEST_CONFIG.contractVersion,canRunBacktest:true,resultSource:'strategy_execution_only',execution:{strategyIds:ids}},
    '/execution-status':{canRunBacktest:true,parallelRunIds:[],strategies:long.catalog.strategies.map(row=>({...row,availableRange,canRunBacktest:true}))},
    '/database/runs?limit=1':{runs:[],total:0},
    '/batches':{batches:[]},
  };
  const request=async path=>{
    const suffix=path.replace(/^\/strategy-backtest-api/,'');
    if(routes[suffix])return routes[suffix];
    if(path.includes(short.batchId)||short.jobs.some(job=>path.includes(job.runId)))return short.request(path);
    return long.request(path);
  };
  return {short,long,request,routes,expected:long.expected,smallBatchId:short.batchId,submit:true};
}

function selectFrozen(ctx){
  ctx.ready14=true;
  const included=id=>READY_14_IDS.includes(id);
  for(const stage of [ctx.short,ctx.long]){
    stage.batch.items=stage.batch.items.filter(item=>included(item.strategyId));
    stage.submission.strategyIds=stage.submission.strategyIds.filter(included);
  }
  for(const row of ctx.long.inventory.strategies)if(!included(row.strategyId)){
    row.ready=false;delete row.snapshotId;
  }
  Object.assign(ctx.long.inventory,{allReady:false,ready:14});
  ctx.routes['/spec'].execution.strategyIds=ctx.routes['/spec'].execution.strategyIds.filter(included);
  ctx.routes['/execution-status'].strategies=ctx.routes['/execution-status'].strategies.filter(row=>included(row.id));
  return ctx;
}
test('14 条模式精确选择离线冻结名单，允许其他策略缺输入，默认模式仍阻断',async()=>{
  const ctx=selectFrozen(staged());
  const {summary,submission}=await preflightBatch(ctx);
  assert.equal(new Set(READY_14_IDS).size,14);
  assert.equal(summary.ready,14);assert.equal(summary.smallVerified,14);
  assert.deepEqual(submission.strategyIds,READY_14_IDS);
  assert.ok(submission.strategyIds.includes('jq_quality_profit_liquidity_v1'));
  assert.equal(submission.maxConcurrency,1);
  assert.deepEqual(Object.keys(summary.snapshots).sort(),[...READY_14_IDS].sort());
  assert.ok(['capital_follow_v0','money_flow_kline_confirmation_v0'].every(id=>!submission.strategyIds.includes(id)));
  await assert.rejects(preflightBatch({...ctx,ready14:false}),/三年输入不完整/);
  const saved=await auditThreeYearBatch({...ctx.long,ready14:true});
  assert.equal(saved.length,14);
  assert.equal(saved.find(row=>row.strategyId==='jq_quality_profit_liquidity_v1').engine,'core');
  await assert.rejects(auditThreeYearBatch({...ctx.long}),/批次与策略目录不一致/);
});
test('14 条模式缺少 JQ 财务快照时拒绝短测和全期',async()=>{
  const ctx=selectFrozen(staged());
  const jq=ctx.long.inventory.strategies.find(row=>row.strategyId==='jq_quality_profit_liquidity_v1');
  jq.ready=false;delete jq.snapshotId;
  await assert.rejects(preflightBatch(ctx),/jq_quality_profit_liquidity_v1/);
  await assert.rejects(preflightBatch({...ctx,expected:ctx.short.expected,smallBatchId:undefined}),/jq_quality_profit_liquidity_v1/);
});
test('14 条模式不纳入后补策略，不允许其他已就绪策略顶替缺项',async()=>{
  const ctx=staged();ctx.ready14=true;
  await assert.rejects(preflightBatch(ctx),/批次与策略目录不一致/);
  ctx.short.batch.items=ctx.short.batch.items.filter(item=>READY_14_IDS.includes(item.strategyId));
  assert.deepEqual((await preflightBatch(ctx)).submission.strategyIds,READY_14_IDS);
  ctx.short.batch.items[0].strategyId='capital_follow_v0';
  await assert.rejects(preflightBatch(ctx),/批次与策略目录不一致/);
  ctx.long.inventory.strategies[0].ready=false;
  await assert.rejects(preflightBatch(ctx),/三年输入不完整/);
  ctx.long.catalog.strategies.shift();
  await assert.rejects(preflightBatch(ctx),/缺少已登记策略/);
});
for(const [name,change,reason] of [
  ['缺少短测 ID',ctx=>delete ctx.smallBatchId,/small-batch-id/],
  ['短测中断',ctx=>ctx.short.batch.status='paused',/paused/],
  ['短测归档不全',ctx=>ctx.short.rows[4].observations=3,/交易日数/],
  ['合成短测冒充真实输入',ctx=>ctx.short.rows[0].provenance.calendarYears={2023:{source:'synthetic-test-only'}},/合成输入/],
  ['短测后快照变化',ctx=>ctx.long.inventory.strategies[5].snapshotId=sha('new'),/快照不符/],
  ['缺专属输入',ctx=>ctx.long.inventory.strategies[3].ready=false,/三年输入不完整/],
  ['执行器不符',ctx=>ctx.long.inventory.strategies[2].executor='long-worker.mjs',/执行器不符/],
  ['服务缺并行接口',ctx=>delete ctx.routes['/execution-status'].parallelRunIds,/并行回测/],
  ['服务有活动任务',ctx=>ctx.routes['/execution-status'].activeRunId=randomUUID(),/运行中任务/],
  ['暂停任务待处理',ctx=>ctx.routes['/batches'].batches.push({...ctx.short.batch,status:'paused'}),/尚未完成/],
  ['同参成功批次',ctx=>ctx.routes['/batches'].batches.push(ctx.long.batch),/同参数成功/],
])test('拒绝启动全期 '+name,async()=>{const ctx=staged();change(ctx);await assert.rejects(preflightBatch(ctx),reason);});

test('重测必须匹配上一次成功收据，保留当前短测和完整目录',async()=>{
  const ctx=staged();ctx.routes['/batches'].batches.push(ctx.long.batch);
  const result=await preflightBatch({...ctx,repeatAfter:ctx.long.batchId});
  assert.equal(result.summary.smallVerified,ctx.long.rows.length);
  assert.deepEqual(result.submission.strategyIds,ctx.long.submission.strategyIds);
});
test('无浏览器 CLI 默认只读，短测后按 ID 核验才允许提交全期，超时保留原任务编号',async t=>{
  const ctx=staged(),out=mkdtempSync(join(tmpdir(),'mquant-api-smoke-'));
  const posts=[];
  const server=createServer(async(req,res)=>{
    if(req.url==='/auth/login'){res.setHeader('Set-Cookie','session=test; Path=/');return res.end('{}');}
    if(req.headers.cookie!=='session=test'){res.writeHead(403);return res.end();}
    res.setHeader('Content-Type','application/json');
    if(req.method==='POST'){
      let body='';for await(const part of req)body+=part;
      const post=JSON.parse(body);posts.push({path:req.url,post});
      const target=post.config.period.start===FULL.start?ctx.long:ctx.short;
      res.writeHead(202);return res.end(JSON.stringify({batchId:target.batchId,concurrency:post.maxConcurrency??2}));
    }
    try{res.end(JSON.stringify(await ctx.request(req.url)));}
    catch{res.writeHead(404);res.end();}
  });
  t.after(()=>{server.close();rmSync(out,{recursive:true,force:true});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const env={...process.env,MQUANT_SMOKE_URL:'http://127.0.0.1:'+server.address().port,MQUANT_ACCESS_KEY:randomUUID(),MQUANT_UI_OUTPUT:out,PLAYWRIGHT_MODULE:'not-installed'};
  async function cli(code,...args){
    const before=new Set(readdirSync(out));
    const child=spawn(process.execPath,[fileURLToPath(new URL('./smoke_three_year_page.cjs',import.meta.url)),...args],{env,windowsHide:true});
    let logs='';for(const stream of [child.stderr,child.stdout])stream.on('data',buffer=>logs+=buffer.toString());
    const actual=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve);});
    assert.equal(actual,code,logs);
    const files=readdirSync(out).filter(name=>!before.has(name));assert.equal(files.length,1);
    const data=readFileSync(join(out,files[0]),'utf8');assert.ok(!(logs+data).includes(env.MQUANT_ACCESS_KEY));return JSON.parse(data);
  }
  assert.equal((await cli(0)).status,'preflight_passed');
  assert.equal((await cli(0,'--api','--full')).status,'preflight_passed');
  assert.match((await cli(1,'--api','--full','--submit')).error,/small-batch-id/);
  assert.equal(posts.length,0);
  const small=await cli(0,'--api','--submit','--small');
  assert.equal(small.status,'passed');assert.equal(small.batchId,ctx.short.batchId);
  const proof='--small-batch-id='+small.batchId;
  ctx.short.batch.status='paused';
  assert.match((await cli(1,'--api','--submit','--full',proof)).error,/paused/);assert.equal(posts.length,1);
  ctx.short.batch.status='succeeded';
  const long=await cli(0,'--api','--submit','--full',proof);
  assert.equal(long.verified.length,ctx.long.rows.length);assert.equal(long.preflight.smallVerified,ctx.short.rows.length);
  assert.equal(posts.length,2);assert.ok(posts.every(row=>row.path==='/strategy-backtest-api/batches'));
  assert.equal(posts[0].post.config.corporateActions.fractionalSharePolicy,'block');
  assert.equal(posts[1].post.config.corporateActions.fractionalSharePolicy,'floor_with_audit');
  assert.ok(posts.every(row=>!Object.hasOwn(row.post,'maxConcurrency')));
  ctx.long.batch.status='running';
  const timeout=await cli(1,'--api','--submit','--full',proof,'--timeout-ms=1');
  assert.equal(timeout.batchId,ctx.long.batchId);assert.match(timeout.error,/超时/);assert.equal(posts.length,3);
  ctx.long.batch.status='succeeded';
  selectFrozen(ctx);
  assert.match((await cli(1,'--ready-14','--submit')).error,/只能通过 --api/);
  const subset=await cli(0,'--api','--ready-14');
  assert.equal(subset.scope,'ready-14');assert.equal(subset.preflight.ready,14);assert.equal(posts.length,3);
  const subsetSmall=await cli(0,'--api','--ready-14','--submit','--small');
  assert.equal(subsetSmall.verified.length,14);
  const subsetFull=await cli(0,'--api','--ready-14','--submit','--full',proof);
  assert.equal(subsetFull.verified.length,14);assert.equal(subsetFull.preflight.smallVerified,14);
  for(const stage of [subsetSmall,subsetFull]){
    const verified=await cli(0,'--ready-14',stage===subsetFull?'--full':'--small','--batch-id='+stage.batchId);
    assert.equal(verified.verified.length,14);
  }
  assert.equal(posts.length,5);
  for(const row of posts.slice(-2)){
    assert.deepEqual(row.post.strategyIds,READY_14_IDS);
    assert.equal(row.post.maxConcurrency,1);
  }
});
