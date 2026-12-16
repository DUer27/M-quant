// Public L1 snapshot paper model. Real quotes; inferred capacity/status, never real fills.
export const SNAPSHOT_POLICY='snapshot-delta-paper.v1';
const cents=n=>typeof n==='number'&&Number.isFinite(n)&&n>0&&Math.abs(n*100-Math.round(n*100))<1e-5?Math.round(n*100):null;
const shares=n=>Number.isSafeInteger(n)&&n>=0;
const day=t=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(t));
export function snapshotPhase(time,calendar=[]) {
  const d=day(time);if(!calendar.includes(d))return 'closed';
  const hhmm=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(time));
  if(hhmm>='11:30'&&hhmm<'13:00')return 'break';
  return hhmm>='09:30'&&hhmm<'11:30'||hhmm>='13:00'&&hhmm<'14:57'?'continuous':hhmm>='14:57'&&hhmm<'15:00'?'auction':'closed';
}
export function normalizeSnapshotBatch(state,batch,{provider='sina',now=new Date().toISOString(),calendar=[],quoteMode='dual'}={}) {
  if(state.executionPolicy!==SNAPSHOT_POLICY||state.sourceBinding!==`external.public-snapshot.${provider}.v1`)throw Error('该账户未绑定所选真实报价模型');
  if(batch.schema!=='paper.quote-batch.v1'||!['sina','tencent'].includes(provider)||!Array.isArray(batch.providers))throw Error('实际报价格式无效');
  if(!['dual','tencent-only'].includes(quoteMode))throw Error('报价模式无效');
  const single=quoteMode==='tencent-only';
  const other=provider==='sina'?'tencent':'sina';
  const feeds=new Map(batch.providers.filter(p=>p&&['sina','tencent','tdx'].includes(p.provider)).map(p=>[p.provider,p]));
  const ticks=[],rejected=[];
  const phase=snapshotPhase(now,calendar);
  const fresh=q=>{
    const sourceMs=Date.parse(q?.source_time),age=Date.parse(now)-sourceMs;
    return Number.isFinite(sourceMs)&&age<=15000&&age>=-2000&&day(q.source_time)===day(now);
  };
  for(const instrument of state.instruments){
    const code=instrument.code;
    const row=(name)=>feeds.get(name)?.data?.find(q=>q?.code===code);
    const preferred=row(provider),counter=row(other),tdx=row('tdx');
    let q=preferred,p=counter,qProvider=provider,pProvider=other;
    // Keep the established Sina/Tencent pair when both snapshots are fresh.
    // TDX only fills a missing or stale public-source slot.
    if(single){
      qProvider='tencent';
      q=row(qProvider);
      pProvider=null;
      p=null;
    }else if(tdx && !(fresh(preferred)&&fresh(counter))){
      const survivor=[provider,other].find(name=>fresh(row(name)));
      if(survivor){qProvider=survivor;q=row(survivor);pProvider='tdx';p=tdx;}
    }
    try{
      if(!q)throw Error(single?'本轮缺少腾讯报价':'缺少主报价');
      if(single&&(q.source!=='tencent.quote'||q.adjust!=='none'||feeds.get(qProvider).error||feeds.get(qProvider).issue))
        throw Error('腾讯报价来源、复权标记或请求状态异常');
      // A re-admitted symbol keeps sequence continuity but must build a fresh volume baseline.
      const prev=state.quotes[code]||state.accountSetup?.retired?.[code],sourceMs=Date.parse(q.source_time),age=Date.parse(now)-sourceMs;
      if(!Number.isFinite(age)||age>15000||age< -2000||day(q.source_time)!==day(now))throw Error('报价源时间已过期或异常');
      if(prev&&sourceMs<=Date.parse(prev.sourceTime))throw Error('重复或倒退源时间，未重复消费成交量');
      if(sourceMs<Date.parse(state.clock))throw Error('该股源时间落后账户时钟，等待新样本');
      if(!cents(q.previous_close)||typeof q.name!=='string'||!q.name.trim()||/ST|退|^[NC*]/i.test(q.name.trim()))throw Error('名称/昨收无效或不属于当前普通股模型');
      if(!shares(q.volume_shares)||!q.volume_shares)throw Error('累计成交股数无效');
      if(!single){
        const peerMs=Date.parse(p?.source_time),peerAge=Date.parse(now)-peerMs;
        if(!Number.isFinite(peerAge)||Math.abs(peerMs-sourceMs)>3000||peerAge>15000||peerAge< -2000||day(peerMs)!==day(now))throw Error('交叉核对来源未到齐或源时间不一致');
        if(q.source&&q.source!==qProvider+'.quote'||(pProvider==='tdx'?!['tdx.quote','tdx.local.quote'].includes(p.source):p.source&&p.source!==pProvider+'.quote'))throw Error('报价内容与登记来源不匹配');
        if(!cents(p.last)||cents(q.previous_close)!==cents(p.previous_close)||q.name!==p.name)throw Error('名称/昨收不一致或不属于当前普通股模型');
        if(!shares(p.volume_shares)||Math.abs(q.volume_shares-p.volume_shares)>Math.max(100,Math.max(q.volume_shares,p.volume_shares)*.002))throw Error('双源累计成交量单位/数量核对未通过');
        if(Math.abs(q.last-p.last)/q.last>.003)throw Error('双源最新价差异超过0.3%，等待一致样本');
      }
      const price=cents(q.last),bid=cents(q.bids?.[0]?.price),ask=cents(q.asks?.[0]?.price),bidSize=q.bids?.[0]?.shares,askSize=q.asks?.[0]?.shares;
      if(!price||!bid||!ask||bid>ask||!shares(bidSize)||!shares(askSize)||!bidSize||!askSize)throw Error('有效双边盘口或股数单位不足');
      if(single&&(!cents(q.high)||!cents(q.low)||!cents(q.open)||q.high<Math.max(q.last,q.open)||q.low>Math.min(q.last,q.open)))throw Error('腾讯行情高低价、开盘价或最新价异常');
      const limits=(qProvider==='tencent'?q:p).reported_limit_candidates||{},upper=cents(Number(limits.upper)),lower=cents(Number(limits.lower)),prior=cents(q.previous_close);
      if(!upper||!lower||lower>=prior||upper<=prior||upper>prior*1.4||lower<prior*.6||price<lower||price>upper||bid<lower||ask>upper||!Number.isFinite(q.high)||!Number.isFinite(q.low)||q.high>upper/100||q.low<lower/100)throw Error('来源价格边界字段核对未通过');
      const gap=prev?(sourceMs-Date.parse(prev.sourceTime)):Infinity,baseline=state.quotes[code]&&prev.quoteSource===qProvider&&prev.quoteMode===quoteMode&&day(prev.sourceTime)===day(q.source_time)&&gap<=15000&&q.volume_shares>=prev.cumulativeVolume;
      const delta=baseline?q.volume_shares-prev.cumulativeVolume:0,availableVolume=Math.floor(delta*.01/100)*100;
      ticks.push({source:state.sourceBinding,quoteMode,quoteSource:qProvider,crossCheckProvider:pProvider,code:q.code,name:q.name,sequence:(prev?.sequence||0)+1,sourceTime:q.source_time,last:price,bid,ask,bidSize,askSize,availableVolume,lowerLimit:lower,upperLimit:upper,status:'trading',phase:phase==='break'?'auction':phase,volumeUnit:'share',
        executionPolicy:SNAPSHOT_POLICY,cumulativeVolume:q.volume_shares,deltaVolume:delta,baselineReset:!baseline,volumeIntervalStart:baseline?prev.sourceTime:null,
        securityStatusQuality:single?'inferred-from-fresh-tencent-quote':'inferred-from-fresh-dual-source-quotes',priceLimitsQuality:single?'tencent-reported':'provider-fields-cross-checked',participationRate:.01,
        modelNote:single?'腾讯单源，未做跨源核验。停复牌状态为推断，按同日累计量增量的1%估算模拟容量。':'真实报价；停复牌状态由新鲜双源报价与时段推断，成交量增量的1%仅为模拟容量，不代表实际盘口排队或可验证成交。',requestMs:feeds.get(qProvider)?.requestMs??null});
    }catch(error){rejected.push({code,reason:error.message});}
  }
  ticks.sort((a,b)=>Date.parse(a.sourceTime)-Date.parse(b.sourceTime));return {ticks,rejected,phase};
}
