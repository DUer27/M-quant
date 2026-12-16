import {existsSync,mkdirSync,readdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {paperDeskRoot} from './paper-desk.mjs';
import {paperDay} from './paper-execution.mjs';

const dayPattern=/^\d{4}-\d{2}-\d{2}$/;
const codePattern=/^(?:\d{6}|SIM\d{3})$/;
const validDay=day=>typeof day==='string'&&dayPattern.test(day)&&Number.isFinite(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day;
const validAt=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
function directory(projectRoot,mode,accountId){
  if(!/^[0-9a-f-]{36}$/.test(accountId||''))throw Error('模拟账户编号无效');
  return join(paperDeskRoot(projectRoot,mode),'signal-days',accountId);
}
function readDay(dir,day){
  const path=join(dir,day+'.json');
  if(!existsSync(path))return null;
  const entry=JSON.parse(readFileSync(path,'utf8'));
  return entry?.schema==='paper.signal-day.v1'&&entry.day===day&&Array.isArray(entry.rows)?entry:null;
}
function signalIdentity(signal){
  return [signal.signalId||'',signal.sourceDay||'',signal.signalDay||''].join('\u0000');
}
function normalizeSignals(entry){
  if(Array.isArray(entry.signals))return entry.signals.filter(signal=>signal&&Array.isArray(signal.rows));
  return Array.isArray(entry.rows)&&entry.rows.length?[{day:entry.day,at:entry.at,signalId:entry.signalId||null,
    sourceDay:entry.sourceDay||null,signalDay:entry.signalDay||entry.day,rows:entry.rows}]:[];
}
function validRow(row){return row&&codePattern.test(row.code||'');}

export function readPaperSignalDays(projectRoot,mode,accountId,{start,end,code}={}){
  const dir=directory(projectRoot,mode,accountId);
  if(!existsSync(dir))return [];
  return readdirSync(dir).filter(name=>name.endsWith('.json')).map(name=>name.slice(0,-5))
    .filter(day=>validDay(day)&&(!start||day>=start)&&(!end||day<=end)).sort().flatMap(day=>{
      try{
        const entry=readDay(dir,day);if(!entry)return [];
        const signals=normalizeSignals(entry).map(signal=>({...signal,
          rows:signal.rows.filter(row=>validRow(row)&&(!code||row.code===code))})).filter(signal=>signal.rows.length);
        if(!signals.length)return [];
        const rowsByCode=new Map();
        for(const signal of signals)for(const row of signal.rows){
          const prior=rowsByCode.get(row.code)||{code:row.code};
          rowsByCode.set(row.code,{...prior,...row,signals:[...(prior.signals||[]),{signalId:signal.signalId,
            sourceDay:signal.sourceDay,signalDay:signal.signalDay,at:signal.at}]});
        }
        return [{...entry,signals,rows:[...rowsByCode.values()].sort((a,b)=>a.code.localeCompare(b.code))}];
      }catch{return [];}
    });
}

export function recordPaperSignalDay(projectRoot,mode,accountId,{day,at,signalId,sourceDay=null,signalDay=null,metadata={},
  pool=[],candidates=[],skipped=[],quotes=[]}={}){
  if(!validDay(day)||!validAt(at))return;
  if(sourceDay!=null&&!validDay(sourceDay))sourceDay=null;
  if(signalDay!=null&&!validDay(signalDay))signalDay=null;
  const dir=directory(projectRoot,mode,accountId),incoming=new Map();
  const add=(item,key)=>{
    if(!validRow(item))return;
    const row=incoming.get(item.code)||{code:item.code};
    if(item.name)row.name=item.name;
    row[key]=item;
    incoming.set(item.code,row);
  };
  for(const item of pool)add(item,'selection');
  for(const item of candidates){
    const {code,name,id,side,price,qty,cap,reserve,score,targetQuantity,reason,sourceTime,sizing,heldQty,sellable}=item;
    add({code,name,id,side,price,qty,cap,reserve,score,targetQuantity,reason,sourceTime,sizing,heldQty,sellable},'decision');
  }
  for(const item of skipped){
    const {code,name,side,score,reason}=item;
    add({code,name,side,score,reason},'skipped');
  }
  for(const item of quotes){
    const {code,name,last,sourceTime,quoteSource,quoteMode,crossCheckProvider}=item;
    if(!Number.isFinite(last)||!validAt(sourceTime)||paperDay(sourceTime)!==day)continue;
    add({code,name,last,sourceTime,quoteSource,quoteMode,crossCheckProvider},'quote');
  }
  if(!incoming.size)return;
  const prior=readDay(dir,day),signals=normalizeSignals(prior||{}),identity={signalId:signalId||null,sourceDay,signalDay:signalDay||day};
  const key=signalIdentity(identity),found=signals.findIndex(signal=>signalIdentity(signal)===key);
  const previous=found>=0?signals[found]:{day,at,signalId:identity.signalId,sourceDay,signalDay:identity.signalDay,rows:[]};
  const rows=new Map(previous.rows.filter(validRow).map(row=>[row.code,row]));
  for(const [code,row] of incoming){
    const old=rows.get(code)||{code},next={...old,...row};
    for(const field of ['selection','decision','skipped','quote'])if(row[field]===undefined)next[field]=old[field];
    // Candidate outcomes can change on later scans. Preserve the original selected pool and
    // latest quote, while replacing a prior skip when the same signal becomes actionable.
    if(row.decision)delete next.skipped;
    rows.set(code,next);
  }
  const preservedRows=[...rows.values()].map(row=>{
    const old=previous.rows.find(item=>item.code===row.code);
    return old?.selection?{...row,selection:old.selection}:row;
  });
  const updated={...previous,day,at:previous.at||at,signalId:identity.signalId,sourceDay,signalDay:identity.signalDay,
    metadata:{...(previous.metadata||{}),...(metadata||{})},
    rows:preservedRows.sort((a,b)=>a.code.localeCompare(b.code))};
  if(found>=0)signals[found]=updated;else signals.push(updated);
  signals.sort((a,b)=>(a.at||'').localeCompare(b.at||'')||String(a.signalId||'').localeCompare(String(b.signalId||'')));
  const flattened=new Map();
  for(const signal of signals)for(const row of signal.rows){
    const old=flattened.get(row.code)||{code:row.code};
    flattened.set(row.code,{...old,...row});
  }
  const next={schema:'paper.signal-day.v1',day,at:prior?.at||at,signalId:identity.signalId,sourceDay,signalDay:identity.signalDay,
    signals,rows:[...flattened.values()].sort((a,b)=>a.code.localeCompare(b.code))};
  if(prior&&JSON.stringify(next)===JSON.stringify(prior))return;
  mkdirSync(dir,{recursive:true});
  const path=join(dir,day+'.json'),temp=path+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,JSON.stringify(next));renameSync(temp,path);
}
