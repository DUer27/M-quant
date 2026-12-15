import {warehousePath} from './warehouse-paths.mjs';
// A single as-of universe and price window. Reopen for each decision date, including rebalances.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {digest,publicationPath,validDate,withDailyReader} from './daily-warehouse.mjs';
import {referenceForDay,joinPaperRows,paperWindow,verifySupplement} from './paper-screen-reference.mjs';
import {screenMembership} from './paper-screen-coverage.mjs';

export function withIndexWindow({projectRoot,universe,asOf,sessions,now=new Date(),useIndex},consume){
  if(!['csi300','csi500'].includes(universe)||!Number.isInteger(sessions)||sessions<1||sessions>20000)
    throw Error('指数范围或交易日窗口无效');
  const runtime=warehousePath(projectRoot,'market'),pubFile=publicationPath(runtime);
  const pubBytes=readFileSync(pubFile),pub=JSON.parse(pubBytes),publicationHash=digest(pubBytes);
  if(pub.schema!=='mquant.paper-daily-records.v1'||!pub.codes||typeof pub.codes!=='object'||Array.isArray(pub.codes)||
    !validDate(pub.target)||Object.keys(pub.codes).length>8000)throw Error('没有有效的已发布股票日线回执');
  const calendarFile=join(runtime,'calendar.json'),calendarBytes=readFileSync(calendarFile);
  const calendar=JSON.parse(calendarBytes).dates,calendarHash=digest(calendarBytes);
  if(!Array.isArray(calendar)||calendar.some((day,i)=>!validDate(day)||i&&day<=calendar[i-1]))throw Error('交易日历缺失、无序或重复');
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(now));
  if(pub.target>today||+new Date(now)<Date.parse(pub.target+'T16:30:00+08:00'))throw Error('目标日线尚未闭合，不使用当日未完成行情');
  if(!calendar.includes(pub.target))throw Error('发布目标日期不在已知交易日历中');
  const dataDate=asOf??pub.target;
  if(dataDate>pub.target||!calendar.includes(dataDate))throw Error('筛选日期超出已发布行情或不属于已知交易日');
  if(+new Date(now)<Date.parse(dataDate+'T18:30:00+08:00'))throw Error('原策略收盘后因子可见时间尚未到达');
  const nextSession=calendar.find(day=>day>dataDate)||null;
  let reference=null,referenceId=null;
  try{
    const data=referenceForDay(projectRoot,dataDate,universe);
    reference=data.snapshot;referenceId=data.manifest.snapshotId;
  }catch(error){if(error.code!=='ENOENT'||universe!=='csi300')throw error;}
  const fromPaper=reference?.schema==='paper.screen-reference.v1';
  const expected=calendar.filter(day=>day<=dataDate).slice(-sessions);
  const membership=screenMembership(reference,dataDate,universe);
  if(!membership&&universe==='csi500')throw Error('中证500当日成分未通过核验');
  const members=new Set((membership?.members||[]).map(row=>row.code.slice(3)));
  const result=withDailyReader({runtime,publication:pub,publicationHash,today,useIndex},reader=>{
    function get(code){
      if(!members.has(code))throw Error('不属于当日已核验成分');
      const receipt=pub.codes[code],meta=reference.stocks?.[code];
      if(receipt?.code!==code||!validDate(receipt.checked_through))throw Error('缺少筛选日已发布行情');
      const saved=reader.get(code,{start:fromPaper?expected[0]:undefined,end:dataDate});
      if(!meta||typeof meta.evidence?.adjustments?.parameters?.end_date!=='string'||
        meta.evidence.adjustments.parameters.end_date<dataDate||!Array.isArray(meta.adjustments))throw Error('原策略复权/状态证据未覆盖筛选日');
      // Archived research uses its frozen OHLCV. Current Baostock supplies states, not replacement prices.
      const window=fromPaper?paperWindow(meta,saved.rows,expected,code):null;
      // The approved price may predate the decision day only when every subsequent
      // session has explicit suspension evidence. A suspension never advances the price receipt.
      if(receipt.checked_through<dataDate){
        const halted=new Set(window?.suspensions);
        if(!calendar.includes(receipt.checked_through)||
          calendar.some(day=>day>receipt.checked_through&&day<=dataDate&&!halted.has(day)))
          throw Error('缺少筛选日已发布行情或连续停牌证据');
      }
      const visible=window?.rows||saved.rows.slice(-sessions);
      const raw=fromPaper?joinPaperRows(meta,visible,code):meta.bars.filter(row=>row.date<=dataDate);
      const adjustments=meta.adjustments.filter(event=>event.dividOperateDate<=dataDate);
      return {visible,raw,suspensions:window?.suspensions,security:meta.security,name:meta.name,adjustments};
    }
    return consume({dataDate,nextSession,expected,fromPaper,members,receipts:pub.codes,get,stats:reader.stats,
      publicationHash,calendarHash,referenceId});
  });
  if(digest(readFileSync(pubFile))!==publicationHash||digest(readFileSync(calendarFile))!==calendarHash)
    throw Error('筛选期间发布数据或日历变化，请重新运行');
  if(fromPaper)verifySupplement(projectRoot,universe,referenceId,reference.period.end);
  else if(referenceId&&referenceForDay(projectRoot,dataDate,universe).manifest.snapshotId!==referenceId)
    throw Error('原策略复权证据在筛选期间变化');
  return result;
}
