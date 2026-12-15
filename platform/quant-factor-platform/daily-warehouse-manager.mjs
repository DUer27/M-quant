import {warehousePath} from './warehouse-paths.mjs';
import {Worker} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {digest,enabled,publicationPath,readPointer,stamp} from './daily-warehouse.mjs';

// Poll the publication, not the collector's run id. Approved corrections can arrive on the same day.
export function createDailyWarehouseManager({projectRoot,busy=()=>false,now=Date.now,
  workerFactory=(url,options)=>new Worker(url,options),report=message=>console.error('[daily-warehouse]',message)}){
  const runtime=warehousePath(projectRoot,'market'),file=publicationPath(runtime);
  let knownStamp=null,hash=null,active=null,progress=null,failure=null;
  function inspect(){
    if(!enabled())return {state:'disabled'};
    const current=stamp(file);
    if(!current)return {state:'waiting'};
    if(current!==knownStamp){
      hash=digest(readFileSync(file));
      knownStamp=current;
    }
    if(active)return {state:'building',progress};
    let pointer;
    try{pointer=readPointer(runtime);}catch{/* Missing and damaged caches can be rebuilt. */}
    if(pointer?.publication===hash){
      const {target,stocks,bars,bytes,builtAt,reused}=pointer;
      return {state:'ready',target,stocks,bars,bytes,builtAt,reused};
    }
    if(failure?.hash===hash&&now()<failure.retryAt)return {state:'fallback',retryAt:new Date(failure.retryAt).toISOString()};
    return {state:'pending'};
  }
  function status(){
    try{return inspect();}catch{return {state:'fallback'};}
  }
  function sync(){
    if(active||status().state!=='pending'||busy())return false;
    const version=hash;
    let worker=null;
    const fail=message=>{
      if(active!==worker)return;
      active=null;
      failure={hash:version,retryAt:now()+300000};
      report(message);
    };
    try{
      worker=workerFactory(new URL('./daily-warehouse-builder.mjs',import.meta.url),{
        workerData:{kind:'daily-warehouse',projectRoot},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:256}
      });
      active=worker;progress=null;
      worker.on('message',event=>{
        if(active!==worker)return;
        if(event.progress)progress=event.progress;
        else if(event.result){active=null;failure=null;}
        else if(event.error)fail(event.error);
      });
      worker.once('error',error=>fail(error.message));
      worker.once('exit',code=>fail('构建进程提前退出 '+code));
      worker.unref?.();
      return true;
    }catch(error){fail(error.message);return false;}
  }
  function schedule(){
    const tick=()=>{try{sync();}catch(error){report(error.message);}};
    const first=setTimeout(tick,15000),timer=setInterval(tick,60000);
    first.unref();timer.unref();
    return ()=>{clearTimeout(first);clearInterval(timer);};
  }
  return {sync,schedule,status};
}
