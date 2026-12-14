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
export function normalizeSnapshotBatch(state,batch,{provider='sina',now=new Date().toISOString(),calendar=[]}={}) {
  if(state.executionPolicy!==SNAPSHOT_POLICY||state.sourceBinding!==`external.public-snapshot.${provider}.v1`)throw Error('该账户未绑定所选真实报价模型');
  if(batch.schema!=='paper.quote-batch.v1'||!['sina','tencent'].includes(provider))throw Error('实际报价格式无效');
  const main=batch.providers.find(p=>p.provider===provider),peer=batch.providers.find(p=>p.provider===(provider==='sina'?'tencent':'sina')),ticks=[],rejected=[];
  if(!main?.data?.length)throw Error(main?.error||'主来源未返回有效报价');
  const phase=snapshotPhase(now,calendar);
  for(const q of main.data){
    if(!state.instruments.some(i=>i.code===q.code))continue;
    try{
      // A re-admitted symbol keeps sequence continuity but must build a fresh volume baseline.
      const p=peer?.data?.find(p=>p.code===q.code),prev=state.quotes[q.code]||state.accountSetup?.retired?.[q.code],sourceMs=Date.parse(q.source_time),age=Date.parse(now)-sourceMs;
      if(!Number.isFinite(age)||age>15000||age< -2000||day(q.source_time)!==day(now))throw Error('报价源时间已过期或异常');
      if(prev&&sourceMs<=Date.parse(prev.sourceTime))throw Error('重复或倒退源时间，未重复消费成交量');
      if(sourceMs<Date.parse(state.clock))throw Error('该股源时间落后账户时钟，等待新样本');
      const peerMs=Date.parse(p?.source_time),peerAge=Date.parse(now)-peerMs;
      if(!Number.isFinite(peerAge)||Math.abs(peerMs-sourceMs)>3000||peerAge>15000||peerAge< -2000||day(peerMs)!==day(now))throw Error('交叉核对来源未到齐或源时间不一致');
      if(!cents(p.last)||!cents(q.previous_close)||typeof q.name!=='string'||!q.name.trim()||cents(q.previous_close)!==cents(p.previous_close)||q.name!==p.name||/ST|退|^[NC*]/i.test(q.name))throw Error('名称/昨收不一致或不属于当前普通股模型');
      const price=cents(q.last),bid=cents(q.bids?.[0]?.price),ask=cents(q.asks?.[0]?.price),bidSize=q.bids?.[0]?.shares,askSize=q.asks?.[0]?.shares;
      if(!price||!bid||!ask||bid>ask||!shares(bidSize)||!shares(askSize)||!bidSize||!askSize)throw Error('有效双边盘口或股数单位不足');
      if(!shares(q.volume_shares)||!shares(p.volume_shares)||!q.volume_shares||Math.abs(q.volume_shares-p.volume_shares)>Math.max(100,Math.max(q.volume_shares,p.volume_shares)*.002))throw Error('双源累计成交量单位/数量核对未通过');
      if(Math.abs(q.last-p.last)/q.last>.003)throw Error('双源最新价差异超过0.3%，等待一致样本');
      const limits=(provider==='tencent'?q:p).reported_limit_candidates||{},upper=cents(Number(limits.upper)),lower=cents(Number(limits.lower)),prior=cents(q.previous_close);
      if(!upper||!lower||lower>=prior||upper<=prior||upper>prior*1.4||lower<prior*.6||price<lower||price>upper||bid<lower||ask>upper||q.high>upper/100||q.low<lower/100)throw Error('来源价格边界字段核对未通过');
      const gap=prev?(sourceMs-Date.parse(prev.sourceTime)):Infinity,baseline=prev&&day(prev.sourceTime)===day(q.source_time)&&gap<=15000&&q.volume_shares>=prev.cumulativeVolume;
      const delta=baseline?q.volume_shares-prev.cumulativeVolume:0,availableVolume=Math.floor(delta*.01/100)*100;
      ticks.push({source:state.sourceBinding,code:q.code,name:q.name,sequence:(prev?.sequence||0)+1,sourceTime:q.source_time,last:price,bid,ask,bidSize,askSize,availableVolume,lowerLimit:lower,upperLimit:upper,status:'trading',phase:phase==='break'?'auction':phase,volumeUnit:'share',
        executionPolicy:SNAPSHOT_POLICY,cumulativeVolume:q.volume_shares,deltaVolume:delta,baselineReset:!baseline,volumeIntervalStart:baseline?prev.sourceTime:null,
        securityStatusQuality:'inferred-from-fresh-dual-source-quotes',priceLimitsQuality:'provider-fields-cross-checked',participationRate:.01,
        modelNote:'真实报价；停复牌状态由新鲜双源报价与时段推断，成交量增量的1%仅为模拟容量，不代表实际盘口排队或可验证成交。',crossCheckProvider:peer.provider,requestMs:main.requestMs});
    }catch(error){rejected.push({code:q.code,reason:error.message});}
  }
  ticks.sort((a,b)=>Date.parse(a.sourceTime)-Date.parse(b.sourceTime));return {ticks,rejected,phase};
}
