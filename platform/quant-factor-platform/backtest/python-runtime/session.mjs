import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {pythonError} from '../python-contract.mjs';

const runtimeDirectory=fileURLToPath(new URL('./',import.meta.url));
async function deadline(promise,ms,fail){let timer;try{return await Promise.race([promise,new Promise((resolve,reject)=>{timer=setTimeout(()=>{try{resolve(fail());}catch(error){reject(error);}},ms);})]);}finally{clearTimeout(timer);}}
function execute(command,args){return new Promise((resolve,reject)=>{const p=spawn(command,args,{windowsHide:true,stdio:['ignore','ignore','pipe']});let error='';const timer=setTimeout(()=>{p.kill('SIGKILL');reject(pythonError('隔离运行环境停止命令超时','PYTHON_STOP_FAILED'));},12000);p.stderr.on('data',part=>error=(error+part).slice(-4000));p.on('error',error=>{clearTimeout(timer);reject(error);});p.on('close',code=>{clearTimeout(timer);resolve({code,error});});});}

export function createPythonSession({runId,onRpc,mode='docker',allowTrustedProcess=false,python=process.env.PYTHON||'python',docker='docker',image=process.env.MQUANT_PYTHON_IMAGE||'python:3.12-slim',memoryMB=512,cpus=1,timeoutMs=30000,maxOutputBytes=8*1024*1024}={}){
  if(!['docker','trusted-process'].includes(mode)||mode==='trusted-process'&&!allowTrustedProcess)throw pythonError('非隔离执行仅允许显式启用的受信任开发测试；正式任务需要 Docker 隔离','PYTHON_ISOLATION_REQUIRED');
  if(!Number.isFinite(memoryMB)||memoryMB<64||memoryMB>4096||!Number.isFinite(cpus)||cpus<=0||cpus>8)throw pythonError('Python 资源限制配置无效','RUNTIME_CONFIG_INVALID');
  const name='mquant-python-'+runId.replace(/[^a-zA-Z0-9-]/g,'').slice(0,60);
  const args=mode==='docker'?['run','--rm','--pull=never','-i','--name',name,'--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=64','--user=65534:65534','--memory='+memoryMB+'m','--memory-swap='+memoryMB+'m','--cpus='+cpus,'--tmpfs=/tmp:rw,noexec,nosuid,size=32m','--mount','type=bind,source='+runtimeDirectory+',target=/runtime,readonly',image,'python','-I','-u','/runtime/runner.py']:['-I','-u',fileURLToPath(new URL('./runner.py',import.meta.url))];
  const env={};for(const key of ['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP','HOME','USERPROFILE','DOCKER_HOST','DOCKER_CONFIG'])if(process.env[key])env[key]=process.env[key];
  Object.assign(env,{PYTHONIOENCODING:'utf-8',PYTHONUNBUFFERED:'1',OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1'});
  const child=spawn(mode==='docker'?docker:python,args,{windowsHide:true,detached:mode==='trusted-process'&&process.platform!=='win32',stdio:['pipe','pipe','pipe'],env});
  const pending=new Map(),rpcCache=new Map();let sequence=0,outputBytes=0,stderr='',closed=false,stopping=null,callbackId=null,fatal=null;
  let resolveClosed;const exited=new Promise(resolve=>{resolveClosed=resolve;});
  const fail=error=>{fatal=error;for(const row of pending.values()){clearTimeout(row.timer);row.reject(error);}pending.clear();};
  child.on('error',error=>fail(pythonError((mode==='docker'?'Docker 隔离环境不可用：':'Python 解释器不可用：')+error.message,'PYTHON_RUNTIME_UNAVAILABLE')));
  child.on('close',(code,signal)=>{closed=true;resolveClosed({code,signal});if(pending.size)fail(fatal||pythonError('Python 进程退出：'+code+' '+stderr,'PYTHON_PROCESS_EXITED'));});
  const countOutput=part=>{outputBytes+=part.length;if(outputBytes>maxOutputBytes&&!fatal){fail(pythonError('Python 输出超过本次资源上限','RESOURCE_LIMIT_EXCEEDED'));stop().catch(()=>{});}};
  child.stdout.on('data',countOutput);child.stderr.on('data',part=>{countOutput(part);stderr=(stderr+part.toString('utf8')).slice(-6000);});
  function send(message){if(closed||child.stdin.destroyed)throw fatal||pythonError('Python 进程已断开','RUNTIME_DISCONNECTED');const line=JSON.stringify(message);if(Buffer.byteLength(line)>32*1024*1024)throw pythonError('单次 Python 通信响应超过32MiB，请分批取数','RESOURCE_LIMIT_EXCEEDED');child.stdin.write(line+String.fromCharCode(10));}
  child.stdin.on('error',error=>{if(!closed&&!stopping)fail(pythonError(error.message,'RUNTIME_DISCONNECTED'));});
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  lines.on('line',line=>{
    let event;try{event=JSON.parse(line);}catch{fail(pythonError('Python 输出不是合法IPC消息','RUNTIME_PROTOCOL_ERROR'));stop().catch(()=>{});return;}
    if(event.type==='rpc'){
      if(event.runId!==runId||event.callbackId!==callbackId||!pending.has(callbackId)||typeof event.id!=='string'){fail(pythonError('Python 请求运行身份或回调时点不匹配','RUNTIME_PROTOCOL_ERROR'));stop().catch(()=>{});return;}
      const key=event.callbackId+':'+event.id;
      if(!rpcCache.has(key))rpcCache.set(key,Promise.resolve().then(()=>onRpc(event.method,event.params||{})).then(value=>({type:'rpc_result',id:event.id,value}),error=>({type:'rpc_result',id:event.id,error:{code:error.code||'STRATEGY_RUNTIME_ERROR',message:error.message}})));
      rpcCache.get(key).then(response=>{if(!closed&&!stopping)try{send(response);}catch(error){fail(error);}});return;
    }
    const row=pending.get(event.id);if(!row||!['result','error'].includes(event.type)){fail(pythonError('Python 返回了未知响应','RUNTIME_PROTOCOL_ERROR'));stop().catch(()=>{});return;}
    pending.delete(event.id);clearTimeout(row.timer);callbackId=null;rpcCache.clear();
    if(event.type==='error'){const error=pythonError(event.error?.message||'Python 策略异常',event.error?.code||'STRATEGY_RUNTIME_ERROR');error.name=event.error?.name||'Error';error.traceback=event.error?.traceback;error.stack=error.traceback||error.stack;row.reject(error);}else row.resolve(event.value);
  });
  async function call(op,args={}){
    if(fatal)throw fatal;if(closed||stopping)throw pythonError('Python 运行已结束','RUNTIME_DISCONNECTED');if(callbackId)throw pythonError('Python 回调必须顺序执行','RUNTIME_PROTOCOL_ERROR');
    const id=String(++sequence);callbackId=id;
    return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{const error=pythonError('Python 单次回调超过 '+timeoutMs+'ms','RESOURCE_LIMIT_EXCEEDED');fail(error);stop().catch(()=>{});},timeoutMs);pending.set(id,{resolve,reject,timer});try{send({type:'call',id,op,args});}catch(error){fail(error);}});
  }
  async function stop(){
    if(stopping)return stopping;
    stopping=(async()=>{
      fail(fatal||pythonError('Python 任务已中断','BACKTEST_CANCELLED'));
      if(mode==='docker'&&child.pid){const result=await execute(docker,['rm','-f',name]);if(result.code&&!/No such container/i.test(result.error))throw pythonError('无法确认旧隔离容器退出：'+result.error,'PYTHON_STOP_FAILED');}
      if(!closed&&child.pid){
        if(process.platform==='win32'){const result=await execute('taskkill.exe',['/PID',String(child.pid),'/T','/F']);if(result.code&&!closed)throw pythonError('无法终止 Python 进程树：'+result.error,'PYTHON_STOP_FAILED');}
        else try{if(mode==='trusted-process')process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
      }
      await deadline(exited,5000,()=>{throw pythonError('尚未确认 Python 进程退出','PYTHON_STOP_FAILED');});
      if(mode==='docker'&&child.pid){const result=await execute(docker,['rm','-f',name]);if(result.code&&!/No such container/i.test(result.error))throw pythonError('无法确认旧隔离容器退出：'+result.error,'PYTHON_STOP_FAILED');}
      lines.close();return {stopped:true,pid:child.pid,mode};
    })().catch(error=>{stopping=null;throw error;});return stopping;
  }
  async function close(){if(closed)return;try{send({type:'shutdown'});}catch{}await deadline(exited,500,()=>null);if(!closed)await stop();lines.close();}
  return {call,stop,close,get pid(){return child.pid;},get closed(){return closed;},mode,containerName:mode==='docker'?name:null,limits:{callbackTimeoutMs:timeoutMs,maxOutputBytes,container:mode==='docker'?{image,memoryMB,cpus,pids:64,network:false,readOnly:true}:null}};
}
