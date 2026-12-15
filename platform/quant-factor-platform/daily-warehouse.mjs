// A read session is scoped to one publication. Never open SQLite for writing on a read path.
import {createHash} from 'node:crypto';
import {readFileSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {inflateRawSync} from 'node:zlib';
import {readDailySource} from './paper-daily-update.mjs';
import {validateDailyHeader,validateUnifiedHistory} from './daily-history-contract.mjs';

export const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export const warehouseVersion=1;
export const warehouseDir=runtime=>join(runtime,'daily-warehouse');
export const publicationPath=runtime=>join(runtime,'paper-market/daily-records.json');
export const hashPattern=/^[a-f0-9]{64}$/;
export const validDate=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&
  Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
export const enabled=()=>process.env.MQUANT_DAILY_WAREHOUSE!=='0';

export function stamp(file){
  const s=statSync(file,{bigint:true,throwIfNoEntry:false});
  return s?[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('/'):null;
}

export function sourceStamp(runtime,code,receipt){
  const fp=receipt?.fingerprint;
  if(!/^\d{6}$/.test(code)||!fp||![fp.base,fp.overlay].every(x=>x===null||typeof x==='string'&&hashPattern.test(x)))
    throw Error('已发布日K数据指纹无效');
  const base=stamp(join(runtime,'unified-history',code+'.json'));
  const delta=fp.overlay?stamp(join(runtime,'daily-updates/overlays',code+'.'+fp.overlay+'.json')):null;
  if(Boolean(fp.base)!==Boolean(base)||Boolean(fp.overlay)!==Boolean(delta))throw Error('日K基包或增量文件与已发布记录不一致');
  return [base,delta].join(':');
}

export function verifyReceipt(code,receipt,saved){
  if(receipt?.code!==code||receipt.rows!==saved.count||receipt.data_date!==saved.last_date||
    !validDate(receipt.checked_through)||receipt.data_date>receipt.checked_through)
    throw Error(code+' 发布回执与日K代码、条数或日期不一致');
}

export function readPointer(runtime){
  const dir=warehouseDir(runtime);
  const pointer=JSON.parse(readFileSync(join(dir,'current.json'),'utf8'));
  if(pointer.version!==warehouseVersion||!hashPattern.test(pointer.publication)||
     !/^[0-9a-f-]{36}\.sqlite$/.test(pointer.file)||!validDate(pointer.target))throw Error('日K仓库版本无效');
  const file=join(dir,pointer.file);
  // macOS can add provenance attributes after close. Ignore ctime for the derived DB only.
  // Payloads and headers have separate checksums. Original files still require the full stamp.
  const identity=value=>value?.split('/').slice(0,4).join('/');
  if(!pointer.fileStamp||identity(stamp(file))!==identity(pointer.fileStamp))throw Error('日K仓库文件已变更');
  return pointer;
}

export function openIndex(runtime,pointer){
  const db=new DatabaseSync(join(warehouseDir(runtime),pointer.file),{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-4096;');
    const info=db.prepare('SELECT version, publication, target, stocks, bars FROM summary').get();
    if(!info||['version','publication','target','stocks','bars'].some(k=>pointer[k]!==info[k]))throw Error('日K仓库清单不匹配');
    const head=db.prepare('SELECT body, checksum FROM securities WHERE code=?');
    const blocks=db.prepare('SELECT seq, payload FROM chunks WHERE code=? AND seq BETWEEN ? AND ? ORDER BY seq');
    return {db,head,blocks};
  }catch(error){db.close();throw error;}
}

export function indexedHeader(index,code,receipt,marker){
  const row=index.head.get(code);
  if(!row||digest(row.body)!==row.checksum)throw Error('日K仓库元数据校验失败');
  const hdr=JSON.parse(row.body);
  if(hdr.marker!==marker||hdr.receipt!==digest(JSON.stringify(receipt))||hdr.meta.code!==code)
    throw Error('日K仓库版本与发布记录不一致');
  verifyReceipt(code,receipt,hdr.meta);
  return hdr;
}

function inRange(rows,start,end){
  return !start&&!end?rows:rows.filter(r=>(!start||r.d>=start)&&(!end||r.d<=end));
}

function indexedRows(index,code,hdr,start,end){
  const first=start?hdr.chunks.findIndex(c=>c.end>=start):0;
  const last=end?hdr.chunks.findLastIndex(c=>c.start<=end):hdr.chunks.length-1;
  if(first<0||last<first)return [];
  const rows=[];
  let next=first;
  for(const {seq,payload} of index.blocks.iterate(code,first,last)){
    const part=hdr.chunks[seq];
    if(seq!==next++||digest(payload)!==part.sha)throw Error('日K仓库数据块校验失败');
    const list=JSON.parse(inflateRawSync(payload,{maxOutputLength:12*1024*1024}));
    if(list.length!==part.count||list[0].d!==part.start||list.at(-1).d!==part.end)throw Error('日K仓库分段不完整');
    rows.push(...inRange(list,start,end));
  }
  if(next!==last+1)throw Error('日K仓库分段缺失');
  return rows;
}

// The caller owns the date cutoff. In particular a chart cannot use the strategy's later cutoff.
// Raw rows stay in shares/yuan. Chart conversion, adjustment and suspension rules live downstream.
export function openDailyReader({runtime,publication,publicationHash,today,closedThrough=publication?.target,useIndex=enabled()}){
  let index=null;
  const stats={indexed:0,original:0};
  if(useIndex&&enabled()&&publication&&hashPattern.test(publicationHash)){
    try{
      const pointer=readPointer(runtime);
      if(pointer.publication===publicationHash&&pointer.target===publication.target)index=openIndex(runtime,pointer);
    }catch{/* An optional index can never make a verified source unavailable. */}
  }
  function close(){if(index){index.db.close();index=null;}}
  function get(code,{start,end,chart=false}={}){
    if(typeof code!=='string'||!/^\d{6}$/.test(code))throw Error('证券代码无效');
    if(start!=null&&!validDate(start)||end!=null&&!validDate(end)||start&&end&&start>end||chart&&(start||end))
      throw Error('日K查询起止日期无效');
    const receipt=publication?.codes?.[code];
    if(!receipt&&!chart)throw Error('缺少发布回执');
    if(index&&receipt){
      try{
        const hdr=indexedHeader(index,code,receipt,sourceStamp(runtime,code,receipt));
        validateDailyHeader(hdr.meta,code,today,closedThrough);
        const rows=indexedRows(index,code,hdr,start,end);
        stats.indexed++;
        return {...hdr.meta,rows};
      }catch{/* Revalidate the exact pinned files on a stale, missing or corrupt cache entry. */}
    }
    stats.original++;
    const saved=readDailySource(runtime,code,receipt);
    if(!chart){
      validateUnifiedHistory(saved,code,today,{closedThrough,checkOnly:true});
      verifyReceipt(code,receipt,{count:saved.count,last_date:saved.rows.at(-1).d});
    }
    if(!saved||chart)return saved;
    return {...saved,first_date:saved.rows[0].d,last_date:saved.rows.at(-1).d,rows:inRange(saved.rows,start,end)};
  }
  return {get,stats,close};
}

// Use scoped sessions so thrown progress callbacks and audit failures also release handles.
export function withDailyReader(options,read){
  const reader=openDailyReader(options);
  try{return read(reader);}finally{reader.close();}
}
