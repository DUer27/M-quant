import {readFileSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readCoreSnapshot} from './backtest/core-data.mjs';
import {readSupplement,syncFingerprint} from './paper-screen-reference.mjs';
import {warehousePath} from './warehouse-paths.mjs';

const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
export function screenMembership(reference,day,universe='csi300'){
  if(!['csi300','csi500'].includes(universe))return null;
  const record=reference?.memberships?.[day];
  return (reference?.universe?.id===universe||!reference?.universe&&universe==='csi300')&&record&&Array.isArray(record.members)&&record.members.length===(reference?.universe?.expectedMemberCount??300)&&Array.isArray(record.versionDates)&&record.versionDates.length&&record.versionDates.every(value=>validDate(value)&&value<=day)&&record.members.every(row=>typeof row.code==='string'&&/^(sh|sz)\.\d{6}$/.test(row.code)&&validDate(row.updateDate)&&row.updateDate<=day)&&new Set(record.members.map(row=>row.code)).size===record.members.length?record:null;
}

// This is a date preflight. The worker still verifies every published file and input window.
export function createScreenCoverage({projectRoot,now=()=>new Date()}){
  let cache=null,key=null;
  const fingerprint=path=>{try{const s=statSync(path);return [s.size,s.mtimeMs,s.ctimeMs];}catch{return null;}};
  return ()=>{
    const pubFile=warehousePath(projectRoot,'daily'),calendarFile=warehousePath(projectRoot,'calendar');
    const manifestFile=warehousePath(projectRoot,'core','latest-snapshot.json');
    let manifest=null;try{manifest=read(manifestFile);}catch{}
    const snapshotFile=typeof manifest?.snapshotId==='string'&&/^[a-f0-9]{64}$/.test(manifest.snapshotId)?join(projectRoot,'outputs/core-backtest/snapshots',manifest.snapshotId,'data.json'):null;
    // The daily availability boundary is 18:30 in Shanghai. File changes invalidate immediately.
    const cutoffDay=new Date(+now()-(10*60+30)*60000).toISOString().slice(0,10);
    const nextKey=JSON.stringify([manifest?.snapshotId,fingerprint(pubFile),fingerprint(calendarFile),fingerprint(manifestFile),snapshotFile?fingerprint(snapshotFile):null,syncFingerprint(projectRoot,fingerprint),cutoffDay]);
    if(nextKey===key&&cache)return structuredClone(cache);
    let publication=null,calendar=[],archive=null,sync=null,error=null;
    let publicationHash=null;
    try{
      const bytes=readFileSync(pubFile);
      publication=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
      if(publication.schema!=='mquant.paper-daily-records.v1'||!validDate(publication.target)||!publication.codes||Array.isArray(publication.codes)||typeof publication.codes!=='object')throw Error('已发布日K回执无效');
      publicationHash=createHash('sha256').update(bytes).digest('hex');
    }catch(e){error=e.message;publication=null;}
    try{calendar=read(calendarFile).dates;if(!Array.isArray(calendar)||calendar.some((day,i)=>!validDate(day)||i&&day<=calendar[i-1]))throw Error('交易日历无效');}catch(e){error=e.message;calendar=[];}
    try{sync=readSupplement(projectRoot);}catch(e){error=e.message;}
    try{archive=readCoreSnapshot(projectRoot);}catch(e){if(!sync)error=e.message;}
    const availableDates=[];
    if(publication&&(archive||sync)&&calendar.length){
      const sessions=new Set([...Object.keys(archive?.snapshot.memberships||{}),...Object.keys(sync?.snapshot.memberships||{})]);
      for(const day of [...sessions].sort().reverse()){
        const saved=sync?.snapshot.memberships[day]?sync:archive;
        const reference=saved.snapshot;
        if(day>publication.target||!calendar.includes(day)||+now()<Date.parse(day+'T18:30:00+08:00'))continue;
        const membership=screenMembership(reference,day);if(!membership)continue;
        let eligible=0;
        for(const member of membership.members){
          const code=member.code.split('.')[1],stock=reference.stocks?.[code],receipt=publication.codes[code];
          if(!stock||!Array.isArray(stock.bars)||!Array.isArray(stock.adjustments)||!(stock.evidence?.adjustments?.parameters?.end_date>=day)||receipt?.code!==code||!(receipt.checked_through>=day&&receipt.data_date>=day))continue;
          const rows=stock.bars.filter(row=>row.date<=day),last=rows.at(-1);
          if(rows.length>=121&&last?.date===day&&last.tradestatus==='1'&&last.isST==='0')eligible++;
        }
        if(eligible>=80)availableDates.push({date:day,referenceEligible:eligible,referenceId:saved.manifest.snapshotId,source:saved===sync?'paper-daily':'archive'});
      }
    }
    const latestAvailableDate=availableDates[0]?.date||null,publishedThrough=publication?.target||null;
    const adjustedThrough=[manifest?.period?.end,sync?.manifest.period.end].filter(Boolean).sort().at(-1)||null;
    const referenceId=availableDates[0]?.referenceId||null;
    cache={publishedThrough,adjustedThrough,latestAvailableDate,availableDates,referenceId,universe:'原策略沪深300历史成分',historicalOnly:!!latestAvailableDate&&latestAvailableDate<publishedThrough,gapTradingDays:latestAvailableDate&&publishedThrough?calendar.filter(day=>day>latestAvailableDate&&day<=publishedThrough).length:null,error,
      dateBasis:{frequency:'daily',window:240,minPeriods:120,minBars:121,signalTiming:'after_close',nextSessionExecution:true,source:'outputs/sources/joinquant/scripts/m_quant_emotion_weighted_kline_strategy_backtest.py',note:'日期是已完成日K的信号截面。原策略采用20/60/120/240日窗口；收盘后计算，之后的交易日才可执行。该口径不限制一天内的委托次数。'}};
    cache.publicationHash=publicationHash;
    key=nextKey;return structuredClone(cache);
  };
}
