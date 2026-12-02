import {parentPort,workerData} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {runShortBacktest} from './short-engine.mjs';
try{
  const payload=readFileSync(workerData.snapshotFile);
  if(createHash('sha256').update(payload).digest('hex')!==workerData.snapshotId)throw Error('运行时数据快照SHA-256不匹配');
  const {start,end,initialCash}=workerData.config;
  const report=runShortBacktest(JSON.parse(payload),{start,end,initialCash},{runId:workerData.runId,snapshotId:workerData.snapshotId},
    progress=>parentPort.postMessage({type:'progress',progress}));
  report.provenance.codeHashes=workerData.codeHashes;
  parentPort.postMessage({type:'result',report});
}catch(error){parentPort.postMessage({type:'failure',message:error.message});}
