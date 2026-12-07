import {parentPort,workerData} from 'node:worker_threads';
import {buildPaperInput} from './paper-input-builder.mjs';
try{const manifest=await buildPaperInput({...workerData,onProgress:progress=>parentPort.postMessage({type:'progress',progress})});parentPort.postMessage({type:'result',manifest});}
catch(error){parentPort.postMessage({type:'failure',message:error.stderr?String(error.stderr).slice(-3000):error.message,code:error.code||'PAPER_INPUT_BUILD_FAILED'});}
