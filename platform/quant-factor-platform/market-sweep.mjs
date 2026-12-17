// A sweep is a set of time-stamped observations. Never forward the sweep as a
// single live trading snapshot. Each slice is validated at its own receipt time.
import {quoteCodeSupported} from './security-master.mjs';

export const MAX_TARGETS=10000, SLICE_SIZE=200, HTTP_BATCH=200;
export function validateTargets(codes) {
  if(!Array.isArray(codes)||!codes.length||codes.length>MAX_TARGETS||
     new Set(codes).size!==codes.length||!codes.every(quoteCodeSupported))
    throw Error('行情目标需为1—10000只不重复的沪深北代码，支持00、30、60、688、689、920');
}

export function sweepPlan(codes,consumers) {
  const priority=[...new Set([...consumers.values()].flatMap(c=>c.codes))];
  if(priority.length>SLICE_SIZE)throw Error('优先行情订阅超过单个分片容量，不能拆分账户的同轮行情');
  const first=new Set(priority);
  const list=[...priority,...codes.filter(code=>!first.has(code))],chunks=[];
  for(let i=0;i<list.length;i+=SLICE_SIZE)chunks.push(list.slice(i,i+SLICE_SIZE));
  return {priority,chunks,progress:{total:list.length,processed:0,chunks:chunks.length,completed:0,
    covered:0,dual:0,failed:0,elapsedMs:0,phase:'running',errors:[]}};
}

export function observeSlice(progress,codes,batch,summary,begin) {
  const rejected=new Map(summary.rejected.map(r=>[r.provider+':'+r.code,r.reason]));
  const supplied=new Map();
  for(const p of batch.providers) {
    for(const failure of p.validation_failures||[])rejected.set(p.provider+':'+failure.code,failure.reason);
    supplied.set(p.provider,new Set((p.data||[]).map(q=>q.code)));
  }
  for(const code of codes) {
    const missing=[];
    for(const provider of ['sina','tencent']){
      const reason=rejected.get(provider+':'+code);
      if(reason||!supplied.get(provider)?.has(code))missing.push(provider+' '+(reason||batch.providers.find(p=>p.provider===provider)?.error||'未返回'));
    }
    const backup=supplied.get('eastmoney')?.has(code)&&!rejected.has('eastmoney:'+code);
    const count=2-missing.length+(backup?1:0);
    if(count>=2)progress.dual++;
    if(count)progress.covered++;
    else progress.failed++;
    if(count<2&&progress.errors.length<20)progress.errors.push({code,reason:missing.join(' / ').slice(0,240)});
  }
  progress.processed+=codes.length;
  progress.completed++;
  progress.elapsedMs=Date.now()-begin;
}

export function aggregateSlices(summaries) {
  if(summaries.length===1)return summaries[0];
  const result={at:summaries.at(-1)?.at,accepted:0,duplicates:0,rejected:[],providers:[],providerResults:[],durationMs:0};
  const totals=new Map();
  for(const summary of summaries){
    result.durationMs+=summary.durationMs;
    result.accepted+=summary.accepted;
    result.duplicates+=summary.duplicates;
    if(result.rejected.length<20)result.rejected.push(...summary.rejected.slice(0,20-result.rejected.length));
    for(const p of summary.providerResults) {
      const t=totals.get(p.provider)||{provider:p.provider,requested:0,rows:0,accepted:0,duplicates:0,rejected:0,requestMs:0,error:null};
      for(const key of ['requested','rows','accepted','duplicates','rejected','requestMs'])t[key]+=p[key]||0;
      if(p.error)t.error=p.error;
      totals.set(p.provider,t);
    }
  }
  result.providers=result.providerResults=[...totals.values()];
  return result;
}
