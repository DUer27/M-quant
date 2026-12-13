export function createPythonWorkerClient(port){
  const pending=new Map();let sequence=0,onRpc=null;
  const request=(op,args={})=>new Promise((resolve,reject)=>{const id=String(++sequence);pending.set(id,{resolve,reject});port.postMessage({type:'python_request',id,op,args});});
  const handle=async event=>{
    if(event.type==='python_response'){const row=pending.get(event.id);if(!row)return;pending.delete(event.id);event.error?row.reject(Object.assign(Error(event.error.message),event.error)):row.resolve(event.value);}
    else if(event.type==='python_rpc'){try{port.postMessage({type:'python_rpc_result',id:event.id,value:await onRpc(event.method,event.params)});}catch(error){port.postMessage({type:'python_rpc_result',id:event.id,error:{name:error.name,message:error.message,code:error.code,stack:error.stack}});}}
  };
  port.on('message',handle);
  return {factory:async options=>{onRpc=options.onRpc;const opened=await request('open',{runId:options.runId});return {mode:opened.mode,limits:opened.limits,call:(op,args)=>request('call',{op,args}),close:()=>request('close')};},close:()=>port.off('message',handle)};
}
