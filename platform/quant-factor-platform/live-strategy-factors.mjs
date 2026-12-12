import {FIRST_STRATEGY_SPEC,KLINE_STRATEGY_SPEC} from './backtest/spec.mjs';
import {OHLCV_STRATEGIES} from './backtest/ohlcv-strategies.mjs';
import {averageRanks,rollingMean as mean,computeKlineFromHistories} from './backtest/kline-factors.mjs';

export const LIVE_STRATEGY_VARIANT='intraday-watchlist-quote.v1';
export const LIVE_STRATEGIES=Object.freeze([FIRST_STRATEGY_SPEC,KLINE_STRATEGY_SPEC,...OHLCV_STRATEGIES].map(spec=>Object.freeze({id:spec.id,name:spec.name.replace(/ · 历史OHLCV重建版$/,''),liveId:spec.id+'.intraday',variant:LIVE_STRATEGY_VARIANT,minimumHistory:250,minimumSymbols:3,originalSignalTime:'after_close',signalTime:'fresh_quote',notice:'自选池盘中观察版：当日未完成OHLCV参与计算；股票池和信号时点与历史收盘版分别记录，不沿用其回测绩效'})));
const fail=message=>{throw Object.assign(Error(message),{code:'LIVE_FACTORS_BLOCKED',status:409});};
const clip=value=>Math.max(0,Math.min(1,value));
const peak=(value,target,width)=>clip(1-Math.abs(value-target)/width);
const std=values=>{const m=values.reduce((s,x)=>s+x,0)/values.length;return Math.sqrt(values.reduce((s,x)=>s+(x-m)**2,0)/(values.length-1));};
const ranks=(rows,keys)=>Object.fromEntries(keys.map(key=>[key,averageRanks(rows,key)]));

