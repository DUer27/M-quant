import {parentPort,workerData} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {runCoreBacktest} from './backtest/core-engine.mjs';
try {
  for(const [name,expected] of Object.entries(workerData.codeHashes)){
    const bytes=readFileSync(fileURLToPath(new URL(name,import.meta.url)));
    if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('模拟执行代码在准备时发生变化：'+name);
  }
  const bytes=readFileSync(workerData.snapshotFile);
  if(createHash('sha256').update(bytes).digest('hex')!==workerData.snapshotId)throw Error('模拟执行时数据快照SHA-256不匹配');
  const frames=[];
  const report=await runCoreBacktest(JSON.parse(bytes),workerData.config,
    {runId:workerData.accountId,snapshotId:workerData.snapshotId},
    progress=>parentPort.postMessage({type:'progress',progress}),frame=>frames.push(frame));
  // End-of-window expiry is known only at the final session.
  Object.assign(frames.at(-1),{orders:report.orders,events:report.events});
  parentPort.postMessage({type:'result',report,frames});
} catch(error) {
  parentPort.postMessage({type:'failure',message:error.message});
}
