import {randomUUID} from 'node:crypto';

// 主线程只协调先后顺序；文件读取、核验与策略计算都留在工作进程。
export function createValidationBroker(){
  const locks=new Map();
  function next(key,lock){
    lock.owner=null;
    while(lock.queue.length){
      const entry=lock.queue.shift();lock.owner=entry;
      try{entry.worker.postMessage({type:'validation:granted',requestId:entry.requestId});return;}catch{lock.owner=null;}
    }
    locks.delete(key);
  }
  return {
    handle(worker,event){
      if(!['validation:acquire','validation:release'].includes(event?.type))return false;
      if(!/^[a-f0-9]{64}$/.test(event.key||'')||typeof event.requestId!=='string')return true;
      if(event.type==='validation:release'){const lock=locks.get(event.key);if(lock?.owner?.worker===worker&&lock.owner.requestId===event.requestId)next(event.key,lock);return true;}
      let lock=locks.get(event.key);if(!lock){lock={owner:null,queue:[]};locks.set(event.key,lock);}
      lock.queue.push({worker,requestId:event.requestId});
      if(!lock.owner)next(event.key,lock);else worker.postMessage({type:'validation:queued',requestId:event.requestId});
      return true;
    },
    detach(worker){for(const [key,lock] of locks){lock.queue=lock.queue.filter(entry=>entry.worker!==worker);if(lock.owner?.worker===worker)next(key,lock);}},
    get size(){return locks.size;},
  };
}

export function createValidationClient(port){
  const pending=new Map();let closed=false;
  const receive=event=>{
    const entry=pending.get(event?.requestId);if(!entry)return;
    if(event.type==='validation:queued')entry.onWait?.();
    if(event.type==='validation:granted'){pending.delete(event.requestId);entry.resolve();}
  };
  port.on('message',receive);
  return {
    async run(key,action,onWait){
      if(closed)throw Error('数据核验协调器已关闭');
      const requestId=randomUUID();
      await new Promise((resolve,reject)=>{pending.set(requestId,{resolve,reject,onWait});try{port.postMessage({type:'validation:acquire',key,requestId});}catch(error){pending.delete(requestId);reject(error);}});
      try{return await action();}finally{port.postMessage({type:'validation:release',key,requestId});}
    },
    close(){closed=true;port.off('message',receive);for(const entry of pending.values())entry.reject(Error('本次核验等待已取消'));pending.clear();},
  };
}
