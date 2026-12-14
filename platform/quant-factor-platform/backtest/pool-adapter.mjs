import {poolStrategy} from './pool-strategies.mjs';
import {timestamp} from './adapters/data-access.mjs';

export const poolBlocked=(message,code='POOL_DATA_BLOCKED')=>Object.assign(Error(message),{status:409,code});
const buckets=['large_cap','mid_cap','small_cap'];
const allowedLayers=new Set(['high_volatility|large_cap','medium_volatility|mid_cap','low_volatility|large_cap','low_volatility|mid_cap','low_volatility|small_cap']);
const order=(a,b)=>b.score-a.score||a.code.localeCompare(b.code);
const quantile=(values,q)=>{const sorted=[...values].sort((a,b)=>a-b),index=(sorted.length-1)*q,lo=Math.floor(index);return sorted[lo]+(sorted[Math.ceil(index)]-sorted[lo])*(index-lo);};
// Python round 使用 ties-to-even，复现原市值桶配额。
const pythonRound=value=>Math.abs(value-Math.floor(value)-.5)<1e-12?(Math.floor(value)%2?Math.ceil(value):Math.floor(value)):Math.round(value);
function keepBuffered(rows,held,top,buffer){const keep=rows.slice(0,buffer).filter(row=>held.has(row.code)),kept=new Set(keep.map(row=>row.code));return [...keep,...rows.filter(row=>!kept.has(row.code))].slice(0,top);}
export function selectPoolCandidates(spec,rows,heldCodes=[],topN=spec.topN){
  const fields=[...Object.keys(spec.factors),'close','money'];
  if(spec.mode==='lcr_v1')fields.push('money_ma_20');
  const seen=new Set();
  for(const row of rows){
    if(!/^\d{6}$/.test(row.code)||seen.has(row.code))throw poolBlocked('因子证券代码缺失或重复');seen.add(row.code);
    for(const field of fields)if(typeof row.values?.[field]!=='number'||!Number.isFinite(row.values[field]))throw poolBlocked(`${row.code} 缺少原策略字段 ${field}`);
    if(spec.mode==='lcr_v1'&&(!buckets.includes(row.marketCapBucket)||!['high_volatility','medium_volatility','low_volatility'].includes(row.marketRegime)))throw poolBlocked('v1缺少原始市值分层或市场状态');
  }
  if(spec.mode==='original_rank'){
    const eligible=rows.filter(row=>Object.entries(spec.entryRules||{}).every(([key,rule])=>
      (rule.min===undefined||row.values[key]>=rule.min)&&(rule.max===undefined||row.values[key]<=rule.max)));
    const scores=new Map(eligible.map(row=>[row.code,0]));
    for(const [key,weight] of Object.entries(spec.factors)){
      const sorted=[...eligible].sort((a,b)=>a.values[key]-b.values[key]);
      for(let i=0;i<sorted.length;){let end=i+1;while(end<sorted.length&&sorted[end].values[key]===sorted[i].values[key])end++;
        const rank=((i+1)+end)/2/sorted.length,contribution=Math.abs(weight)*(weight>=0?rank:1-rank);
        for(let j=i;j<end;j++)scores.set(sorted[j].code,scores.get(sorted[j].code)+contribution);i=end;
      }
    }
    const ranked=eligible.map(row=>({...row,score:Number(scores.get(row.code).toFixed(12))})).sort(order);
    return {ranked,selected:ranked.slice(0,topN)};
  }
  let work=rows.filter(row=>row.values.close>0&&row.values.money>0).map(row=>{
    const score=Object.entries(spec.factors).reduce((n,[key,w])=>n+w*(['lcr_v0','lcr_v1'].includes(spec.mode)?(row.values[key]*2-1):row.values[key]),spec.scoreOffset||0);
    // 新组合以12位小数消除浮点加法次序产生的伪差异，使数学同分按代码稳定排序。
    return {...row,score:spec.mode==='ohlcv_rank'?Number(score.toFixed(12)):score};
  });
  if(spec.mode==='lcr_v1'){
    work=work.filter(row=>allowedLayers.has(row.marketRegime+'|'+row.marketCapBucket));
    if(work.length){const floor=quantile(work.map(row=>row.values.money_ma_20),.25);work=work.filter(row=>row.values.money_ma_20>=floor);}
  }
  work.sort(order);const held=new Set(heldCodes);
  if(spec.mode!=='lcr_v1')return {ranked:work,selected:['lcr_v0','ohlcv_rank'].includes(spec.mode)?work.slice(0,topN):keepBuffered(work,held,topN,spec.bufferN)};
  if(!work.length)return {ranked:[],selected:[]};
  const counts=Object.fromEntries(buckets.map(bucket=>[bucket,work.filter(row=>row.marketCapBucket===bucket).length])),targets=Object.fromEntries(buckets.map(bucket=>[bucket,counts[bucket]?Math.max(1,pythonRound(topN*counts[bucket]/work.length)):0]));
  let diff=topN-Object.values(targets).reduce((a,b)=>a+b,0);const ordered=[...buckets].sort((a,b)=>counts[b]-counts[a]);
  while(diff){let changed=false;for(const bucket of ordered){if(!diff)break;if(diff>0&&counts[bucket]){targets[bucket]++;diff--;changed=true;}else if(diff<0&&targets[bucket]>1){targets[bucket]--;diff++;changed=true;}}if(!changed)throw poolBlocked('持仓数量不足以实现原策略市值桶配额');}
  const selected=buckets.flatMap(bucket=>keepBuffered(work.filter(row=>row.marketCapBucket===bucket),held,targets[bucket],Math.max(targets[bucket],Math.ceil(spec.bufferN*targets[bucket]/topN)))).sort(order);
  const chosen=new Set(selected.map(row=>row.code));selected.push(...work.filter(row=>!chosen.has(row.code)).slice(0,topN-selected.length));
  return {ranked:work,selected:selected.slice(0,topN)};
}
export function createPoolStrategyAdapter({strategyId,config,dataAccess}){
  const spec=poolStrategy(strategyId);if(!spec)throw poolBlocked('本策略没有组合执行规则','ADAPTER_NOT_IMPLEMENTED');
  let snapshotId=null;
  return {describe:()=>({id:spec.id,version:'1',source:spec.source,methods:['initialize','onBar']}),
    initialize(context){if(!context?.dataSnapshotId||snapshotId&&snapshotId!==context.dataSnapshotId)throw poolBlocked('策略初始化需要固定数据快照');snapshotId=context.dataSnapshotId;},
    async onBar(context){
      if(!snapshotId||context.dataSnapshotId!==snapshotId||context.phase!=='after_close'||context.asOf!==context.sessionDate+'T18:30:00+08:00'||timestamp(context.nextSessionOpen)<=timestamp(context.asOf))throw poolBlocked('策略信号时序或快照无效');
      if(!context.signalDue)return {status:'not_due'};
      const input=await dataAccess.getFactorsAsOf(context);
      if(spec.minCrossSection&&input.rows.length<spec.minCrossSection)return {status:'not_due',reason:'original_min_cross_section'};
      const selected=selectPoolCandidates(spec,input.rows,context.heldCodes,config.portfolio.selectionCount);
      if(spec.mode==='original_rank'&&!selected.selected.length)return {status:'not_due',reason:'original_no_candidates'};
      if(spec.mode.includes('dynamic')){
        if(!Array.isArray(context.positionDetails)||!context.prices)throw poolBlocked('动态持仓需要账户提供真实成交成本、持仓天数和当日原价');
        const byCode=new Map(selected.ranked.map((row,index)=>[row.code,{...row,rank:index+1}])),keep=[],exitReasons={};
        for(const position of context.positionDetails){
          const current=byCode.get(position.code),price=context.prices[position.code];
          if(!(price>0)||!(position.entryPrice>0)||!Number.isFinite(position.peakPrice))throw poolBlocked('动态持仓缺少可验证的价格与成本');
          const gain=price/position.entryPrice-1,peak=position.peakPrice/position.entryPrice-1,drawdown=price/position.peakPrice-1,days=position.holdingDays;
          let reason=null;
          if(days>=60)reason='hard_max_holding_days';
          else if(days>=1&&gain<=-.08)reason='stop_loss';
          else if(days>=1&&peak>=.12&&drawdown<=-.06)reason='take_profit_trailing';
          else if(days>=5){
            const trend=current&&current.rank<=40&&gain>=.03&&drawdown>-.06;
            if(!current||current.rank>80)reason='signal_buffer_exit';
            else if(position.entryScore>0&&1-current.score/position.entryScore>=.30&&!trend)reason='score_decay_exit';
            else if(days>=20&&!trend)reason='trend_health_timeout';
          }
          if(reason)exitReasons[position.code]=reason;else keep.push(position);
        }
        const retained=new Set(keep.map(row=>row.code)),exiting=new Set(Object.keys(exitReasons));
        const fresh=selected.ranked.slice(0,config.portfolio.selectionCount).filter(row=>!retained.has(row.code)&&!exiting.has(row.code)).slice(0,Math.max(0,config.portfolio.maxHoldings-keep.length));
        const targetQuantities=Object.fromEntries(keep.map(row=>[row.code,row.quantity]));
        for(const row of fresh){const price=context.prices[row.code];if(!(price>0))throw poolBlocked('新入选证券缺少当日原价');targetQuantities[row.code]=context.equity*Math.min(config.portfolio.targetExposure/config.portfolio.maxHoldings,config.portfolio.maxSingleWeight)/price;}
        return {status:'signals_ready',selectedCodes:[...keep.map(row=>row.code),...fresh.map(row=>row.code)],targetQuantities,exitReasons,rankedCandidates:selected.ranked.map(({code,score})=>({code,score})),adapter:{strategyId:spec.id,source:spec.source,factorVersion:input.sourceVersion,asOf:context.asOf,executionNotBefore:context.nextSessionOpen,exitReasons}};
      }
      return {status:'signals_ready',selectedCodes:selected.selected.map(row=>row.code),rankedCandidates:selected.ranked.map(({code,score})=>({code,score})),adapter:{strategyId:spec.id,source:spec.source,factorVersion:input.sourceVersion,asOf:context.asOf,executionNotBefore:context.nextSessionOpen}};
    }};
}
