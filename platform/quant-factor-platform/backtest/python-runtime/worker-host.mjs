import {createPythonSession} from './session.mjs';
import {pythonError} from '../python-contract.mjs';
export const pythonException=error=>({name:error.name||'Error',message:error.message||String(error),code:error.code||'PYTHON_RUNTIME_ERROR',stack:error.stack,traceback:error.traceback});

// Python 由服务主线程持有；终止 Node Worker 前先确认整个 Python 运行已退出。
export function createPythonWorkerHost(worker,{runId,sessionFactory=createPythonSession}={}){
  let session=null,closing=false,sequence=0,opening=false;const pending=new Map();
  const send=event=>{if(!closing)worker.postMessage(event);};
  const rpc=(method,params)=>new Promise((resolve,reject)=>{
    if(closing){reject(pythonError('任务正在中断','BACKTEST_CANCELLED'));return;}
    const id=String(++sequence);pending.set(id,{resolve,reject});send({type:'python_rpc',id,method,params});
  });
  async function handle(event){
    if(event?.type==='python_rpc_result'){const row=pending.get(event.id);if(row){pending.delete(event.id);event.error?row.reject(Object.assign(Error(event.error.message),event.error)):row.resolve(event.value);}return true;}
    if(event?.type!=='python_request')return false;
    try{
      if(closing)throw pythonError('任务正在中断','BACKTEST_CANCELLED');
      let value;
      if(event.op==='open'){
        if(session||opening||event.args?.runId!==runId)throw pythonError('Python 运行身份不匹配或重复创建','RUNTIME_PROTOCOL_ERROR');
        opening=true;try{session=sessionFactory({runId,onRpc:rpc});value={mode:session.mode,limits:session.limits};}finally{opening=false;}
      }else if(!session)throw pythonError('Python 进程尚未建立','RUNTIME_DISCONNECTED');
      else if(event.op==='call')value=await session.call(event.args.op,event.args.args);
      else if(event.op==='close'){await session.close();value=null;}
      else throw pythonError('未知 Python 进程操作','RUNTIME_PROTOCOL_ERROR');
      send({type:'python_response',id:event.id,value});
    }catch(error){send({type:'python_response',id:event.id,error:pythonException(error)});}
    return true;
  }
  async function stop(){
    closing=true;for(const row of pending.values())row.reject(pythonError('任务已中断','BACKTEST_CANCELLED'));pending.clear();
    if(session)await session.stop();return {stopped:true};
  }
  return {handle,stop,get pid(){return session?.pid;},get closed(){return !session||session.closed;}};
}
