import {parentPort,workerData} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {runCoreBacktest} from './core-engine.mjs';
import {runPoolBacktest} from './pool-engine.mjs';
import {runAssembledBacktest} from './assembled-engine.mjs';

// 此工作进程只读冻结输入，直接执行交易引擎；不调用任务服务、结果库或报告写入器。
try{
  const {plan,runId}=workerData,bytes=readFileSync(plan.snapshotFile);
  if(createHash('sha256').update(bytes).digest('hex')!==plan.snapshotId)throw Error('本次执行数据SHA-256不匹配，停止对比');
  const snapshot=JSON.parse(bytes),requested=plan.config.period,config=structuredClone(plan.config);
  const dates=snapshot.calendar.filter(day=>day>=requested.start&&day<=requested.end);
  if(dates.length<2)throw Error('请求区间至少需要两个有数据的交易日');
  config.period={start:dates[0],end:dates.at(-1),endPolicy:'explicit'};
  let previous=0;
  const progress=value=>{const time=Date.now();if(time-previous>150||value.processed===value.total){parentPort.postMessage({type:'progress',progress:value});previous=time;}};
  const identity={runId,snapshotId:plan.snapshotId},createdAt=new Date().toISOString();
  const report=await (plan.kind==='assembled'?runAssembledBacktest(snapshot,config,plan.definition,identity,progress):plan.kind==='pool'?runPoolBacktest(snapshot,config,identity,progress):runCoreBacktest(snapshot,config,identity,progress));
  if(report.status!=='succeeded'||Object.values(report.checks).some(value=>value===false))throw Error('本次执行账户核验未通过');
  const compact={};
  for(const key of ['status','runId','strategy','config','configHash','actualRange','initial','closedPositions','metrics','metricAvailability','checks','provenance','fees','finalAccount'])compact[key]=report[key];
  // 保留实际执行配置及其哈希；请求日期单独记录，避免周末归一化后哈希与配置不符。
  compact.actualRange={...report.actualRange,requestedStart:requested.start,requestedEnd:requested.end};
  compact.daily=report.daily.map(({date,nav,benchmarkNav,equity,cash,marketValue,dividendsReceivable})=>({date,nav,benchmarkNav,equity,cash,marketValue,dividendsReceivable}));
  compact.signals=report.signals.map(({date})=>({date}));compact.fills=report.fills.map(({date})=>({date}));
  compact.createdAt=createdAt;compact.finishedAt=new Date().toISOString();
  parentPort.postMessage({type:'result',report:compact});
}catch(error){parentPort.postMessage({type:'failure',message:error.message,code:error.code||'LIVE_EXECUTION_FAILED'});}
