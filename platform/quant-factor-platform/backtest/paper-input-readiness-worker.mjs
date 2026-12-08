import {parentPort,workerData} from 'node:worker_threads';
import {auditPaperInput} from './paper-input-audit.mjs';
try{parentPort.postMessage({type:'result',readiness:auditPaperInput({projectRoot:workerData.projectRoot,period:{start:workerData.query.start,end:workerData.query.end},strategyId:workerData.query.strategyId,universeId:workerData.query.universeId}).readiness});}
catch(error){parentPort.postMessage({type:'failure',message:error.message});}
