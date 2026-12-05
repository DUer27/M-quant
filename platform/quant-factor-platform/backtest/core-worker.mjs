import {parentPort,workerData} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {runCoreBacktest} from './core-engine.mjs';
import {runAssembledBacktest} from './assembled-engine.mjs';
try{
  const bytes=readFileSync(workerData.snapshotFile);
  if(createHash('sha256').update(bytes).digest('hex')!==workerData.snapshotId)throw Error('执行时核心策略数据SHA-256不匹配');
  let definition=null;
  if(workerData.strategyFile){const strategyBytes=readFileSync(workerData.strategyFile);if(createHash('sha256').update(strategyBytes).digest('hex')!==workerData.strategySnapshotSha256)throw Error('执行时组合成品快照SHA-256不匹配');definition=JSON.parse(strategyBytes);}
  const args=[JSON.parse(bytes),workerData.config,...(definition?[definition]:[]),{runId:workerData.runId,snapshotId:workerData.snapshotId},progress=>parentPort.postMessage({type:'progress',progress})];
  const report=await (definition?runAssembledBacktest(...args):runCoreBacktest(...args));
  if(definition)report.provenance.strategySnapshotSha256=workerData.strategySnapshotSha256;
  report.provenance.codeHashes=workerData.codeHashes;
  parentPort.postMessage({type:'result',report});
}catch(error){parentPort.postMessage({type:'failure',message:error.message,code:error.code||'EXECUTION_FAILED'});}
