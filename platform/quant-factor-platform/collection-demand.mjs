import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {validateIntradayObservation} from './paper-intraday.mjs';

// Share only in-flight work. A cancelled observer cannot cancel another consumer's request.
export function sharedRequests() {
  const pending=new Map();
  return async (key,signal,load)=>{
    const cancelled=()=>Object.assign(Error('行情采集已取消'),{name:'AbortError',code:'ABORT_ERR'});
    if(signal?.aborted)throw cancelled();
    let task=pending.get(key);
    if(!task){
      const controller=new AbortController();
      task={controller,users:0};
      task.promise=Promise.resolve(load(controller.signal)).finally(()=>{
        if(pending.get(key)===task)pending.delete(key);
      });
      pending.set(key,task);
    }
    task.users++;
    let abort,released=false;
    function release(){
      if(released)return;
      released=true;
      if(--task.users===0 && pending.get(key)===task){
        pending.delete(key);
        task.controller.abort();
      }
    }
    try{
      if(!signal)return await task.promise;
      const stopped=new Promise((_,reject)=>{
        abort=()=>{release();reject(cancelled());};
        signal.addEventListener('abort',abort,{once:true});
        if(signal.aborted)abort();
      });
      return await Promise.race([task.promise,stopped]);
    }finally{
      signal?.removeEventListener('abort',abort);
      release();
    }
  };
}

function runWorker({python,worker,code,provider,projectRoot,signal}) {
  return new Promise((resolve,reject)=>{
    let done=false,output='',timer,child;
    const abort=()=>{child?.kill();finish(Error('分钟采集已取消'));};
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
    if(signal?.aborted){finish(Error('分钟采集已取消'));return;}
    try{child=spawn(python,[worker,'--code',code,'--provider',provider],{cwd:projectRoot,windowsHide:true,stdio:['ignore','pipe','ignore']});}
    catch{finish(Error('无法启动分钟获取，请检查后端Python环境'));return;}
    signal?.addEventListener('abort',abort,{once:true});
    child.stdout.on('data',chunk=>{output+=chunk;if(output.length>1024*1024){child.kill();finish(Error('分钟响应超出限制'));}});
    child.once('error',()=>finish(Error('无法启动分钟获取，请检查后端Python环境')));
    child.once('close',code=>{try{const value=JSON.parse(output);if(code!==0||value.error)throw Error('所选来源未返回可验证的今日分钟数据，请稍后或换来源重试');finish(null,value);}catch(error){finish(error);}});
    timer=setTimeout(()=>{child.kill();finish(Error('分钟请求超过18秒，已停止等待'));},18000);timer.unref?.();
  });
}

// Keep the scheduled collector's files untouched. Only verified observations are shared.
export function createMinuteCollection({projectRoot,python,now=()=>new Date(),fetch=runWorker,supplied}){
  const worker=fileURLToPath(new URL('../../tools/paper_intraday_fetch.py',import.meta.url));
  const shared=sharedRequests(),recent=new Map();
  function latest(code,provider){
    const value=recent.get(provider+':'+code);
    if(value && +now()-Date.parse(value.receivedAt)<30000)return value;
    return null;
  }
  async function request({code,provider,signal}){
    if(typeof code!=='string'||!/^(00|30|60)\d{4}$/.test(code)||!['sina','eastmoney'].includes(provider))
      throw Error('分钟证券或来源无效');
    const key=provider+':'+code;
    return shared(key,signal,async active=>{
      const cached=latest(code,provider);
      if(cached)return cached;
      const raw=await fetch({projectRoot,python,worker,code,provider,signal:active});
      if(active.aborted)throw Error('分钟采集已取消');
      const value=validateIntradayObservation(raw,{code,provider,now:now()});
      if(recent.get(key)?.sourceTime>value.sourceTime)throw Error('分钟来源时间倒退');
      recent.delete(key);
      recent.set(key,value);
      supplied?.('按需分钟采集',provider==='sina'?'新浪':'东方财富',value.sourceTime);
      if(recent.size>256)recent.delete(recent.keys().next().value);
      return value;
    });
  }
  request.latest=latest;
  return request;
}
