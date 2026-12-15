import {classifyAfterHours} from './after-hours-policy.mjs';

export const UNIFIED_PROVIDER='mquant.unified.daily.raw';
const day=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
const numeric=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const optional=v=>v==null||numeric(v);
const signedOptional=v=>v==null||typeof v==='number'&&Number.isFinite(v);

export function validateDailyHeader(saved,code,today,closedThrough) {
  const closed=closedThrough&&day(closedThrough)&&closedThrough<=today?closedThrough:new Date(Date.parse(today)-86400000).toISOString().slice(0,10);
  if(saved?.schema!=='mquant.unified-history.v1'||saved.provider!==UNIFIED_PROVIDER||saved.code!==code||saved.adjust!=='none'||saved.volume_unit!=='shares'||saved.amount_unit!=='yuan'||!day(saved.as_of)||saved.as_of>closed||!Number.isSafeInteger(saved.count)||saved.count<1||saved.count>20000)throw Error('合并历史的代码、复权、单位、闭合日期或条数无效');
}

export function validateUnifiedHistory(saved,code,today,{closedThrough=null,checkOnly=false}={}) {
  validateDailyHeader(saved,code,today,closedThrough);
  if(!Array.isArray(saved.rows)||saved.count!==saved.rows.length)throw Error('合并历史的记录条数无效');
  let previous='';
  const result=[];
  for(const row of saved.rows){
    if(!day(row.d)||row.d<=previous||row.d>saved.as_of||row.d<saved.target_start||!['o','h','l','c'].every(k=>numeric(row[k])&&row[k]>0)||row.h<Math.max(row.o,row.c,row.l)-1e-8||row.l>Math.min(row.o,row.c)+1e-8||!Number.isSafeInteger(row.volume_shares)||row.volume_shares<0||!optional(row.amount)||!optional(row.turnoverRate))throw Error('合并日K存在日期、OHLC或成交量错误');
    previous=row.d;
    if(!signedOptional(row.change_amount)||!signedOptional(row.change_pct)||!optional(row.amplitude_pct)||row.previous_close!=null&&(!numeric(row.previous_close)||row.previous_close<=0))throw Error('合并日K的前收、涨跌或振幅无效');
    const pv=row.after_hours_volume_shares,pa=row.afterHoursAmount;
    if((pv==null)!==(pa==null)||pv!=null&&(!Number.isSafeInteger(pv)||pv<0||!numeric(pa)||(pv===0)!==(pa===0)||Math.abs(pv*row.c-pa)>1.01))throw Error('合并盘后量额单位或价格关系错误');
    if(checkOnly)continue;
    result.push(dailyCandle(code,row));
  }
  return checkOnly?saved.rows:result;
}


// Reuse the chart's shares-to-lots conversion on a verified slice without constructing a chart.
export function dailyCandle(code,row){
  const pv=row.after_hours_volume_shares,pa=row.afterHoursAmount;
  return classifyAfterHours(code,{d:row.d,o:row.o,h:row.h,l:row.l,c:row.c,v:row.volume_shares/100,amount:row.amount??null,
      ...(row.turnoverRate==null?{}:{turnoverRate:row.turnoverRate}),...(pv==null?{}:{afterHoursVolume:pv/100,afterHoursAmount:pa}),
      ...(row.previous_close==null?{}:{referenceClose:row.previous_close}),...(row.change_amount==null?{}:{changeAmount:row.change_amount}),
      ...(row.change_pct==null?{}:{changePct:row.change_pct}),...(row.amplitude_pct==null?{}:{amplitudePct:row.amplitude_pct})});
}
