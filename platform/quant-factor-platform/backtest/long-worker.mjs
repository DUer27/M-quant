import {parentPort,workerData} from 'node:worker_threads';
import {openLongDataset} from './long-data.mjs';
import {runLongBacktest} from './long-engine.mjs';
let dataset;
try{
  dataset=openLongDataset(workerData.projectRoot);
  if(dataset.manifest.snapshotId!==workerData.snapshotId)throw Error('年度任务执行时快照已变化，请重新提交');
  const report=await runLongBacktest(dataset.store,workerData.config,{runId:workerData.runId,snapshotId:dataset.manifest.snapshotId},
    progress=>parentPort.postMessage({type:'progress',progress}));
  report.provenance.codeHashes=workerData.codeHashes;
  parentPort.postMessage({type:'result',report});
}catch(e){parentPort.postMessage({type:'failure',message:e.message,code:e.code||'LONG_EXECUTION_FAILED'});}
finally{dataset?.close();}
