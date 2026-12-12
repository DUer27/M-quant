import {parentPort,workerData} from 'node:worker_threads';
import {createPaperAutoSync} from './paper-auto-sync.mjs';
const service=createPaperAutoSync({...workerData,autoRecover:false,background:false});
try{await service.processRecord(workerData.record);parentPort.postMessage({type:'done'});}catch(error){parentPort.postMessage({type:'failure',message:error.message});}finally{service.close();}
