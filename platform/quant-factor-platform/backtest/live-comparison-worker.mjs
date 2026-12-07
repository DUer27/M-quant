import {parentPort,workerData} from 'node:worker_threads';
import {executeLiveComparisonStrategy} from './live-comparison-execution.mjs';
import {comparisonRuntimeError} from './live-comparison-error.mjs';

// 此工作进程只读冻结输入，直接执行交易引擎；不调用任务服务、结果库或报告写入器。
try{
  const {plan,runId}=workerData;
  let previous=0;
  const progress=value=>{const time=Date.now();if(time-previous>150||value.processed===value.total){parentPort.postMessage({type:'progress',progress:value});previous=time;}};
  const createdAt=new Date().toISOString();
  const report=await executeLiveComparisonStrategy(plan,runId,progress);
  const compact={};
  for(const key of ['status','runId','strategy','config','configHash','actualRange','initial','closedPositions','metrics','metricAvailability','checks','provenance','fees','finalAccount'])compact[key]=report[key];
  // 保留实际执行配置及其哈希；请求日期单独记录，避免周末归一化后哈希与配置不符。
  compact.actualRange=report.actualRange;
  compact.daily=report.daily.map(({date,nav,benchmarkNav,equity,cash,marketValue,dividendsReceivable})=>({date,nav,benchmarkNav,equity,cash,marketValue,dividendsReceivable}));
  compact.signals=report.signals.map(({date})=>({date}));compact.fills=report.fills.map(({date})=>({date}));
  compact.createdAt=createdAt;compact.finishedAt=new Date().toISOString();
  parentPort.postMessage({type:'result',report:compact});
}catch(error){const exception=comparisonRuntimeError(error);parentPort.postMessage({type:'failure',message:exception.message,code:exception.code,exception});}
