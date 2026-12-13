import {readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

export const chinaDay=time=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(time));
const fail=message=>{throw Object.assign(Error(message),{code:'LIVE_HISTORY_BLOCKED',status:409});};
export function liveCalendar(projectRoot){
  let dates;try{dates=JSON.parse(readFileSync(join(projectRoot,'outputs/live-market-data/calendar.json'),'utf8').replace(/^\uFEFF/,'')).dates;}catch{fail('缺少真实交易日历，请先更新行情日历');}
  if(!Array.isArray(dates)||!dates.length||dates.some((date,i)=>!/^\d{4}-\d{2}-\d{2}$/.test(date)||i&&date<=dates[i-1]))fail('交易日历无效或重复');
  return dates;
}
export function prepareLiveHistories({projectRoot,codes,sessionDate,parseCsv,calendar=liveCalendar(projectRoot)}){
  if(typeof parseCsv!=='function')fail('历史CSV读取器未接入');
  const index=calendar.indexOf(sessionDate);if(index<250)fail('真实交易日历不足以确认250根预热及目标交易日');
  const expected=calendar.slice(index-250,index),previous=expected.at(-1),histories={},sources={};
  for(const code of codes){
    if(typeof code!=='string'||!/^(00|30|60)\d{4}$/.test(code))fail('当前真实通道只支持沪深普通股票代码');
    const base=join(projectRoot,'outputs/live-market-data/cache',code);
    let metadata,bytes;try{if(statSync(base+'.csv').size>4e6)fail(code+'历史文件过大');metadata=JSON.parse(readFileSync(base+'.json','utf8'));bytes=readFileSync(base+'.csv','utf8');}catch(error){if(error.code==='LIVE_HISTORY_BLOCKED')throw error;fail(code+'缺少滚动历史，请先在数据采集中心更新该股日线');}
    if(metadata.adjust!=='qfq'||!['sina.daily.qfq','eastmoney.daily.qfq','tencent.daily.qfq'].includes(metadata.source))fail(code+'历史复权或来源口径不明确');
    const rows=parseCsv(bytes).filter(row=>row.date<sessionDate),byDate=new Map();
    for(const row of rows){if(byDate.has(row.date))fail(code+'历史日期重复');byDate.set(row.date,row);}
    histories[code]=expected.map(date=>{
      const row=byDate.get(date);if(!row||row.code!==code||row.adjust!=='qfq'||row.source!==metadata.source)fail(code+'缺少'+date+'同口径的已完成日线；停牌或缺失不能补造');
      const bar={date};for(const key of ['open','high','low','close','volume','amount']){const value=row[key];if(value===''||value==null||!Number.isFinite(Number(value))||Number(value)<0||(!['volume','amount'].includes(key)&&Number(value)<=0))fail(code+' '+date+'缺少有效'+key);bar[key]=Number(value);}
      bar.volume*=100; // 既有qfq采集契约保存手，实时报价保存股。
      if(bar.high<Math.max(bar.open,bar.low,bar.close)||bar.low>Math.min(bar.open,bar.high,bar.close))fail(code+'历史OHLC关系无效');return bar;
    });
    sources[code]={source:metadata.source,adjust:'qfq',asOf:previous,observations:250,sha256:createHash('sha256').update(JSON.stringify(histories[code])).digest('hex')};
  }
  return {sessionDate,previousSession:previous,histories,sources,historyHash:createHash('sha256').update(JSON.stringify({sessionDate,histories,sources})).digest('hex')};
}

export function appendLiveQuotes(prepared,batch,{codes,provider,now}){
  const day=chinaDay(now),main=batch?.providers?.find(p=>p.provider===provider),peer=batch?.providers?.find(p=>p.provider!==provider&&['sina','tencent'].includes(p.provider));
  if(prepared.sessionDate!==day)fail('预热日期与当前交易日不同，请重新准备最新历史');
  const histories={},turnover={},sourceTimes={};
  for(const code of codes){
    const quote=main?.data?.find(row=>row.code===code),cross=peer?.data?.find(row=>row.code===code),time=Date.parse(quote?.source_time),age=Date.parse(now)-time;
    if(!quote||!cross||!Number.isFinite(age)||age< -2000||age>15000||chinaDay(time)!==day||Math.abs(time-Date.parse(cross.source_time))>3000)fail(code+'最新双源报价尚未完整到齐或已经过期');
    const history=prepared.histories[code];if(Math.abs(history.at(-1).close-quote.previous_close)>.021)fail(code+'前复权历史与实时昨收不一致，可能发生复权变化，需重新更新历史');
    const current={date:day,open:quote.open,high:quote.high,low:quote.low,close:quote.last,volume:quote.volume_shares,amount:quote.amount_yuan};
    if(Object.entries(current).some(([k,v])=>k!=='date'&&(typeof v!=='number'||!Number.isFinite(v)||v<0||(!['volume','amount'].includes(k)&&v<=0)))||current.high<Math.max(current.open,current.low,current.close)||current.low>Math.min(current.open,current.high,current.close))fail(code+'当前OHLCV或金额无效');
    const tencent=provider==='tencent'?quote:cross;turnover[code]=tencent.turnover_pct;
    histories[code]=[...history,current];sourceTimes[code]=quote.source_time;
  }
  return {histories,turnover,sourceTimes,sessionDate:day};
}
