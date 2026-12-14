import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {KLINE_STRATEGY_SPEC} from './spec.mjs';

// Port of the existing project script, build_factor_table lines 81-179.
// Only bars and adjustment events dated on/before the decision date are read.
export const KLINE_FORMULA_SHA256=createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');
const blocked=message=>{throw Object.assign(Error(message),{code:'KLINE_DATA_BLOCKED',status:409});};
const clip=value=>Math.max(0,Math.min(1,value));
export function averageRanks(rows,key){
  const values=rows.map(row=>({code:row.code,value:row[key]??row.values?.[key]}));
  const sorted=values.filter(row=>typeof row.value==='number'&&Number.isFinite(row.value)).sort((a,b)=>a.value-b.value||a.code.localeCompare(b.code));
  // 原Python rank01：先排除NaN/Infinity，再对无定义比率使用明确的0.5排名。
  const result=new Map(values.filter(row=>!Number.isFinite(row.value)).map(row=>[row.code,.5]));
  for(let i=0;i<sorted.length;){let j=i+1;while(j<sorted.length&&sorted[j].value===sorted[i].value)j++;const rank=(i+1+j)/2/sorted.length;for(let k=i;k<j;k++)result.set(sorted[k].code,rank);i=j;}
  return result;
}
// Match pandas rolling.mean's separate compensated add/remove sums, including
// flat-window handling. An ordinary sum changes strict MA-direction boundaries.
const mean=(rows,key,window,offset=0)=>{
  let sum=0,addCompensation=0,removeCompensation=0,previous=NaN,consecutive=0;
  const end=rows.length-offset;
  for(let i=0;i<end;i++){
    if(i>=window){const y=-rows[i-window][key]-removeCompensation,t=sum+y;removeCompensation=(t-sum)-y;sum=t;}
    const value=rows[i][key],y=value-addCompensation,t=sum+y;addCompensation=(t-sum)-y;sum=t;
    consecutive=value===previous?consecutive+1:1;previous=value;
  }
  const count=Math.min(window,end);return consecutive>=count?previous:sum/count;
};
export {mean as rollingMean};
function historyFor(snapshot,code,day){
  const stock=snapshot.stocks[code];if(!stock)blocked(code+'缺少证券历史');
  const raw=stock.bars.filter(row=>row.date<=day);
  const expected=snapshot.calendar.filter(date=>date>=stock.ipoDate&&date<=day&&(!stock.outDate||date<stock.outDate));
  if(raw.length<121||raw.length!==expected.length||raw.some((row,i)=>row.date!==expected[i]))blocked(code+' '+day+'K线窗口不足或历史交易日缺失');
  return adjustKlineHistory(raw,stock,day,code);
}
export function adjustKlineHistory(raw,stock,day,code=stock.security,{allowUnknownSTBefore=null}={}){
  const adjustments=stock.adjustments.filter(event=>event.dividOperateDate<=day).sort((a,b)=>a.dividOperateDate.localeCompare(b.dividOperateDate));
  const factorAt=date=>{let factor=1;for(const event of adjustments){if(event.dividOperateDate>date)break;factor=Number(event.backAdjustFactor);if(!Number.isFinite(factor)||factor<=0)blocked(code+'复权因子无效');}return factor;};
  const anchor=factorAt(day);
  return raw.map(row=>{
    const warmupUnknownST=allowUnknownSTBefore&&row.date<allowUnknownSTBefore&&row.isST==null;
    if(!['0','1'].includes(row.tradestatus)||!['0','1'].includes(row.isST)&&!warmupUnknownST||row.code!==stock.security||row.adjustflag!=='3')blocked(code+'历史量价身份或状态缺失');
    const ratio=factorAt(row.date)/anchor,result={date:row.date};
    for(const key of ['open','high','low','close','volume','amount']){
      const value=row[key];
      const n=(key==='volume'||key==='amount')&&value===''&&row.tradestatus==='0'?0:Number(value);
      if(value===undefined||value===null||(value===''&&!(['volume','amount'].includes(key)&&row.tradestatus==='0'))||!Number.isFinite(n)||(['volume','amount'].includes(key)?n<0:n<=0))blocked(code+' '+row.date+'缺少有效'+key);
      result[key]=['open','high','low','close'].includes(key)?n*ratio:key==='volume'?n/ratio:n;
    }
    if(result.high<Math.max(result.open,result.low,result.close)||result.low>Math.min(result.open,result.high,result.close))blocked(code+' '+row.date+'K线价格关系异常');
    return result;
  });
}
export function computeKlineFactors(snapshot,day,codes){
  if(codes.length<80)blocked(day+'K线策略历史截面不足80只');
  const histories=Object.fromEntries(codes.map(code=>[code,historyFor(snapshot,code,day)]));
  return computeKlineFromHistories(histories,day,codes);
}
export function computeKlineFromHistories(histories,day,codes,{minimumCrossSection=80}={}){
  if(codes.length<minimumCrossSection)blocked(day+'K线截面不足'+minimumCrossSection+'只');
  const rows=codes.map(code=>{
    const history=histories[code],bar=history?.at(-1),previous=history?.at(-2);
    if(!history||history.length<121)blocked(code+'K线历史不足');
    if(bar.date!==day)blocked(code+'缺少决策日行情');
    const volume20=mean(history,'volume',20),volume240=mean(history,'volume',240),money240=mean(history,'amount',240);
    if(![volume20,volume240,money240].every(value=>Number.isFinite(value)&&value>=0))blocked(code+'成交量或金额窗口无效');
    const range=bar.high-bar.low,body=range?Math.abs(bar.close-bar.open)/range:0,upper=range?(bar.high-Math.max(bar.open,bar.close))/range:0,lower=range?(Math.min(bar.open,bar.close)-bar.low)/range:0,closePosition=range?(bar.close-bar.low)/range:.5;
    const ma20=mean(history,'close',20),ma60=mean(history,'close',60);
    const directions=Object.fromEntries([20,60,120,240].map(window=>[window,mean(history,'close',window)-mean(history,'close',window,1)]));
    return {code,bar,body,upper,lower,closePosition,ma20,directions,
      signedReturn:(bar.close-bar.open)/bar.open,
      volumeRatio20:volume20?bar.volume/volume20:NaN,volumeRatio240:volume240?bar.volume/volume240:NaN,moneyRatio240:money240?bar.amount/money240:NaN,money:bar.amount,
      amplitude:range/previous.close,changePct:(bar.close/previous.close-1)*100,
      trend_context:clip(.25*(bar.close>ma20)+.20*(directions[20]>0)+.20*(bar.close>ma60)+.15*(directions[60]>0)+.10*(directions[120]>0)+.10*(directions[240]>0)),
      candleQuality:clip(.42*closePosition+.24*(range?clip(((bar.close-bar.open)/range+1)/2):.5)+.20*lower+.14*(1-upper)),
      upperPressure:clip(.65*upper+.35*(upper>lower&&closePosition<.55))};
  });
  const ranks=Object.fromEntries(['volumeRatio20','volumeRatio240','moneyRatio240','money','amplitude'].map(key=>[key,averageRanks(rows,key)]));
  for(const row of rows){
    const {code,bar,body,upper,lower,signedReturn}=row,up=bar.close>row.ma20&&row.directions[20]>0;
    const highVolume=row.volumeRatio20>=1.5||ranks.volumeRatio20.get(code)>=.80,spinning=body>.08&&body<=.35&&upper>=.20&&lower>=.20;
    const longLower=lower>=.55&&upper<=.18&&body<=.35,longUpper=upper>=.55&&lower<=.18&&body<=.35,doji=body<=.08;
    row.kline_event_score=2*(bar.close>bar.open&&upper<=.08&&lower<=.08&&body>=.82)-2*(bar.close<bar.open&&upper<=.08&&lower<=.08&&body>=.82)+2*(signedReturn>=.05&&body>=.65)-2*(signedReturn<=-.05&&body>=.65)-2*(longLower&&!up)+2*(longLower&&up)+(longUpper&&up)-(spinning&&highVolume)+.5*doji+1.5*(doji&&lower>=.60&&upper<=.12)-1.5*(doji&&upper>=.60&&lower<=.12);
    row.emotion_coefficient_240d=clip(.35*ranks.volumeRatio240.get(code)+.25*ranks.moneyRatio240.get(code)+.20*ranks.volumeRatio20.get(code)+.20*ranks.money.get(code));
    row.distribution_risk=clip(.42*row.upperPressure+.22*(row.closePosition<.45&&ranks.volumeRatio20.get(code)>.65)+.18*(body<=.18&&ranks.amplitude.get(code)>.65)+.18*(row.volumeRatio20>3.8&&row.changePct<2));
  }
  const eventRanks=averageRanks(rows,'kline_event_score');
  return {codes:[...codes],rows:rows.map(row=>({code:row.code,values:{kline_event_score:row.kline_event_score,emotion_coefficient_240d:row.emotion_coefficient_240d,trend_context:row.trend_context,distribution_risk:row.distribution_risk,
    weighted_kline_score:clip(.36*eventRanks.get(row.code)+.28*row.candleQuality+.22*row.trend_context+.18*row.emotion_coefficient_240d-.26*row.distribution_risk)}})),
    formula:{formulaSha256:KLINE_FORMULA_SHA256,source:KLINE_STRATEGY_SPEC.source,sourceScriptSha256:KLINE_STRATEGY_SPEC.sourceScriptSha256,window:240,minPeriods:120,visibility:'decision_date_and_earlier_only'}};
}
