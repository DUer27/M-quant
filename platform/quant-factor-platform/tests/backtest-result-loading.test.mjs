import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {createReportView,readReportView,completedProgress} from '../backtest/report-view.mjs';
import {waitForBacktest,backtestProgressText} from '../assets/backtest-task-client.js';
import {createStrategyBacktestService} from '../backtest/service.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
function fixture(runId=randomUUID()){
  return {runId,name:'合成结果测试，非策略业绩',status:'succeeded',observations:727,strategy:{id:'core_volume_price_trend_v1',name:'合成结果测试，非策略业绩'},
    config:{period:{start:'2023-01-01',end:'2025-12-31'},account:{initialCash:1e6}},
    metrics:{strategy_return:.0123},metricAvailability:{},
    yearly:[{period:'2023',observations:242},{period:'2024',observations:242},{period:'2025',observations:243}],
    series:Array.from({length:728},(_,i)=>({date:String(i),nav:1+i/100000})),
    daily:Array.from({length:727},(_,i)=>({date:String(i),holdings:Array(30).fill({quantity:100})})),
    fills:Array.from({length:8521},(_,i)=>({id:i,quantity:100})),
    events:Array.from({length:45090},(_,i)=>({id:i,message:'synthetic-only '.repeat(10)})),
    corporateActionLedger:Array(27006).fill({message:'synthetic-only'}),signals:[],orders:[],closedPositions:[],
    actualRange:{start:'2023-01-03',end:'2025-12-31'},provenance:{snapshotId:'test-only'},checks:{dailyPnlBalance:true}};
}
function temporary(t){const root=mkdtempSync(join(tmpdir(),'mquant-result-load-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root;}

test('727日结果摘要保留全部指标与728个曲线点，只限制预览，不改写完整报告',t=>{
  const report=fixture(),directory=temporary(t),original=JSON.stringify(report,null,2),file=join(directory,'result.json');
  writeFileSync(file,original);const hash=digest(original),view=readReportView(directory);
  assert.equal(view.counts.events,45090);assert.equal(view.events.length,100);
  assert.equal(view.counts.fills,8521);assert.equal(view.fills.length,200);
  assert.deepEqual(view.metrics,report.metrics);assert.deepEqual(view.yearly,report.yearly);assert.deepEqual(view.series,report.series);
  assert.equal(view.name,report.name);
  assert.equal(view.daily,undefined);assert.equal(view.corporateActionLedger,undefined);
  assert.ok(JSON.stringify(view).length<JSON.stringify(report).length/10);
  assert.equal(digest(readFileSync(file)),hash);assert.ok(existsSync(join(directory,'summary.json')));
  // 已生成摘要时不再读取、解析大报告。
  writeFileSync(file,'not-json');assert.deepEqual(readReportView(directory),view);
});

test('新旧成功任务均显示完成，运行中727/727仍明确保留汇总阶段',()=>{
  const legacy={status:'succeeded',progress:{processed:727,total:727,phase:'running'}};
  assert.equal(completedProgress(legacy).progress.phase,'completed');assert.equal(legacy.progress.phase,'running');
  assert.match(backtestProgressText(legacy),/计算完成/);
  assert.match(backtestProgressText({status:'running',progress:{phase:'saving',processed:727,total:727}}),/正在保存报告.*727\/727/);
  assert.equal(completedProgress({status:'running'}).status,'running');
});

test('状态轮询遇到成功即结束，结果读取失败不重新查询任务或重新提交回测',async()=>{
  let reads=0,waits=0;
  const result=await waitForBacktest({readJob:async()=>({status:++reads===1?'running':'succeeded'}),onProgress:()=>{},wait:async()=>{waits++;}});
  assert.equal(result.status,'succeeded');assert.equal(reads,2);assert.equal(waits,1);
  await assert.rejects(async()=>{throw Error('模拟结果接口失败');});assert.equal(reads,2);
});

test('连续3次网络失败后停止，恢复成功会重置次数，取消旧查询不展示结果',async()=>{
  let reads=0;
  await assert.rejects(waitForBacktest({readJob:async()=>{reads++;throw Error('断网');},onProgress:()=>{},wait:async()=>{}}),/连续3次/);
  assert.equal(reads,3);
  const sequence=['error','error','running','error','error','succeeded'];
  const result=await waitForBacktest({readJob:async()=>{const status=sequence.shift();if(status==='error')throw Error('暂时失败');return {status};},onProgress:()=>{},wait:async()=>{}});
  assert.equal(result.status,'succeeded');
  let current=true,painted=false;
  assert.equal(await waitForBacktest({readJob:async()=>{current=false;return {status:'succeeded'};},isCurrent:()=>current,onProgress:()=>{painted=true;}}),null);
  assert.equal(painted,false);
});

test('登录失效不重复轮询',async()=>{
  let reads=0;
  await assert.rejects(waitForBacktest({readJob:async()=>{reads++;throw Object.assign(Error('登录失效'),{status:401});},onProgress:()=>{}}),/已停止/);
  assert.equal(reads,1);
});

test('真实HTTP年度与原策略摘要及流式导出接口兼容旧报告，不要求年度快照或重跑',async t=>{
  const root=temporary(t);
  const handler=createStrategyBacktestService({projectRoot:root,getLiveStrategies:()=>[],getDefinitions:()=>[],
    sendJson:(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));},readJsonBody:async()=>({})});
  const report=fixture(),raw=JSON.stringify(report,null,2);
  for(const engine of ['core','long']){
    const directory=join(root,'outputs',engine+'-backtest/runs',report.runId);mkdirSync(directory,{recursive:true});
    writeFileSync(join(directory,'job.json'),JSON.stringify({runId:report.runId,status:'succeeded',createdAt:'2026-12-05T00:00:00Z',config:report.config,progress:{phase:'running',processed:727,total:727}}));
    writeFileSync(join(directory,'result.json'),raw);
  }
  const server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const base='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/';
  for(const prefix of ['','annual/']){
    const run=base+prefix+'runs/'+report.runId;
    const job=await (await fetch(run)).json();assert.equal(job.status,'succeeded');assert.equal(job.progress.phase,'completed');
    const summaryResponse=await fetch(run+'/summary');assert.equal(summaryResponse.status,200);
    const loaded=await summaryResponse.json();
    if(!prefix){assert.equal(loaded.archiveEngine,'core');delete loaded.archiveEngine;}
    assert.deepEqual(loaded,createReportView(report));
    const full=await fetch(run+'/export');assert.equal(full.status,200);assert.match(full.headers.get('content-disposition'),/attachment/);
    assert.equal(digest(await full.text()),digest(raw));
    assert.deepEqual(await (await fetch(run+'/result')).json(),report);
    assert.equal((await fetch(base+prefix+'runs/'+randomUUID()+'/summary')).status,404);
  }
});