export function calculateLiveFactors(histories,{strategyId,sessionDate,turnover={}}){
  const spec=LIVE_STRATEGIES.find(spec=>spec.id===strategyId);if(!spec)fail('该策略缺少可实时重算的量价因子接口');
  const codes=Object.keys(histories).sort();if(codes.length<3||codes.length>50)fail('盘中自选池需3—50只普通股票');
  for(const code of codes){const h=histories[code];if(!Array.isArray(h)||h.length<251||h.at(-1).date!==sessionDate)fail(code+'缺少250根历史日线与当前报价形成的盘中K线');}
  if(strategyId===KLINE_STRATEGY_SPEC.id)return computeKlineFromHistories(histories,sessionDate,codes,{minimumCrossSection:3}).rows;
  const records=codes.map(code=>{
    const h=histories[code],b=h.at(-1),p=h.at(-2),range=b.high-b.low;
    const body=range?Math.abs(b.close-b.open)/range:0,upper=range?(b.high-Math.max(b.open,b.close))/range:0,lower=range?(Math.min(b.open,b.close)-b.low)/range:0,position=range?(b.close-b.low)/range:.5;
    return {code,h,b,p,body,upper,lower,position,changePct:(b.close/p.close-1)*100,amplitude:range/p.close*100,signedBody:range?(b.close-b.open)/range:0,signedReturn:(b.close-b.open)/b.open,
      volumeRatio:b.volume/mean(h,'volume',20),money:b.amount,
      ma:Object.fromEntries([5,10,13,20,30,60,120,250].map(w=>[w,mean(h,'close',w)])),
      directions:Object.fromEntries([5,10,13,20,30,60,120,250].map(w=>[w,mean(h,'close',w)-mean(h,'close',w,1)])),
      volumeDirections:Object.fromEntries([5,10].map(w=>[w,mean(h,'volume',w)-mean(h,'volume',w,1)]))};
  });
  if(strategyId===FIRST_STRATEGY_SPEC.id){
    const r=ranks(records,['changePct','amplitude','volumeRatio','money']);
    for(const row of records){
      const {code,b,ma,directions:d,body,upper,lower,position,volumeRatio:vr,changePct:change}=row;
      const bullish=clip((row.signedBody+1)/2),candle=clip(.45*position+.25*bullish+.20*lower+.10*(1-upper));
      const upperPressure=clip(.65*upper+.35*(upper>lower&&position<.55));
      const trendDir=[.22,.18,.16,.14,.12,.10,.08].reduce((sum,w,i)=>sum+w*(d[[5,13,20,30,60,120,250][i]]>0),0);
      const trendPosition=[.24,.20,.17,.14,.11,.08,.06].reduce((sum,w,i)=>sum+w*(b.close>ma[[5,13,20,30,60,120,250][i]]),0);
      const stack=.35*(ma[5]>ma[20])+.30*(ma[20]>ma[60])+.20*(ma[60]>ma[120])+.15*(ma[120]>ma[250]);
      const maturity=clip(.55*peak(ma[5]/ma[20],1.035,.11)+.45*peak(ma[20]/ma[60],1.045,.13));
      const extension=clip((Math.abs(b.close/ma[20]-1)-.035)/.14),trend=clip(.30*trendDir+.25*trendPosition+.20*stack+.15*maturity+.10*(1-extension));
      const volumeQuality=peak(vr,1.8,2.2),volumeSupport=clip(.36*(row.volumeDirections[5]>0)+.28*(row.volumeDirections[10]>0)+.20*volumeQuality+.16*r.money.get(code));
      const priceQuality=clip(.34*r.changePct.get(code)+.30*position+.22*bullish+.14*(1-upperPressure));
      const sync=clip(.35*(change>0&&position>=.62)+.25*(vr>=.8&&vr<=3.2)+.20*r.money.get(code)+.20*(row.volumeDirections[5]>0||row.volumeDirections[10]>0));
      const divergence=clip(.30*(change<=0&&r.volumeRatio.get(code)>=.65)+.25*(position<=.42&&r.volumeRatio.get(code)>=.65)+.22*upperPressure+.13*(vr>3.5&&change<2)+.10*(row.amplitude>10&&position<.55));
      const blowoff=clip(.50*(vr>4)+.25*(upper>.45)+.25*(row.amplitude>12));
      const confirmation=clip(.24*volumeSupport+.22*priceQuality+.20*sync+.18*trend+.08*r.money.get(code)+.08*candle-.22*divergence-.10*blowoff);
      const transaction=clip(.46*r.volumeRatio.get(code)+.42*r.money.get(code)+.12*(vr>=3)),heat=clip(.34*r.changePct.get(code)+.26*r.amplitude.get(code)+.22*extension+.18*(position>=.90));
      const distribution=clip(.45*upperPressure+.22*(position<.45&&r.volumeRatio.get(code)>.65)+.18*(body<=.18&&r.amplitude.get(code)>.65)+.15*(lower<.12&&position<.35));
      const crowding=clip(.34*transaction+.24*heat+.20*distribution+.16*divergence+.06*(change>=9.5));
      const up=b.close>ma[20]&&d[20]>0,longLower=lower>=.55&&upper<=.18&&body<=.35,longUpper=upper>=.55&&lower<=.18&&body<=.35,spinning=body>.08&&body<=.35&&upper>=.2&&lower>=.2,doji=body<=.08;
      // 保留原核心脚本的有符号K线分值，不与另一条K线策略的公式混用。
      row.event=2*(b.close>b.open&&upper<=.08&&lower<=.08&&body>=.82)-2*(b.close<b.open&&upper<=.08&&lower<=.08&&body>=.82)+2*(row.signedReturn>=.05&&body>=.65)+2*(row.signedReturn<=-.05&&body>=.65)-3*(longLower&&!up)-(spinning&&(vr>=1.5||r.volumeRatio.get(code)>=.8))+2*(longLower&&up)+2*(longUpper&&up)+doji+2*(doji&&lower>=.6&&upper<=.12)-2*(doji&&upper>=.6&&lower<=.12);
      row.intraday=clip(.34*r.changePct.get(code)+.26*candle+.16*volumeQuality+.14*r.money.get(code)+.10*(1-upper));
      row.values={trend_alignment:trend,volume_price_confirmation:confirmation,crowding_risk:crowding,volume_price_divergence_risk:divergence,trend_extension_risk:extension,kline_event_score:row.event};
    }
    const events=averageRanks(records,'event');
    return records.map(row=>({code:row.code,values:{...row.values,technical_composite:clip(.30*row.values.trend_alignment+.27*row.values.volume_price_confirmation+.18*row.intraday+.10*events.get(row.code)-.15*row.values.crowding_risk)}}));
  }
  for(const row of records){
    const {h,b,ma}=row,returns=h.map((bar,i)=>i?bar.close/h[i-1].close-1:NaN).slice(1);
    const ret5=b.close/h.at(-6).close-1,ret20=b.close/h.at(-21).close-1,vol20=std(returns.slice(-20)),vol60=std(returns.slice(-60));
    const vr=b.volume/mean(h,'volume',20),ar=b.amount/mean(h,'amount',20),stability=1/(1+std(h.slice(-20).map(r=>r.amount))/mean(h,'amount',20));
    const drawdown=b.close/Math.max(...h.slice(-60).map(r=>r.close))-1,gap=ma[20]/ma[60]-1,closeGap=b.close/ma[20]-1,priorGap=b.close/Math.max(...h.slice(-21,-1).map(r=>r.close))-1;
    if(!Number.isFinite(turnover[row.code])||turnover[row.code]<0)fail(row.code+'缺少新鲜报价的换手率，不能构造拥挤因子');
    const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
    if(b.high===b.low)fail(row.code+'盘中振幅为零，原OHLCV公式无定义');
    row.ak_volume_price_confirmation=.35*ret20+.25*Math.log(clamp(vr,.2,5))+.20*Math.log(clamp(ar,.2,5))+.20*row.position;
    row.ak_trend_quality=.45*ret20+.35*gap+.20*clamp(closeGap,-.2,.2);
    row.ak_low_volatility_quality=-.65*vol20+.35*drawdown;
    row.ak_kline_confirmation=.45*clamp(row.signedReturn,-.08,.08)+.35*row.position-.20*row.upper;
    row.ak_crowding_risk=.30*Math.log(clamp(vr,.2,8))+.25*turnover[row.code]/100+.25*clamp(ret5,-.2,.5)+.20*clamp(closeGap,-.2,.5);
    row.ak_volatility_contraction_quality=-.42*vol20-.28*vol60+.18*stability+.12*(-Math.abs(drawdown));
    row.ak_breakout_confirmation=.30*clamp(priorGap,-.10,.12)+.24*Math.log(clamp(ar,.2,5))+.22*row.position+.14*clamp(row.signedReturn,-.08,.08)+.10*stability;
    row.ak_pullback_support_quality=.28*clamp(gap,-.10,.15)+.24*(-Math.min(Math.abs(closeGap),.2))+.18*row.lower+.16*(-Math.abs(clamp(ret5,-.2,.2)))+.14*row.position;
    row.ak_liquidity_stability=stability;
  }
  const keys=['ak_volume_price_confirmation','ak_trend_quality','ak_low_volatility_quality','ak_kline_confirmation','ak_crowding_risk','ak_volatility_contraction_quality','ak_breakout_confirmation','ak_pullback_support_quality','ak_liquidity_stability'];
  for(const row of records)for(const key of keys)if(!Number.isFinite(row[key]))fail(row.code+'原公式缺少有效'+key);
  const scores=ranks(records,keys);return records.map(row=>({code:row.code,values:Object.fromEntries(keys.map(key=>[key,scores[key].get(row.code)]))}));
}

