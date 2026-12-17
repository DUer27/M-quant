// Dynamic PAPER accounts only. References are view-only; never pass them to the desk.
export const quoteNames={sina:'新浪',tencent:'腾讯',eastmoney:'东方财富'};
const sources=['sina','tencent'];
const fresh=(time,now)=>now-Date.parse(time)>=-2000 && now-Date.parse(time)<=15000;

function issueOf(feed){
  if(feed?.httpStatus===403)return '访问被拒（HTTP 403）';
  if(feed?.httpStatus===429)return '请求受限（HTTP 429）';
  if(feed?.httpStatus)return 'HTTP '+feed.httpStatus;
  if(/timeout|timed out/i.test(feed?.error))return '请求超时';
  if(feed?.error)return '连接或请求失败';
  if(feed?.validation_failures?.length)return '报价字段校验失败';
  return '未收到报价';
}

// Each unavailable provider cools independently. A healthy feed remains observable
// but cannot supply the missing half of a snapshot, even from an earlier cache.
export function createQuoteRecovery(providers=sources){
  const failures=new Map();
  function active(now){
    return providers.filter(name=>!(failures.get(name)?.until>now));
  }
  function record(batch,requested,now){
    const feeds=[];
    for(const provider of providers){
      const last=failures.get(provider);
      if(!requested.includes(provider)){
        feeds.push({provider,data:[],error:last.reason,retryAt:new Date(last.until).toISOString()});
        continue;
      }
      const feed=batch.providers.find(p=>p.provider===provider) || {provider,data:[],error:'NoResponse'};
      if(feed.data?.length && !feed.error && !feed.httpStatus){
        failures.delete(provider);
        feeds.push(feed);
        continue;
      }
      const count=(last?.count||0)+1,reason=issueOf(feed);
      const denied=[403,429].includes(feed.httpStatus);
      const delay=Math.max(Number(feed.retryAfterSec)||0,denied?300:count<3?0:Math.min(300,30*2**(count-3)));
      const until=Math.min(8640000000000000,now+delay*1000);
      failures.set(provider,{count,reason,until});
      feeds.push({...feed,error:reason,retryAt:delay?new Date(until).toISOString():null});
    }
    return {...batch,providers:feeds};
  }
  return {active,record};
}

export function inspectPaperQuotes(batch,codes,main,at,snapshot,quoteMode='dual'){
  const single=quoteMode==='tencent-only';
  const now=Date.parse(at),references={},problems={},accepted=new Set(snapshot?.acceptedCodes);
  const names=single?['tencent']:[main,...sources.filter(name=>name!==main)];
  if(!single&&batch.providers.some(p=>p.provider==='eastmoney'&&(p.data?.length||p.issue||p.error||!p.fromCache)))names.push('eastmoney');
  const providers=names.map(provider=>{
    const feed=batch.providers.find(p=>p.provider===provider);
    const rows=new Map((feed?.data||[]).map(row=>[row.code,row]));
    let count=0;
    for(const code of codes){
      const row=rows.get(code);
      if(!row||!fresh(row.source_time,now)){
        const problem=feed?.issue||feed?.rejected?.find(r=>r.code===code)?.reason||
          (row?'报价过期或时钟异常':'缺少报价');
        if(!accepted.has(code)&&provider!=='eastmoney')problems[code]??=quoteNames[provider]+problem;
        continue;
      }
      count++;
      if(!accepted.has(code)&&Number.isFinite(row.last)&&row.last>0)
        references[code]??={provider:quoteNames[provider],name:row.name,last:row.last,sourceTime:row.source_time};
    }
    return {name:quoteNames[provider],count,issue:feed?.issue||null,retryAt:feed?.retryAt||null};
  });
  for(const r of snapshot?.rejected||[]){
    if(!problems[r.code]||!/缺少主报价|来源未到齐/.test(r.reason))problems[r.code]=r.reason;
  }
  const total=codes.length,verified=accepted.size;
  const failed=providers.some(p=>p.issue||!p.count);
  const first=Object.entries(problems)[0];
  const status=verified===total?'已同步':failed?'行情源异常':first?(single?'等待腾讯报价核验':'等待双源核验'):'等待新报价';
  const outage=!single&&providers.every(p=>!p.count);
  const detail=(outage?'没有新鲜报价，暂停交易并自动重试。':'')+providers.map(p=>p.name+' '+p.count+'/'+total+(p.issue?'（'+p.issue+'）':'')).join('，')+
    (single?'；腾讯单源通过 ':'；双源通过 ')+verified+'/'+total+'。'+(verified===total?'':first?first[0]+' '+first[1]+'。':'等待源时间递增。');
  return {status,references,health:{at,providers,total,verified,problems,detail,outage}};
}

export function freshReferences(references,now){
  return Object.fromEntries(Object.entries(references).filter(([,r])=>fresh(r.sourceTime,now)));
}
