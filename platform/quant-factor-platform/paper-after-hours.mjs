// Supplemental fixed-price after-hours fields; daily prices/totals stay immutable.
import {readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {classifyAfterHours,summarizeAfterHours,aggregateAfterHours} from './after-hours-policy.mjs';

export const AFTER_HOURS_SOURCE='sina.KC_MarketDataService.getKLineData';
const validDay=d=>typeof d==='string'&&/^2026-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
const nonnegative=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;

export function validateAfterHours(saved,code) {
  if(saved?.schema!=='mquant.after-hours.v1'||saved.code!==code||saved.year!==2026||saved.source!==AFTER_HOURS_SOURCE||saved.status!=='ok'||saved.adjust!=='none'||saved.volume_unit!=='shares'||saved.amount_unit!=='yuan'||!validDay(saved.as_of)||!Array.isArray(saved.rows)||saved.rows.length>260)throw Error('盘后文件代码、来源或单位无效');
  const rows=new Map();let previous='';
  for(const row of saved.rows) {
    if(!validDay(row.date)||row.date<=previous||row.date>saved.as_of||!Number.isSafeInteger(row.volume_shares)||row.volume_shares<0||!nonnegative(row.amount_yuan)||!nonnegative(row.unadjusted_close)||row.unadjusted_close<=0||(row.volume_shares===0)!==(row.amount_yuan===0)||Math.abs(row.volume_shares*row.unadjusted_close-row.amount_yuan)>1.01)throw Error('盘后记录日期、数值或量额关系无效');
    previous=row.date;rows.set(row.date,row);
  }
  return rows;
}

export function createAfterHoursOverlay({runtimeRoot}) {
  const cache=new Map();
  function read(code) {
    if(!/^\d{6}$/.test(code))throw Error('盘后股票代码无效');
    const path=join(runtimeRoot,'after-hours/2026',code+'.json');
    try {
      const stat=statSync(path);
      if(stat.size>1024*1024)throw Error('盘后数据文件过大');
      const stamp=stat.mtimeMs+':'+stat.size,prior=cache.get(code);
      if(prior?.stamp===stamp)return prior;
      const saved=JSON.parse(readFileSync(path,'utf8')),rows=validateAfterHours(saved,code);
      const result={stamp,rows,saved};
      if(cache.size>=128)cache.delete(cache.keys().next().value);
      cache.set(code,result);return result;
    } catch(error) {cache.delete(code);if(error.code==='ENOENT')return null;throw error;}
  }
  return function overlay(feed) {
    const warnings=[];let displayed=0;
    for(const stock of feed.symbols||[]) {
      if(!stock.day?.length)continue;
      let supplemental;
      try {supplemental=read(stock.code);}catch(error){warnings.push(stock.code+' 盘后补充未载入：'+error.message);continue;}
      if(!supplemental)continue;
      const {saved,rows}=supplemental;
      const adjust=stock.provenance?.dailyAdjust||stock.provenance?.adjust;
      let known=0,conflicts=0;
      stock.day=stock.day.map(bar=>{
        const extra=rows.get(bar.d);if(!extra)return bar;
        const volume=extra.volume_shares/100,amount=extra.amount_yuan;
        if(adjust==='none'&&Math.abs(bar.c-extra.unadjusted_close)>.011||bar.afterHoursVolume!=null&&Math.abs(bar.afterHoursVolume-volume)>1e-8||bar.afterHoursAmount!=null&&Math.abs(bar.afterHoursAmount-amount)>.01){conflicts++;return bar;}
        known++;
        return {...bar,afterHoursVolume:bar.afterHoursVolume??volume,afterHoursAmount:bar.afterHoursAmount??amount};
      });
      if(feed.meta?.mode==='a-share-unified')stock.day=stock.day.map(row=>classifyAfterHours(stock.code,row));
      // Prebuilt month bars must obey the same unknown-propagation rule as the UI.
      if(stock.monthly?.length)stock.monthly=stock.monthly.map(month=>{
        const days=stock.day.filter(bar=>bar.d.slice(0,7)===month.d.slice(0,7));
        if(days.length&&feed.meta?.mode==='a-share-unified')return {...month,...aggregateAfterHours(days)};
        if(!days.length||days.some(bar=>bar.afterHoursVolume==null||bar.afterHoursAmount==null))return {...month,afterHoursVolume:null,afterHoursAmount:null};
        return {...month,afterHoursVolume:days.reduce((sum,bar)=>sum+bar.afterHoursVolume,0),afterHoursAmount:days.reduce((sum,bar)=>sum+bar.afterHoursAmount,0)};
      });
      stock.provenance={...stock.provenance,afterHoursSource:saved.source,afterHoursReceivedAt:saved.received_at,
        afterHoursAsOf:saved.as_of,afterHoursCoverage:{known,total:stock.day.filter(bar=>bar.d.startsWith('2026-')).length,sourceRows:rows.size,conflicts}};
      if(feed.meta?.mode==='a-share-unified'){
        stock.provenance.historyAfterHoursCoverage=summarizeAfterHours(stock.day);
        stock.provenance.afterHoursCoverage={...stock.provenance.afterHoursCoverage,...summarizeAfterHours(stock.day.filter(bar=>bar.d.startsWith('2026-')))};
      }
      displayed+=known;
      if(conflicts)warnings.push(stock.code+' 有'+conflicts+'条盘后补充与现有记录冲突，保留原行情。');
    }
    feed.meta={...feed.meta,afterHours:{source:AFTER_HOURS_SOURCE,displayedRows:displayed,year:2026},
      warnings:[...new Set([...(feed.meta?.warnings||[]),...warnings,...(displayed?['盘后量额来自新浪独立pv/pa字段，按原始不复权成交口径核验；量为手、额为元，不再加进日成交总量。日K复权不改盘后量额。缺失保持未提供；合并历史长周期在适用日均已提供时合计。']:[])])]};
    return feed;
  };
}
