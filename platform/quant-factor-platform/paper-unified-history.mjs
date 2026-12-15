import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {summarizeAfterHours,aggregateAfterHours,AFTER_HOURS_POLICY_VERSION} from './after-hours-policy.mjs';
import {digest,publicationPath,withDailyReader} from './daily-warehouse.mjs';
import {warehousePath} from './warehouse-paths.mjs';
import {expectedDailyDate} from './market-data.mjs';

import {UNIFIED_PROVIDER,validateUnifiedHistory} from './daily-history-contract.mjs';
export {UNIFIED_PROVIDER,validateUnifiedHistory};

export function aggregateUnifiedMonths(rows) {
  const months=new Map(),members=new Map(),extras=['amount','turnoverRate','afterHoursVolume','afterHoursAmount'];
  for(const row of rows){
    const key=row.d.slice(0,7),old=months.get(key);
    if(!members.has(key))members.set(key,[]);
    members.get(key).push(row);
    if(!old){months.set(key,{...row,_volumeShares:Math.round(row.v*100)});continue;}
    old.h=Math.max(old.h,row.h);old.l=Math.min(old.l,row.l);old.c=row.c;old.v+=row.v;
    old._volumeShares+=Math.round(row.v*100);
    for(const field of extras)old[field]=old[field]==null||row[field]==null?null:old[field]+row[field];
  }
  return [...months.values()].map(({_volumeShares,...row})=>{
    const reference=row.referenceClose;
    const classified=members.get(row.d.slice(0,7));
    return {...row,...(classified.every(r=>r.afterHoursStatus)?aggregateAfterHours(classified):{}),v:_volumeShares/100,changeAmount:reference>0?row.c-reference:null,
      changePct:reference>0?(row.c/reference-1)*100:null,amplitudePct:reference>0?(row.h-row.l)/reference*100:null};
  });
}