export function rankLiveCandidates(rows,strategyId,selectionCount){
  let eligible=rows,weights,offset=0,rankInputs=false;
  if(strategyId===FIRST_STRATEGY_SPEC.id){const limits=FIRST_STRATEGY_SPEC.entryThresholds;eligible=rows.filter(({values:v})=>v.trend_alignment>=limits.trend_alignment_min&&v.volume_price_confirmation>=limits.volume_price_confirmation_min&&v.crowding_risk<=limits.crowding_risk_max&&v.volume_price_divergence_risk<=limits.volume_price_divergence_risk_max&&v.trend_extension_risk<=limits.trend_extension_risk_max);weights=FIRST_STRATEGY_SPEC.factorWeights;rankInputs=true;}
  else if(strategyId===KLINE_STRATEGY_SPEC.id){eligible=rows.filter(({values:v})=>v.weighted_kline_score>=.62&&v.trend_context>=.45&&v.distribution_risk<=.62);weights=KLINE_STRATEGY_SPEC.factorWeights;rankInputs=true;}
  else{const spec=OHLCV_STRATEGIES.find(spec=>spec.id===strategyId);if(!spec)fail('策略未登记');weights=spec.factors;offset=spec.scoreOffset||0;}
  const scoreRanks=rankInputs?ranks(eligible,Object.keys(weights)):null;
  const ranked=eligible.map(row=>({code:row.code,score:Number(Object.entries(weights).reduce((sum,[key,weight])=>sum+(strategyId===FIRST_STRATEGY_SPEC.id?Math.abs(weight)*(weight<0?1-scoreRanks[key].get(row.code):scoreRanks[key].get(row.code)):weight*(rankInputs?scoreRanks[key].get(row.code):row.values[key])),offset).toFixed(12)),values:row.values})).sort((a,b)=>b.score-a.score||a.code.localeCompare(b.code));
  return {rankedCandidates:ranked,selectedCodes:ranked.slice(0,selectionCount).map(row=>row.code)};
}
