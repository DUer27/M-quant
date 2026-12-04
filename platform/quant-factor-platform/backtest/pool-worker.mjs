import {parentPort,workerData} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {poolHash} from './pool-data.mjs';
import {runPoolBacktest} from './pool-engine.mjs';
try{
  const bytes=readFileSync(workerData.snapshotFile);if(poolHash(bytes)!==workerData.snapshotId)throw Error('执行时策略输入SHA-256不匹配');
  const report=await runPoolBacktest(JSON.parse(bytes),workerData.config,{runId:workerData.runId,snapshotId:workerData.snapshotId},progress=>parentPort.postMessage({type:'progress',progress}));
  report.provenance.codeHashes=workerData.codeHashes;parentPort.postMessage({type:'result',report});
}catch(error){parentPort.postMessage({type:'failure',message:error.message,code:error.code||'EXECUTION_FAILED'});}
