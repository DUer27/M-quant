// 仅合成单测。每次在全新系统临时目录测试一条资金策略，结果输出至标准输出，不接触正式输入。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,openSync,writeSync,closeSync,readFileSync,writeFileSync,renameSync,rmSync,statSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,basename,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {getHeapStatistics} from 'node:v8';
import {setTimeout as delay} from 'node:timers/promises';
const script=fileURLToPath(import.meta.url),here=dirname(script);
const backtest=fileURLToPath(new URL('../platform/quant-factor-platform/backtest/',import.meta.url));
const load=name=>import(pathToFileURL(join(backtest,name)));
const isChild=process.argv[2]==='--child';
const strategyId=process.argv[isChild?4:2];
assert.ok(['capital_follow_v0','money_flow_kline_confirmation_v0'].includes(strategyId),'需指定原资金策略 ID');
const spec=(await load('pool-strategies.mjs')).poolStrategy(strategyId);
const synthetic={file:'synthetic_only_for_local_memory_test',sha256:'a'.repeat(64)};
function values(i,j){
  const score=1-((j+17*i)%300)/1000;
  return {close:10,money:10000000,...Object.fromEntries(Object.keys(spec.factors).map(k=>
    [k,k==='capital_source_count'?3:k==='capital_overheat_risk'?1-score:score]))};
}
const period={start:'2023-01-01',end:'2025-12-31'},days=727,stockCount=369;

function fixture(root){
  const directory=join(root,'outputs/pool-backtest/inputs',strategyId);
  mkdirSync(directory,{recursive:true});
  // 仅合成工作日，均匀抽取 727 天，另设前一基点。
  const pool=[];
  for(let time=Date.parse('2023-01-03');time<=Date.parse(period.end);time+=86400000){
    const date=new Date(time);
    if(![0,6].includes(date.getUTCDay()))pool.push(date.toISOString().slice(0,10));
  }
  const calendar=['2022-12-30',...Array.from({length:days},(_,i)=>pool[Math.round(i*(pool.length-1)/(days-1))])];
  assert.equal(new Set(calendar).size,days+1);
  const codes=Array.from({length:stockCount},(_,i)=>String(600000+i));
  const head={schema:'pool-backtest-snapshot.v1',strategyId,variant:'pool_original_rules_account_v1',
    universe:{id:'csi300',membership:'point_in_time'},period,calendar,
    sourceFiles:[synthetic,{file:spec.source,sha256:'b'.repeat(64)}],
    inputEvidence:{historicalCapitalFlow:{syntheticOnly:true,verified:true,sourceFiles:[synthetic]}},sourceScriptSha256:'b'.repeat(64),
    sourcePolicy:'仅合成测试，不是历史数据',benchmark:{id:'000300.XSHG',rows:calendar.map(date=>({date,close:5000}))}};
  const tmp=join(directory,'input.tmp'),fd=openSync(tmp,'wx'),hash=createHash('sha256');
  function append(text){
    const buffer=Buffer.from(text);hash.update(buffer);
    for(let i=0;i<buffer.length;)i+=writeSync(fd,buffer,i,buffer.length-i);
  }
  try{
    append(JSON.stringify(head).slice(0,-1)+',"stocks":{');
    for(const [i,code] of codes.entries()){
      const stock={name:'合成单测',security:'sh.'+code,exchange:'sh',ipoDate:'2000-01-01',outDate:null,adjustments:[],dividends:[],
        bars:calendar.map(date=>({date,code,open:10,high:10.2,low:9.8,close:10,preclose:10,volume:1000000,amount:10000000,
          adjustflag:'3',tradestatus:'1',isST:'0',listedSessions:1000,limitUp:11,limitDown:9,ruleEvidence:'synthetic-unit-fixture',ruleAvailableAt:date+'T08:00:00+08:00'}))};
      append((i?',':'')+JSON.stringify(code)+':'+JSON.stringify(stock));
    }
    append('},"factorSnapshots":{');
    for(const [i,date] of calendar.slice(1).entries()){
      const members=codes.slice(Math.floor(i/100)*9,Math.floor(i/100)*9+300);
      const factors={asOf:date+'T18:30:00+08:00',sourceVersion:'synthetic',membershipAvailableAt:date+'T15:00:00+08:00',
        membershipSource:'synthetic_members',members,excluded:[],
        rows:members.map((code,j)=>({code,dataAsOf:date+'T15:00:00+08:00',availableAt:date+'T18:30:00+08:00',
          values:values(i,j)}))};
      append((i?',':'')+JSON.stringify(date)+':'+JSON.stringify(factors));
    }
    append('}}');
  }finally{closeSync(fd);}
  const snapshotId=hash.digest('hex');
  renameSync(tmp,join(directory,snapshotId+'.json'));
  writeFileSync(join(directory,'latest.json'),JSON.stringify({strategyId,snapshotId,period,stocks:stockCount,factorDates:days,scope:'synthetic_fixture_only'}));
  return {snapshotId,inputBytes:statSync(join(directory,snapshotId+'.json')).size};
}

