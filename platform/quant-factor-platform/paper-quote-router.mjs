// Per-source deadlines keep an unresponsive worker from discarding a peer's result.
// The router only handles availability. The snapshot model decides if a pair agrees.
import {validateTargets} from './market-sweep.mjs';
import {createQuoteRecovery} from './paper-quote-health.mjs';

const primary=['sina','tencent'];
const backup='eastmoney';
const cancelled=()=>Object.assign(Error('行情采集已取消'),{name:'AbortError',code:'ABORT_ERR'});

async function runProvider(fetchProvider,provider,codes,{signal,batchSize,timeoutMs}) {
  if(signal?.aborted)throw cancelled();
  const controller=new AbortController();
  let abort,timer;
  const deadline=new Promise((_,reject)=>{
    abort=()=>{reject(cancelled());controller.abort();};
    signal?.addEventListener('abort',abort,{once:true});
    timer=setTimeout(()=>{
      reject(Object.assign(Error('Timeout'),{name:'TimeoutError'}));
      controller.abort();
    },timeoutMs);
  });
  try{
    const work=fetchProvider([...codes],{onlyProvider:provider,signal:controller.signal,batchSize});
    const batch=await Promise.race([work,deadline]);
    const feed=batch?.schema==='paper.quote-batch.v1'&&Array.isArray(batch.providers)
      ?batch.providers.find(row=>row?.provider===provider):null;
    if(!feed||!Array.isArray(feed.data))return {...feed,provider,data:[],error:'InvalidResponse'};
    const requested=new Set(codes);
    // A fallback worker gets only a subset. Never let it widen that subset.
    return {...feed,receivedAt:feed.receivedAt||batch.receivedAt,
      data:feed.data.filter(row=>requested.has(row?.code))};
  }catch(error){
    if(signal?.aborted)throw cancelled();
    const timeout=error?.name==='TimeoutError'||/timeout|timed out|超过.*秒/i.test(error?.message);
    return {provider,data:[],error:timeout?'Timeout':'WorkerError'};
  }finally{
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
  }
}

function missingCodes(codes,feeds,at) {
  const available=feeds.map(feed=>new Set(feed.data.filter(row=>{
    const age=at-Date.parse(row.source_time);
    return age>=-2000&&age<=15000;
  }).map(row=>row.code)));
  return codes.filter(code=>available.some(set=>!set.has(code)));
}

// The standby endpoint retrieves one symbol at a time within a fixed time budget.
// Give a partial set a second sample for volume deltas, then rotate to the rest.
// Keep only scheduling information, never prices or volumes from an older poll.
function standbyOrder(){
  const turn=new Map(),firstSample=new Set();
  let index=0;
  return {
    order:codes=>codes.sort((a,b)=>(turn.get(a)||0)-(turn.get(b)||0)),
    update(codes,feed){
      const sampled=new Set(feed.data.map(q=>q.code));
      const attempted=feed.attempts?.length??feed.data.length;
      for(const code of codes.slice(0,attempted)){
        if(attempted<codes.length&&sampled.has(code)&&!firstSample.has(code))firstSample.add(code);
        else {
          firstSample.delete(code);
          turn.set(code,++index);
        }
      }
    }
  };
}

export function createQuoteRouter({fetchProvider,now=()=>new Date(),timeoutMs=2000,isContinuous=()=>true}={}) {
  if(typeof fetchProvider!=='function'||!Number.isFinite(timeoutMs)||timeoutMs<=0)throw Error('报价路由配置无效');
  const recoveries=new Map([...primary,backup].map(provider=>[provider,createQuoteRecovery([provider])]));
  const standby=standbyOrder(),cooldowns=new Map();
  async function read(provider,codes,options){
    const recovery=recoveries.get(provider);
    const held=cooldowns.get(provider);
    if(Date.parse(held?.retryAt)>+now())return {...held,data:[]};
    const feed=await runProvider(fetchProvider,provider,codes,options);
    if(options.signal?.aborted)throw cancelled();
    const finished=+now();
    const result=recovery.record({providers:[feed]},[provider],finished).providers[0];
    // Overlapping requests can extend the current hold, but cannot shorten it.
    const current=cooldowns.get(provider);
    if(Date.parse(current?.retryAt)>Math.max(finished,Date.parse(result.retryAt)||0))
      return {...result,retryAt:current.retryAt};
    if(result.retryAt)cooldowns.set(provider,{provider,error:result.error,retryAt:result.retryAt});
    return result;
  }
  async function readBackup(gaps,{signal,batchSize}){
    const ordered=standby.order(gaps);
    const feed=await read(backup,ordered,{signal,batchSize,timeoutMs});
    standby.update(ordered,feed);
    return feed;
  }
  return async function fetchQuotes(codes,{signal,batchSize=100,onlyProvider,allowFallback=true,fallbackCodes}={}){
    if(signal?.aborted)throw cancelled();
    validateTargets(codes);
    if(onlyProvider!==undefined&&!recoveries.has(onlyProvider))throw Error('未知报价来源');
    if(!Number.isInteger(batchSize)||batchSize<1||batchSize>200)throw Error('HTTP 每批数量需为 1—200');
    const selection=[...codes];
    const names=onlyProvider?[onlyProvider]:primary;
    const eligible=new Set(onlyProvider||!allowFallback?[]:fallbackCodes??selection);
    const candidates=selection.filter(code=>eligible.has(code));
    // A server reducing its HTTP chunk size must not stretch a live account's
    // timeout. Preserve the worker's larger budget for non-account sweeps.
    const budget=candidates.length||onlyProvider?timeoutMs:8000*Math.ceil(selection.length/Math.min(batchSize,100));
    const options={signal,batchSize,timeoutMs:budget};
    const requests=names.map(name=>read(name,selection,options));
    if(candidates.length){
      // A primary already in cooldown or wholly unavailable makes all these
      // gaps certain. Start the backup alongside the surviving primary.
      const first=await Promise.race(requests);
      if(!first.data.length&&isContinuous())requests.push(readBackup(candidates,options));
    }
    const providers=await Promise.all(requests);
    if(candidates.length&&providers.length===2&&isContinuous()){
      const gaps=missingCodes(candidates,providers,+now());
      if(gaps.length)providers.push(await readBackup(gaps,options));
    }
    if(signal?.aborted)throw cancelled();
    return {schema:'paper.quote-batch.v1',codes:selection,providers,receivedAt:new Date(+now()).toISOString(),
      managedRecovery:true,brokerExecutionAllowed:false};
  };
}
