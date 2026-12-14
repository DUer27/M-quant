// Both local adapters consume the same verified, point-in-time histories.
// Uploaded program text is never executed by the server.
import {parentPort,workerData} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {runMarketScreen} from './paper-market-screen-worker.mjs';

export function scoreMacd(rows){
  if(rows.length<37)return null;
  let fast=rows[0].close,slow=fast,dif=0,dea=0,previous=0;
  for(const bar of rows.slice(1)){
    previous=dif-dea;
    fast+=(bar.close-fast)*2/13;
    slow+=(bar.close-slow)*2/27;
    dif=fast-slow;
    dea+=(dif-dea)*2/10;
  }
  const change=(rows.at(-1).close/rows.at(-2).close-1)*100;
  if(previous>0||!(dif>dea&&dif>0&&change>=1))return null;
  return {dif,dea,previous,change,score:Math.round(dif*1000)/10};
}

function rankMacd(histories,names){
  const candidates=[];
  for(const [code,bars] of Object.entries(histories)){
    const v=scoreMacd(bars);
    if(v)candidates.push({code,name:names[code],score:v.score,macd:v,
      reason:'DIF '+v.dif.toFixed(3)+' 上穿 DEA '+v.dea.toFixed(3)+' · 当日涨幅 '+v.change.toFixed(2)+'%'});
  }
  candidates.sort((a,b)=>b.score-a.score||a.code.localeCompare(b.code));
  const top=candidates.slice(0,50).map((row,i)=>({...row,rank:i+1}));
  const selected=top.filter(r=>/^(00|30|60)\d{4}$/.test(r.code)).map(r=>({...r,target_weight:Math.min(.1,1/top.length)}));
  return {matched:candidates.length,selected,unsupported:top.length-selected.length,excluded:top.filter(r=>!/^(00|30|60)\d{4}$/.test(r.code))};
}

export function computeResearch({projectRoot,day,now}){
  let macd=null;
  const result=runMarketScreen({projectRoot,id:randomUUID(),now,query:{
    strategy_id:'kline_assisted_confirmation',price_basis:'original_adjusted',top_n:30,as_of:day,request_id:'review-'+day
  },onVerifiedHistories:(histories,names)=>{macd=rankMacd(histories,names);}});
  if(!macd||result.provenance.priceSource!=='paper-daily'||!result.analysis.evaluated)
    throw Error(result.blocker||'等待已核验的模拟盘复权日线');
  const {dataDate,nextSession,formula,provenance,universe,matched,selected,unsupported}=result;
  return {dataDate,nextSession,formula,provenance,universe,kline:{matched,selected,unsupported:unsupported.length,excluded:unsupported},macd};
}
if(parentPort&&workerData?.kind==='paper-research'){
  try{parentPort.postMessage({result:computeResearch(workerData)});}
  catch(e){parentPort.postMessage({error:e.message});}
}