async function stress(root){
  assert.equal(process.env.MQUANT_LOW_MEMORY,'1');
  assert.equal(dirname(root),tmpdir());assert.ok(basename(root).startsWith('mquant-synthetic-727-'));
  const {poolStrategy}=await load('pool-strategies.mjs');
  const {poolDefaultConfig}=await load('pool-data.mjs');
  const {createCoreBacktestService}=await load('core-service.mjs');
  const {createResultsDatabase}=await load('results-database.mjs');
  const db=createResultsDatabase({projectRoot:root}),started=Date.now(),samples=[];
  const mark=stage=>samples.push({stage,timeMs:Date.now()-started,maxRSSKiB:process.resourceUsage().maxRSS,...process.memoryUsage()});
  const config=poolDefaultConfig(poolStrategy(strategyId),period);
  assert.equal(config.portfolio.rebalanceEveryTradingDays,5);
  let saved,archiveError,counts;
  const svc=createCoreBacktestService({projectRoot:root,onCompleted:(job,report)=>{
    mark('artifacts_written');
    counts={days:report.daily.length,orders:report.orders.length,fills:report.fills.length,signals:report.signals.length,
      events:report.events.length,closedPositions:report.closedPositions.length,decisions:report.decisionAudit.length};
    try{saved=db.archive('core',job,report);mark('archive');return {status:'saved',...saved};}
    catch(error){archiveError=error;return {status:'pending',error:error.message};}
  }});
  try{
    mark('begin');
    const {runId}=svc.create(config);
    mark('worker_started');
    let job;
    for(let next=150;;){
      job=svc.get(runId);
      if(!['running','queued'].includes(job.status))break;
      if(job.progress?.processed>=next){mark('day_'+next);next+=150;}
      if(Date.now()-started>540000){await svc.cancel(runId);throw Error('隔离压力测试超时');}
      await delay(250);
    }
    if(archiveError)throw archiveError;
    assert.equal(job.status,'succeeded',job.error);assert.equal(job.database.status,'saved');
    assert.equal(saved.id,'core:'+runId);assert.equal(saved.added,true);
    assert.equal(counts.days,days);assert.ok(counts.fills>0&&counts.signals===146);
    const result=join(root,'outputs/core-backtest/runs',runId,'result.json');
    const resultBytes=statSync(result).size;
    const receipt=db.saveCompleted({engine:'core',runId});mark('save_completed');
    assert.equal(receipt.id,saved.id);assert.equal(receipt.saved,true);assert.equal(receipt.alreadySaved,true);
    assert.equal(receipt.observations,days);assert.equal(receipt.snapshotId,job.snapshotId);assert.equal(receipt.strategyId,strategyId);
    const row=db.detail(saved.id);mark('detail');
    assert.equal(row.runId,runId);assert.equal(row.observations,days);assert.equal(row.checks.cashLedger,true);
    assert.ok(!Object.values(row.checks).includes(false));assert.equal(db.list().total,1);
    const maxRSSKiB=process.resourceUsage().maxRSS;
    return {status:'passed',scope:'synthetic_only',realBacktestExecuted:false,node:process.version,argv:process.execArgv,
      strategyId,mode:spec.mode,stockCount,period,runId,counts,elapsedMs:Date.now()-started,heapLimitBytes:getHeapStatistics().heap_size_limit,
      resultBytes,databaseBytes:statSync(db.file).size,checks:row.checks,archiveAdded:saved.added,saveCompletedAlreadySaved:receipt.alreadySaved,
      maxRSSKiB,peakRssBytes:maxRSSKiB*1024,peakRssMiB:maxRSSKiB/1024,samples};
  }catch(error){console.error(JSON.stringify({message:error.message,stack:error.stack,maxRSSKiB:process.resourceUsage().maxRSS,samples}));throw error;}
  finally{db.close();}
}
if(process.argv[2]==='--child'){
  console.log(JSON.stringify(await stress(process.argv[3])));
}else{
  assert.ok(readFileSync(join(backtest,'core-service.mjs'),'utf8').includes('atomicCompactJson'),'待接入精简报告写入后再执行');
  const root=mkdtempSync(join(tmpdir(),'mquant-synthetic-727-'));
  const result={scope:'synthetic_only',status:'failed',startedAt:new Date().toISOString()};
  try{
    Object.assign(result,fixture(root));
    const profile=spawnSync(process.execPath,['--max-old-space-size=192','--max-semi-space-size=4',join(here,'profile_three_year_input.mjs'),root,strategyId],{
      windowsHide:true,cwd:root,env:{...process.env,NODE_OPTIONS:'',MQUANT_LOW_MEMORY:'1'},encoding:'utf8',timeout:180000});
    assert.equal(profile.status,0,profile.stderr);result.readonly=JSON.parse(profile.stdout);
    assert.equal(result.readonly.snapshotId,result.snapshotId);
    const child=spawnSync(process.execPath,['--max-old-space-size=320','--max-semi-space-size=4',script,'--child',root,strategyId],{
      windowsHide:true,cwd:root,env:{...process.env,NODE_OPTIONS:'',MQUANT_LOW_MEMORY:'1'},encoding:'utf8',timeout:600000,maxBuffer:1048576});
    if(child.status!==0)throw Error(child.error?.message||child.stderr||'异常退出 '+child.status);
    Object.assign(result,JSON.parse(child.stdout));
  }catch(error){result.error=error.message;process.exitCode=1;}
  finally{
    assert.equal(dirname(root),tmpdir());assert.ok(basename(root).startsWith('mquant-synthetic-727-'));
    rmSync(root,{recursive:true,force:true,maxRetries:5});
    result.temporaryDataRemoved=!existsSync(root);result.finishedAt=new Date().toISOString();

    console.log(JSON.stringify(result,null,2));
  }
}
