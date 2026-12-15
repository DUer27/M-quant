import {readSupplement,syncFingerprint,screenDirectory} from './paper-screen-reference.mjs';
import {warehousePath} from './warehouse-paths.mjs';
import {readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {Worker,workerData,parentPort} from 'node:worker_threads';
import {paperHash,paperDay} from './paper-execution.mjs';
import {digest,stamp,withDailyReader} from './daily-warehouse.mjs';
import {dailyCandle} from './daily-history-contract.mjs';
import {withIndexWindow} from './index-daily-window.mjs';
import {analyzePaperAccountSetup} from './paper-account-setup.mjs';

const definitions=[
  ['v0','低拥挤反转','五日反转、缩量、收盘修复'],
  ['v1','量能稳定','成交量稳定、低波动、流动性'],
  ['v2','固定名单','固定篮子内按量能稳定排序'],
  ['v2_1','动态池','每日按量能稳定与反转综合排名']
];
const specs=definitions.map(([key,label,rule])=>({key,id:'paper_lcr_'+key,version:'lcr-ohlcv.'+key+(key==='v2_1'?'.2':'.1'),
  origin:'csi500_low_crowding_reversal_index_enhancement_'+key,
  name:'中证500 '+label+' '+key.replace('_','.')+' · 本地量价模拟',
  factors:[rule,'不复权日K','最多10只','单只10%上限'],source:'market-screen'}));
const formulaHash=paperHash(readFileSync(new URL(import.meta.url)));
const csv=warehousePath('', 'csi500');
const daily=warehousePath('', 'daily');
const library=warehousePath('', 'library');
const referenceStamp=root=>paperHash(syncFingerprint(root,stamp,'csi500'));
const calendar=warehousePath('', 'calendar');
const fixed='outputs/sources/joinquant/results/csi500_low_crowding_reversal_index_enhancement_v1_candidate_20260723-001813.json';
const json=s=>JSON.parse(s.replace(/^\uFEFF/,''));
const mean=a=>a.reduce((n,x)=>n+x,0)/a.length;
const deviation=a=>Math.sqrt(mean(a.map(x=>(x-mean(a))**2)));

export function lcrInputs(projectRoot,now){
  const read=file=>readFileSync(join(projectRoot,file),'utf8');
  const publication=read(daily),p=json(publication),dates=json(read(calendar)).dates;
  if(p.schema!=='mquant.paper-daily-records.v1'||!p.last_run||!dates.every((d,i)=>/^\d{4}-\d\d-\d\d$/.test(d)&&(!i||d>dates[i-1])))throw Error('发布回执或日历无效');
  const day=dates.filter(d=>Date.parse(d+'T18:30:00+08:00')<=+now).at(-1),next=dates.find(d=>d>day);
  if(!day||!next||next<paperDay(now)||+now>=Date.parse(next+'T15:00:00+08:00')||day!==p.target)
    throw Error('等待收盘后完整日K发布与下一交易日');
  // Never substitute today's membership for the actual signal date.
  let pool=[],poolSource='unavailable',poolSnapshotId=null,poolIssue=null,excluded=[];
  try{
    const sync=readSupplement(projectRoot,'csi500');
    if(sync){
      const members=sync.snapshot.memberships[day]?.members;
      if(!members)throw Error(day+' 缺少已同步中证500成分，请等待采集中心同步');
      pool=members.map(row=>row.code.slice(3));
      excluded=pool.filter(code=>{
        const state=sync.snapshot.stocks[code].bars.find(bar=>bar.date===day);
        return state?.tradestatus!=='1'||state.isST!=='0';
      });
      poolSource='csi500-sync';
      poolSnapshotId=sync.manifest.snapshotId;
    }else{
      // Compatibility for installations with no sync yet. Never hide a broken or stale snapshot.
      if(existsSync(join(screenDirectory(projectRoot,'csi500'),'snapshots')))
        throw Error('中证500同步清单缺失，请在采集中心重新核验');
      pool=read(csv).trim().split(/\r?\n/).slice(1).map(line=>line.split(',')[0]);
      if(pool.length!==500||new Set(pool).size!==500||pool.some(c=>!/^\d{6}$/.test(c)))throw Error('中证500本地样本名单不完整');
      poolSource='csi500-static';
    }
  }catch(error){
    pool=[];poolIssue=error.code?'中证500成分文件不可用，请检查采集中心同步':error.message;
  }
  let basket=[];
  try{
    const w=json(read(fixed)).latest_selection;
    if(w.date==='2026-06-16'&&w.date<=day&&w.codes.length===15&&new Set(w.codes).size===15&&w.codes.every(c=>/^\d{6}$/.test(c)))basket=w.codes;
  }catch{/* No fallback to the dynamic pool. */}
  const provenance={runId:p.last_run,publicationHash:paperHash(publication),calendarHash:paperHash(dates),
    poolSource,poolSnapshotId,poolHash:paperHash(pool),basketHash:paperHash(basket),formulaHash,priceSource:'paper-daily'};
  return {pool,basket,excluded,poolIssue,day,next,asOfTime:+now,sessions:dates.filter(d=>d<=day).slice(-21),provenance,
    referenceStamp:referenceStamp(projectRoot),libraryStamp:stamp(join(projectRoot,library))};
}

function features(input,symbols){
  const {sessions,day,provenance}=input;
  const rows=[];
  for(const {code,name,day:bars,provenance:src} of symbols){
    const receipt=src?.dailyCollection,b=bars?.slice(-21);
    if(!/^(00|30|60)\d{4}$/.test(code)||!name||/ST|退/i.test(name)||src?.adjust!=='none'||
       receipt?.runId!==provenance.runId||receipt.checkedThrough!==day||b?.length!==21||
       !b.every((x,i)=>x.d===sessions[i]&&[x.c,x.h,x.l,x.v,x.amount].every(v=>Number.isFinite(v)&&v>0)&&
         x.l<=x.c&&x.c<=x.h&&(!i||Math.abs(x.c/b[i-1].c-1)<.21)&&
         (!i||!x.referenceClose||Math.abs(x.referenceClose-b[i-1].c)<.011)))continue;
    const last=b.at(-1),v=b.slice(1).map(x=>x.v),avg=mean(v);
    rows.push({code,name,b,reverse:1-last.c/b.at(-6).c,quiet:1-last.v/avg,
      stability:-deviation(v)/avg,lowVol:-deviation(b.slice(1).map((x,i)=>x.c/b[i].c-1)),
      liquidity:mean(b.slice(1).map(x=>x.amount)),repair:(last.c-last.l)/(last.h-last.l||1)});
  }
  return rows;
}

export function rankLcr(input,symbols,dynamic){
  const rows=features(input,symbols),result={};
  for(const spec of specs){
    const fixedMode=spec.key==='v2',pointInTime=spec.key==='v2_1';
    const codes=pointInTime?dynamic?.codes:fixedMode?input.basket:input.pool;
    if(pointInTime&&(!dynamic?.referenceId||codes?.length!==500||new Set(codes).size!==500)){
      result[spec.id]={eligible:0,selected:[],total:500,reason:dynamic?.reason||'等待当日中证500成分与交易状态核验'};
      continue;
    }
    const candidates=pointInTime?features(input,dynamic.symbols):rows;
    const sample=candidates.filter(r=>codes.includes(r.code)&&(pointInTime||fixedMode||!input.excluded?.includes(r.code))),eligible=sample.length;
    const ranks=(r,k)=>sample.filter(x=>x[k]<r[k]).length/eligible;
    const scored=sample.map(r=>{
      const reversal=.35*ranks(r,'reverse')+.25*ranks(r,'quiet')+.25*r.repair+.15*ranks(r,'liquidity');
      const stable=.4*ranks(r,'stability')+.35*ranks(r,'lowVol')+.25*ranks(r,'liquidity');
      const score=spec.key==='v0'?reversal:spec.key==='v2_1'?(stable+reversal)/2:stable;
      return {code:r.code,name:r.name,score,reason:spec.factors[0]};
    }).sort((a,b)=>b.score-a.score||a.code.localeCompare(b.code));
    const enough=eligible>=(fixedMode?1:250);
    const selected=enough?scored.slice(0,10).map((r,i)=>({...r,rank:i+1,target_weight:.1})):[];
    result[spec.id]={eligible,selected,total:codes.length,inputsHash:paperHash(sample.map(r=>[r.code,r.b]).sort(([a],[b])=>a.localeCompare(b))),
      ...(pointInTime?{referenceId:dynamic.referenceId,poolHash:paperHash(codes)}:{})};
    if(!codes.length)result[spec.id].reason=fixedMode?'固定名单核验未通过':'中证500本地样本名单不完整';
  }
  return result;
}
function symbol(code,name,rows,receipt){
  return {code,name,day:rows.map(row=>dailyCandle(code,row)),provenance:{adjust:'none',
    dailyCollection:{runId:receipt.run_id,checkedThrough:receipt.checked_through}}};
}

// Use one pinned publication per calculation and keep only the 21 required sessions.
// v0/v1 prefer verified membership, v2 its fixed basket, and v2.1 can only use verified daily members.
export function calculateLcr(projectRoot,input){
  const {day,next,sessions,provenance}=input;
  const runtime=warehousePath(projectRoot,'market'),bytes=readFileSync(join(projectRoot,daily));
  const publication=json(bytes.toString('utf8')),publicationHash=digest(bytes);
  if(paperHash(bytes.toString('utf8'))!==provenance.publicationHash||publication.target!==day||
    publication.last_run!==provenance.runId||sessions.length!==21||sessions.at(-1)!==day)
    throw Error('日K发布批次已变化或窗口不足21个交易日');
  const libraryBytes=readFileSync(join(projectRoot,library));
  const stocks=json(libraryBytes.toString('utf8')).stocks;
  const names=new Map(stocks.map(s=>[s.code,s.name]));
  let dynamic;
  try{
    dynamic=withIndexWindow({projectRoot,universe:'csi500',asOf:day,sessions:21,now:input.asOfTime},view=>{
      if(view.publicationHash!==publicationHash||view.nextSession!==next||paperHash(view.expected)!==paperHash(sessions))
        throw Error('动态成分与已发布日K窗口不一致');
      const codes=[...view.members].sort(),symbols=[];
      for(const code of codes){
        const receipt=view.receipts[code];
        if(!names.has(code)||receipt?.run_id!==provenance.runId||receipt.checked_through!==day)continue;
        let price;
        try{price=view.get(code);}catch{continue;}
        if(price.visible.length!==sessions.length||price.suspensions.length||
          price.raw.some(r=>r.tradestatus!=='1')||price.raw.at(-1)?.isST!=='0')continue;
        symbols.push(symbol(code,names.get(code),price.visible,receipt));
      }
      return {codes,symbols,referenceId:view.referenceId};
    });
  }catch{
    dynamic={reason:day+' 中证500当日成分或交易状态尚未通过核验'};
  }
  // Reuse complete, traded windows only. The other strategies keep their own universe and order.
  const verified=new Map(dynamic.symbols?.map(s=>[s.code,s]));
  const symbols=[],all=[...new Set([...input.pool,...input.basket])];
  withDailyReader({runtime,publication,publicationHash,today:day},reader=>{
    for(let i=0;i<all.length;i+=50){
      const group=new Set(all.slice(i,i+50));
      for(const {code,name} of stocks){
        if(!group.has(code))continue;
        if(verified.has(code)){symbols.push(verified.get(code));continue;}
        const receipt=publication.codes[code];
        if(receipt?.run_id!==provenance.runId||receipt.checked_through!==day)continue;
        let saved;
        try{saved=reader.get(code,{start:sessions[0],end:day});}catch{continue;}
        symbols.push(symbol(code,name,saved.rows,receipt));
      }
    }
  });
  const result=rankLcr(input,symbols,dynamic);
  if(dynamic.referenceId)result.paper_lcr_v2_1.libraryHash=digest(libraryBytes);
  if(digest(readFileSync(join(projectRoot,daily)))!==publicationHash||
    paperHash(json(readFileSync(join(projectRoot,calendar),'utf8')).dates)!==provenance.calendarHash||
    stamp(join(projectRoot,library))!==input.libraryStamp||referenceStamp(projectRoot)!==input.referenceStamp)
    throw Error('日K、交易日历、股票名录或成分在计算中变化，等待重算');
  return result;
}
if(workerData?.kind==='lcr-local'){
  try{parentPort.postMessage({result:calculateLcr(workerData.projectRoot,workerData.input)});}
  catch(e){parentPort.postMessage({error:e.message});}
}
function compute(projectRoot,input){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{execArgv:[],workerData:{kind:'lcr-local',projectRoot,input}});
    const timer=setTimeout(()=>{worker.terminate();reject(Error('本地量价计算超时'));},180000);
    worker.once('message',m=>m.error?reject(Error(m.error)):resolve(m.result));
    worker.once('error',reject);
    worker.once('exit',()=>{clearTimeout(timer);reject(Error('本地量价计算中断'));});
  });
}
export function createLcr({projectRoot,now,supplied,calculate=compute,inputs=lcrInputs}){
  let batch,error,pending;
  const handles=id=>specs.some(s=>s.id===id);
  let cached;
  function current(){
    const at=now();
    if(inputs!==lcrInputs)return inputs(projectRoot,at);
    const key=paperHash([[daily,calendar,csv,fixed,library].map(file=>stamp(join(projectRoot,file))),
      stamp(join(screenDirectory(projectRoot,'csi500'),'snapshots')),referenceStamp(projectRoot),Math.floor(+at/60000)]);
    if(cached?.key!==key)cached={key,value:inputs(projectRoot,at)};
    return cached.value;
  }
  const identity=input=>paperHash([input.day,input.next,input.provenance,input.referenceStamp,input.libraryStamp]);
  function binding(input,spec){
    const {poolHash,basketHash,poolSource,poolSnapshotId,...common}=input.provenance;
    const universe=spec.key==='v2_1'?input.referenceStamp:spec.key==='v2'?basketHash:[poolHash,poolSource,poolSnapshotId];
    return paperHash([input.day,input.next,common,input.libraryStamp,universe]);
  }
  async function refresh(){
    if(pending)return pending;
    let input;
    try{input=current();}catch(e){batch=null;error=e.message;return;}
    const key=identity(input);
    if(batch?.key===key)return;
    pending=Promise.resolve().then(()=>calculate(projectRoot,input)).then(result=>{
      if(key!==identity(current()))throw Error('数据已经变化，等待重算');
      const bindings=new Map(specs.map(spec=>[spec.id,binding(input,spec)]));
      batch={result,key,bindings,generated:now().toISOString()};error=null;
      if(input.pool.length||input.basket.length)supplied?.('本地量价计算','不复权日K',input.provenance.runId);
      if(input.pool.length)supplied?.('中证500成分',input.provenance.poolSnapshotId?'同步快照':'本地静态名单',
        input.provenance.poolSnapshotId||input.provenance.poolHash);
    }).catch(e=>{error=e.message;}).finally(()=>{pending=null;});
    return pending;
  }
  function signalFor(spec,input){
    if(!['v2','v2_1'].includes(spec.key)&&input.poolIssue)throw Error(input.poolIssue);
    if(!batch||batch.bindings.get(spec.id)!==binding(input,spec))throw Error(pending?'量价计算中':error||'等待日K检查');
    const {selected,inputsHash,eligible,total,referenceId,poolHash,libraryHash,reason}=batch.result[spec.id];
    if(reason)throw Error(reason);
    if(spec.key==='v2_1'&&!referenceId)throw Error('缺少当日中证500成分证据');
    if(!selected.length)throw Error('可用样本不足 · '+eligible+' / '+total);
    const date=input.next;
    const provenance={...input.provenance};
    if(['v2','v2_1'].includes(spec.key)){delete provenance.poolSource;delete provenance.poolSnapshotId;}
    if(referenceId){
      delete provenance.basketHash;
      Object.assign(provenance,{referenceId,poolHash,libraryHash,universe:'csi500_point_in_time'});
    }else if(spec.key==='v2')delete provenance.poolHash;
    else delete provenance.basketHash;
    const base={schema_version:'signal.v1',strategy_id:spec.id,strategy_version:spec.version,
      signal_date:date,effective_at:date+'T09:30:00+08:00',expires_at:date+'T15:00:00+08:00',
      action:'TARGET_PORTFOLIO',gate_status:'ready_local_paper_watch',
      provenance:{...provenance,inputsHash,source:'local-paper',source_date:input.day},
      metadata:{strategy_name:spec.name,price_basis:'none',selection_date:input.day,signal_frequency:'1d'},
      portfolio:selected.map(r=>({symbol:r.code,rank:r.rank,asset_type:'stock',target_weight:r.target_weight,target_quantity:null}))};
    const signal={...base,generated_at:batch.generated,signal_id:paperHash(base)};
    analyzePaperAccountSetup({mode:'external',allocation_scale:1},{signal,now:now()});
    return {signal,selection:selected,eligible,total};
  }
  function decorate(strategies){
    let input,issue;
    try{input=current();}catch(e){issue=e.message;}
    for(const spec of specs){
      if(strategies.some(s=>s.id===spec.id))throw Error('本地量价策略编号冲突');
      let info,reason=issue;
      if(input)try{info=signalFor(spec,input);}catch(e){reason=e.message;}
      const item={...spec,canCreate:true,level:'模拟级',status:info?'ready':'waiting',
        action:info?'TARGET_PORTFOLIO':'RECORD_ONLY',signalDate:info?.signal.signal_date||null,
        reason:info?input.day+' · '+info.eligible+'/'+info.total+' 可用 · '+info.selection.length+' 只目标':reason,
        dataNote:spec.key==='v2'?'固定样本 2026-06-16 · 每日重排':
          input?.provenance.poolSnapshotId?'采集中心 · 中证500成分 '+input.day+' · '+input.provenance.poolSnapshotId.slice(0,12):
          input?.provenance.poolSource==='csi500-static'?'尚无同步快照 · 本地静态中证500样本':'等待中证500成分核验',
        synced:!!info,localLcr:true};
      strategies.push(item);
      const original=strategies.find(s=>s.id===spec.origin&&s.watch);
      if(original)original.localId=item.id;
    }
  }
  function resolve(profile,{launch=false}={}){
    const spec=specs.find(x=>x.id===profile.strategyId);
    if(!spec||profile.strategyVersion!==spec.version||profile.sourceKind!=='market-screen'||profile.action==='RECORD_ONLY')
      return {reason:'量价策略绑定不匹配'};
    try{
      const info=signalFor(spec,current()),s=info.signal;
      if(+now()<Date.parse(s.effective_at)||+now()>=Date.parse(s.expires_at))return {reason:'等待下一有效交易时段'};
      return info;
    }catch(e){if(launch)void refresh();return {reason:e.message};}
  }
  return {handles,refresh,decorate,resolve};
}
