import {parentPort,workerData} from 'node:worker_threads';
import {captureDailyBundle,initializeDailyDataBundle} from './daily-data-bundle.mjs';
try{
  const options={...workerData,onProgress:progress=>parentPort.postMessage({type:'progress',progress})};
  const result=workerData.mode==='install'?initializeDailyDataBundle(options):captureDailyBundle(options);
  if(result.state==='failed')throw Error(result.message);
  parentPort.postMessage({type:'result',result});
}catch(error){parentPort.postMessage({type:'failure',message:error.message});}
