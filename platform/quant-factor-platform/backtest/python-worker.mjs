import {parentPort,workerData} from 'node:worker_threads';
import {runPythonBacktest} from './python-engine.mjs';
const errorInfo=error=>({name:error.name,message:error.message,code:error.code,stack:error.stack,traceback:error.traceback});
const pending=new Map();let seq=0,onRpc;
const request=(op,args={})=>new Promise((resolve,reject)=>{const id=String(++seq);pending.set(id,{resolve,reject});parentPort.postMessage({type:'python_request',id,op,args});});
parentPort.on('message',async event=>{
  if(event.type==='python_response'){const row=pending.get(event.id);if(!row)return;pending.delete(event.id);if(event.error)row.reject(Object.assign(Error(event.error.message),event.error));else row.resolve(event.value);}
  else if(event.type==='python_rpc'){try{parentPort.postMessage({type:'python_rpc_result',id:event.id,value:await onRpc(event.method,event.params)});}catch(error){parentPort.postMessage({type:'python_rpc_result',id:event.id,error:errorInfo(error)});}}
});
try{
  const report=await runPythonBacktest({...workerData,onProgress:progress=>parentPort.postMessage({type:'progress',progress}),runtimeFactory:async options=>{onRpc=options.onRpc;const opened=await request('open',{runId:options.runId});return {mode:opened.mode,limits:opened.limits,call:(op,args)=>request('call',{op,args}),close:()=>request('close')};}});
  parentPort.postMessage({type:'result',report});
}catch(error){parentPort.postMessage({type:'failure',error:errorInfo(error)});}
finally{parentPort.close();}
