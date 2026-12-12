import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {parentPort,workerData} from 'node:worker_threads';
import {readCoreSnapshot} from './core-data.mjs';
import {readDailyUpdate} from '../paper-daily-update.mjs';
import {validateUnifiedHistory} from '../paper-unified-history.mjs';
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const invalid=message=>Object.assign(Error(message),{status:400});
export function validateGapQuery(input={}){
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['start','end','scope'].includes(key)))throw invalid('不接受未知审计参数或客户端文件路径');
  const day=value=>typeof value==='string'&&/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
  if(!day(input.start)||!day(input.end)||input.start>input.end||Date.parse(input.end)-Date.parse(input.start)>370*86400000)throw invalid('请选择有效日期，审计范围不超过370天');
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
  if(input.end>today)throw invalid('结束日期不能晚于上海当日');
  const scope=input.scope||'published';if(!['published','csi300'].includes(scope))throw invalid('股票范围无效');
  return {start:input.start,end:input.end,scope};
}
export function runGapAudit({projectRoot,query,id=crypto.randomUUID(),onProgress=()=>{}}){
  const {start,end,scope}=validateGapQuery(query),runtime=path.join(projectRoot,'outputs/live-market-data');
  const pubFile=path.join(runtime,'paper-market/daily-records.json'),pubBytes=fs.readFileSync(pubFile),pub=JSON.parse(pubBytes);
  if(pub.schema!=='mquant.paper-daily-records.v1'||!pub.codes||!Object.keys(pub.codes).length)throw Error('没有有效的本机已发布日K回执');
  let reference=null,manifest=null,metadataError=null;
  try{const read=readCoreSnapshot(projectRoot);reference=read.snapshot;manifest=read.manifest;}catch(error){metadataError=error.message;}
  if(scope==='csi300'&&!reference)throw Error('原沪深300审计快照不可用');
  const codes=(scope==='published'?Object.keys(pub.codes):Object.keys(reference.stocks)).sort();
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
  const dates=[];for(let d=new Date(start+'T00:00:00Z');d.toISOString().slice(0,10)<=end;d.setUTCDate(d.getUTCDate()+1)){if(d.getUTCDay()!==0&&d.getUTCDay()!==6)dates.push(d.toISOString().slice(0,10));}
  if(!dates.length)throw invalid('所选区间没有工作日候选，请调整日期');
  const calendar=new Set(reference?.calendar||[]),benchmark=new Set((reference?.benchmark||[]).map(row=>row.date));
  const matrix=Object.fromEntries(dates.map(date=>[date,{date,present:0,missing:0,unreadable:0,receiptThrough:0,historicalStateRows:0,previousCloseRows:0,corporateActionEvidence:0,membershipAudited:!!reference?.memberships?.[date],calendarAudited:calendar.has(date),benchmarkAudited:benchmark.has(date),afterPublicationTarget:date>pub.target}]));
  const stocks=[];onProgress({processed:0,total:codes.length});
  for(const code of codes){
    const receipt=pub.codes[code],meta=reference?.stocks?.[code];
    const row={code,name:meta?.name||receipt?.name||'',firstDate:null,lastDate:null,checkedThrough:receipt?.checked_through||null,missing:[],error:null,metadataState:'not_audited',knownHistoricalMember:!!meta};
    try{
      if(!/^\d{6}$/.test(code))throw Error('发布回执中的股票代码无效');
      if(!receipt)throw Error('缺少发布回执');
      const baseFile=path.join(runtime,'unified-history',code+'.json');let base=null,baseHash=null;
      if(fs.existsSync(baseFile)){const bytes=fs.readFileSync(baseFile);base=JSON.parse(bytes);baseHash=hash(bytes);}
      if(baseHash!==receipt.fingerprint?.base)throw Error('基包SHA与发布回执不一致');
      const history=readDailyUpdate(runtime,code,base,{fingerprint:receipt.fingerprint});validateUnifiedHistory(history,code,today,{closedThrough:pub.target});
      if(receipt.code!==code||receipt.rows!==history.rows.length||receipt.data_date!==history.rows.at(-1)?.d)throw Error('发布回执与实际股票、行数或末日不符');
      row.name||=history.name||'';row.firstDate=history.rows[0]?.d||null;row.lastDate=history.rows.at(-1)?.d||null;
      const actual=new Set(history.rows.map(item=>item.d)),metaRows=new Map((meta?.bars||[]).map(item=>[item.date,item]));
      let covered=!!meta;
      for(const date of dates){
        const d=matrix[date];if(actual.has(date))d.present++;else{d.missing++;row.missing.push(date);}if(receipt.checked_through>=date)d.receiptThrough++;
        const b=metaRows.get(date),status=!!b&&['0','1'].includes(b.tradestatus)&&['0','1'].includes(b.isST);
        if(status)d.historicalStateRows++;if(b&&b.preclose!=null&&b.preclose!==''&&Number.isFinite(Number(b.preclose))&&Number(b.preclose)>0)d.previousCloseRows++;
        const actionEnd=meta?.evidence?.adjustments?.parameters?.end_date;if(actionEnd>=date)d.corporateActionEvidence++;
        if(!status||!d.calendarAudited||!d.benchmarkAudited||!d.membershipAudited||!(actionEnd>=date))covered=false;
      }
      row.metadataState=covered?'reference_rows_present_requires_admission':'not_audited';
    }catch(error){row.error=error.message;for(const date of dates)matrix[date].unreadable++;}
    stocks.push(row);if(stocks.length%50===0||stocks.length===codes.length)onProgress({processed:stocks.length,total:codes.length});
  }
  let metadataStable=true;if(manifest){try{metadataStable=readCoreSnapshot(projectRoot).manifest.snapshotId===manifest.snapshotId;}catch{metadataStable=false;}}
  const counts={stocks:stocks.length,readable:stocks.filter(row=>!row.error).length,errors:stocks.filter(row=>row.error).length,stocksWithMissing:stocks.filter(row=>row.missing.length).length,missingStockDays:stocks.reduce((n,row)=>n+row.missing.length,0),metadataUncovered:stocks.filter(row=>row.metadataState==='not_audited').length,priceComplete:stocks.filter(row=>!row.error&&!row.missing.length).length};
  return {schema:'mquant.gap-audit.v1',id,finishedAt:new Date().toISOString(),range:{start,end,dateBasis:'weekday_candidates_unverified'},scope,publication:{target:pub.target,published:Object.keys(pub.codes).length,latestVerified:pub.last_codes?.length||0,sha256:hash(pubBytes)},metadata:{snapshotId:manifest?.snapshotId||null,period:reference?.period||null,error:metadataError,admissionGranted:false},counts,matrix:Object.values(matrix),stocks,checks:{publicationStable:hash(fs.readFileSync(pubFile))===hash(pubBytes),metadataStable,matrixAccounting:Object.values(matrix).every(row=>row.present+row.missing+row.unreadable===codes.length)}};
}
if(parentPort&&workerData?.kind==='gap-audit'){try{parentPort.postMessage({type:'result',result:runGapAudit({...workerData,onProgress:progress=>parentPort.postMessage({type:'progress',progress})})});}catch(error){parentPort.postMessage({type:'failure',message:error.message});}}
