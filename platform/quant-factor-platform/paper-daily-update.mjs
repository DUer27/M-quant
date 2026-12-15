import {readFileSync,statSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {createHash} from 'node:crypto';
const sha=data=>createHash('sha256').update(data).digest('hex');
const extras=['amount','turnoverRate','after_hours_volume_shares','afterHoursAmount','previous_close','change_amount','change_pct','amplitude_pct','official_previous_close'];
const date=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
export function mergeDailyUpdate(base,overlay,code){
  if(overlay?.schema!=='mquant.daily-update-overlay.v1'||overlay.code!==code||overlay.adjust!=='none'||overlay.volume_unit!=='shares'||overlay.amount_unit!=='yuan'||!date(overlay.checked_through)||!Array.isArray(overlay.rows)||overlay.rows.length>20000)throw Error('日增量证券、单位或格式无效');
  const rows=new Map((base?.rows||[]).map(r=>[r.d,{...r,fieldSources:{...r.fieldSources}}]));let previous='';
  for(const next of overlay.rows){
    if(!date(next.d)||next.d<=previous||next.d>overlay.checked_through)throw Error('日增量日期重复、无序或超出闭合日期');previous=next.d;
    const old=rows.get(next.d);
    if(!old){rows.set(next.d,{...next,fieldSources:{...next.fieldSources}});continue;}
    if(!['o','h','l','c'].every(k=>Math.abs(old[k]-next[k])<=.011)||Math.abs(old.volume_shares-next.volume_shares)>101)throw Error('日增量与已有OHLCV冲突，原历史保留');
    for(const key of extras)if(old[key]==null&&next[key]!=null){old[key]=next[key];if(next.fieldSources?.[key])old.fieldSources[key]=next.fieldSources[key];}
  }
  const ordered=[...rows.values()].sort((a,b)=>a.d.localeCompare(b.d));
  return {...base,schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',code,name:base?.name||overlay.name,adjust:'none',volume_unit:'shares',amount_unit:'yuan',
    target_start:base?.target_start||overlay.target_start,as_of:ordered.at(-1)?.d,first_date:ordered[0]?.d,last_date:ordered.at(-1)?.d,count:ordered.length,rows:ordered,
    daily_update:{run_id:overlay.run_id,checked_through:overlay.checked_through}};
}
// Load and hash the same bytes once, even when both the receipt and overlay bind the base.
export function readDailySource(runtime,code,receipt){
  if(typeof code!=='string'||!/^\d{6}$/.test(code))throw Error('日增量股票代码无效');
  const file=join(runtime,'unified-history',code+'.json');
  const info=statSync(file,{throwIfNoEntry:false});
  if(info?.size>12*1024*1024)throw Error('合并历史文件过大');
  if(receipt&&!receipt.fingerprint)throw Error('已发布日K数据指纹无效');
  const bytes=info?readFileSync(file):null;
  return applyDailyUpdate(runtime,code,bytes?JSON.parse(bytes):null,receipt?.fingerprint,bytes?sha(bytes):null);
}

export function readDailyUpdate(runtime,code,base,{fingerprint}={}){
  if(!/^\d{6}$/.test(code))throw Error('日增量股票代码无效');
  let baseHash=null;
  try{baseHash=sha(readFileSync(join(runtime,'unified-history',code+'.json')));}catch(error){if(error.code!=='ENOENT')throw error;}
  return applyDailyUpdate(runtime,code,base,fingerprint,baseHash);
}

function applyDailyUpdate(runtime,code,base,fingerprint,baseHash){
  let entry;
  if(fingerprint!==undefined){
    if(!fingerprint||!Object.hasOwn(fingerprint,'base')||!Object.hasOwn(fingerprint,'overlay')||![fingerprint.base,fingerprint.overlay].every(value=>value===null||typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)))throw Error('已发布日K数据指纹无效');
    if(baseHash!==fingerprint.base)throw Error('模拟盘日K记录与已保存数据指纹不一致，等待重新核验');
    // An unfinished new collection must not replace an approved immutable version.
    if(fingerprint.overlay===null)return base;
    entry={file:`overlays/${code}.${fingerprint.overlay}.json`,sha256:fingerprint.overlay};
  }else{
    let index;try{index=JSON.parse(readFileSync(join(runtime,'daily-updates/index.json'),'utf8'));}catch(error){if(error.code==='ENOENT')return base;throw error;}
    if(index?.schema!=='mquant.daily-update-index.v1'||!index.codes||typeof index.codes!=='object'||Array.isArray(index.codes))throw Error('日增量索引无效');
    entry=index.codes[code];if(!entry)return base;
  }
  const directory=resolve(runtime,'daily-updates'),path=resolve(directory,entry.file||'');
  if(!path.startsWith(directory+sep)||!/[a-f0-9]{64}/.test(entry.sha256)||entry.file!==`overlays/${code}.${entry.sha256}.json`||statSync(path).size>12*1024*1024)throw Error('日增量文件路径或大小无效');
  const bytes=readFileSync(path);if(sha(bytes)!==entry.sha256)throw Error('日增量SHA-256核验失败');
  const overlay=JSON.parse(bytes);
  if(overlay.base_sha256!==baseHash)throw Error('日增量与当前历史基包不匹配，等待重核');
  return mergeDailyUpdate(base,overlay,code);
}
