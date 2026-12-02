import {parentPort,workerData} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {runCoreBacktest} from './core-engine.mjs';
try{
  const bytes=readFileSync(workerData.snapshotFile);
  if(createHash('sha256').update(bytes).digest('hex')!==workerData.snapshotId)throw Error('执行时核心策略数据SHA-256不匹配');
  const report=await runCoreBacktest(JSON.parse(bytes),workerData.config,{runId:workerData.runId,snapshotId:workerData.snapshotId},progress=>parentPort.postMessage({type:'progress',progress}));
  report.provenance.codeHashes=workerData.codeHashes;
  parentPort.postMessage({type:'result',report});
}catch(error){parentPort.postMessage({type:'failure',message:error.message,code:error.code||'EXECUTION_FAILED'});}