export function createUnifiedHistory({projectRoot,runtimeRoot,now=()=>new Date()}) {
  function get(code,{codes}={}) {
    const library=JSON.parse(readFileSync(warehousePath(projectRoot,'library'),'utf8').replace(/^\uFEFF/,''));
    if(code!=null&&(typeof code!=='string'||!/^\d{6}$/.test(code)))throw Error('股票代码须为6位数字');
    let publication=null,publicationHash=null;
    try{const bytes=readFileSync(publicationPath(runtimeRoot));publication=JSON.parse(bytes);publicationHash=digest(bytes);}catch(error){if(error.code!=='ENOENT')throw error;}
    if(publication){
      if(publication.schema!=='mquant.paper-daily-records.v1'||!publication.codes||typeof publication.codes!=='object'||Array.isArray(publication.codes)||!Array.isArray(publication.last_codes)||publication.last_codes.length>8000)throw Error('模拟盘日K记录索引无效');
    }
    const publishedCodes=new Set((publication?.last_codes||[]).filter(c=>/^\d{6}$/.test(c)&&publication.codes[c])),ordered=publication?[...library.stocks.filter(s=>publishedCodes.has(s.code)),...library.stocks.filter(s=>!publishedCodes.has(s.code)&&(s.daily||s.quote))]:library.stocks.filter(s=>s.daily||s.quote);
    if(codes!==undefined&&(!Array.isArray(codes)||!codes.length||codes.length>50||new Set(codes).size!==codes.length||codes.some(c=>typeof c!=='string'||!/^\d{6}$/.test(c))))throw Error('策略历史股票池须为1—50只股票');
    const stocks=codes?library.stocks.filter(s=>codes.includes(s.code)):code==null?ordered.slice(0,100):library.stocks.filter(s=>s.code===code);
    if(!stocks.length)throw Error('该股票不在当前A股主表中');
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now()),symbols=[],unavailable=[],warnings=[];
    let closedThrough=null;try{const calendar=JSON.parse(readFileSync(join(runtimeRoot,'calendar.json'),'utf8'));closedThrough=expectedDailyDate(calendar.dates||[],now(),'16:30');}catch{}
    withDailyReader({runtime:runtimeRoot,publication,publicationHash,today,closedThrough},reader=>{
      for(const stock of stocks){
        try{
          const receipt=publication?.codes[stock.code];
          const saved=reader.get(stock.code,{chart:true});
          const daily=validateUnifiedHistory(saved,stock.code,today,{closedThrough});
          const months=aggregateUnifiedMonths(daily),first=daily[0],last=daily.at(-1),prior=daily.at(-2);
          const sources=[...new Set(saved.rows.map(r=>r.source))].sort();
          const firstGap=(Date.parse(first.d)-Date.parse(saved.target_start))/86400000;
          symbols.push({code:stock.code,name:stock.name,tag:'全A合并历史',type:'stock',dp:2,tick:.01,prevClose:prior?.c??last.referenceClose??last.c,
            quote:{last:last.c,open:last.o,high:last.h,low:last.l,volume:last.v,amount:last.amount,volRatio:null},day:daily,monthly:months,min:[],depth:{asks:[],bids:[]},
            provenance:{daily:UNIFIED_PROVIDER,quote:'historical.close',adjust:'none',sourceDate:last.d,sourceTime:null,receivedAt:null,
              historyStart:first.d,dailyAsOf:last.d,historyBars:daily.length,historyTargetStart:saved.target_start,historyComplete:firstGap>=0&&firstGap<=7,
              historySources:sources,historyAfterHoursCoverage:{...summarizeAfterHours(daily)},afterHoursPolicyVersion:AFTER_HOURS_POLICY_VERSION,historyConflicts:saved.conflicts?.length||0,
              monthlyBars:months.length,missingAmount:daily.filter(r=>r.amount==null).length,missingTurnover:daily.filter(r=>r.turnoverRate==null).length,
              strategyEligible:false,closureVerified:false}});
          if(saved.daily_update)symbols.at(-1).provenance.dailyUpdate=saved.daily_update;
          if(receipt)symbols.at(-1).provenance.dailyCollection={runId:receipt.run_id,checkedThrough:receipt.checked_through,checkedAt:receipt.checked_at,reused:receipt.reused,evidence:receipt.evidence};
          if(receipt&&receipt.run_id!==publication.last_run)warnings.push(stock.code+' 本轮未更新发布，继续读取已核验至'+receipt.checked_through+'的历史版本。');
          if(saved.conflicts?.length)warnings.push(stock.code+' 有'+saved.conflicts.length+'项来源差异，采用优先日K并隔离冲突的补充值；详见合并核查报告。');
        }catch(error){unavailable.push({code:stock.code,reason:error.code==='ENOENT'?'尚未构建该股合并历史':error.message});}
      }
    });
    if(!symbols.length)throw Object.assign(Error(unavailable.map(s=>s.code+' '+s.reason).join('；')),{code:'SOURCE_NOT_READY',source:'a-share-unified',status:409});
    return {meta:{schema:'mquant.paper-market.v1',mode:'a-share-unified',source:'全A合并历史 · 日K/月K/盘后量',builtAt:now().toISOString(),poolVersion:library.version,
      requested:library.stocks.length,available:symbols.length,unavailable,executionAllowed:false,
      ...(publication?{publication:{runId:publication.last_run,at:publication.updated_at,target:publication.target,stocks:publishedCodes.size,totalStocks:Object.keys(publication.codes).length},acquisitionRequested:publishedCodes.size}:{}),
      coverage:{daily:symbols.length,total:library.stocks.length},warnings:[
        '新浪独立日线、原始历史与2026日K按股票代码和交易日期核对，统一为不复权；每个日期只保留一根K线。',
        '成交量显示为手（100股），成交额为元；腾讯整手精度与新浪整数股差异只用于核对，原日K量不改写。',
        '周、月、季、年从同一日K序列聚合；盘后仅合计适用交易日，不适用日期不计入缺失；适用日缺少盘后量额时，该周期保持待补采。其他量额字段缺失时该周期保持未提供。',
        '历史起止与实际根数以当前股票为准；新股、停牌及来源缺口不会填造K线。价格及量额缺失不前向填充。',...warnings]},
      defaultSymbol:code||symbols[0].code,watchlist:symbols.map(s=>s.code),ticker:[],symbols};
  }
  return {get};
}
