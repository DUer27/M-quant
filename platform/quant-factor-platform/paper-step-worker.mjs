import {parentPort,workerData} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {serialize,deserialize} from 'node:v8';
import {fileURLToPath} from 'node:url';
import {runCoreBacktest} from './backtest/core-engine.mjs';
try{
  for(const [name,hash]of Object.entries(workerData.codeHashes))if(createHash('sha256').update(readFileSync(fileURLToPath(new URL(name,import.meta.url)))).digest('hex')!==hash)throw Error('逐日执行代码身份已变化：'+name);
  const bytes=readFileSync(workerData.snapshotFile);if(createHash('sha256').update(bytes).digest('hex')!==workerData.snapshotId)throw Error('逐日执行输入SHA不符');
  const checkpoint=workerData.checkpoint?deserialize(Buffer.from(workerData.checkpoint,'base64')):null;
  const result=await runCoreBacktest(JSON.parse(bytes),workerData.config,{runId:workerData.accountId,snapshotId:workerData.snapshotId},()=>{},null,{checkpoint,date:workerData.date});
  if(result.kind!=='account-checkpoint'||result.frame.date!==workerData.date)throw Error('当日执行未生成完整检查点');
  parentPort.postMessage({type:'result',checkpoint:serialize(result.checkpoint).toString('base64'),frame:result.frame,daily:result.checkpoint.daily,completed:result.completed});
}catch(error){parentPort.postMessage({type:'failure',message:error.message});}
