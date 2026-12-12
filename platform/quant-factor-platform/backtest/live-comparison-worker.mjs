import {parentPort,workerData} from 'node:worker_threads';
import {executeLiveComparisonStrategy} from './live-comparison-execution.mjs';
import {comparisonRuntimeError} from './live-comparison-error.mjs';
import {runtimeError} from './runtime-error.mjs';
import {createValidationClient} from './validation-coordinator.mjs';
import {createPythonWorkerClient} from './python-runtime/worker-client.mjs';

// 此工作进程只读冻结输入，直接执行交易引擎；不调用任务服务、结果库或报告写入器。
let validationCoordinator,pythonClient;
try{
  const {plan,runId}=workerData;
  let previous=0;
  const progress=value=>{const time=Date.now();if(time-previous>150||value.processed===value.total){parentPort.postMessage({type:'progress',progress:value});previous=time;}};
  const createdAt=new Date().toISOString();
  validationCoordinator=plan.coordinateValidation?createValidationClient(parentPort):null;
  pythonClient=plan.definition?.kind==='python_strategy'?createPythonWorkerClient(parentPort):null;
  const report=await executeLiveComparisonStrategy({...plan,validationCoordinator,pythonRuntimeFactory:pythonClient?.factory},runId,progress);
  const compact={};
  for(const key of ['status','runId','strategy','config','configHash','actualRange','initial','closedPositions','metrics','metricAvailability','checks','provenance','fees','finalAccount'])compact[key]=report[key];
  // 保留实际执行配置及其哈希；请求日期单独记录，避免周末归一化后哈希与配置不符。
  compact.actualRange=report.actualRange;
  if(report.dataAudit?.validation)compact.provenance={...compact.provenance,dataValidation:report.dataAudit.validation};
  compact.daily=report.daily.map(({date,nav,benchmarkNav,equity,cash,marketValue,dividendsReceivable})=>({date,nav,benchmarkNav,equity,cash,marketValue,dividendsReceivable}));
  compact.signals=report.signals.map(({date})=>({date}));compact.fills=report.fills.map(({date})=>({date}));
  compact.createdAt=createdAt;compact.finishedAt=new Date().toISOString();
  parentPort.postMessage({type:'result',report:compact});
}catch(error){const exception=comparisonRuntimeError(error),details=runtimeError(error,{projectRoot:workerData.plan.projectRoot,strategyId:workerData.plan.strategyId,code:'LIVE_EXECUTION_FAILED'});parentPort.postMessage({type:'failure',message:exception.message,code:exception.code,exception,error:details});}
finally{validationCoordinator?.close();pythonClient?.close();parentPort.close();}
