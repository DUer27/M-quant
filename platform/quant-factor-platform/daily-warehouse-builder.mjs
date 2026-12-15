import {warehousePath} from './warehouse-paths.mjs';
// Runs off the request thread. Each build writes a private database, then swaps one small pointer.
import {mkdirSync,readFileSync,renameSync,rmSync,statSync,statfsSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {deflateRawSync,inflateRawSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';
import {parentPort,workerData} from 'node:worker_threads';
import {expectedDailyDate} from './market-data.mjs';
import {readDailySource} from './paper-daily-update.mjs';
import {validateUnifiedHistory} from './daily-history-contract.mjs';
import {digest,warehouseDir,warehouseVersion,publicationPath,validDate,stamp,
  sourceStamp,verifyReceipt,readPointer,openIndex,indexedHeader} from './daily-warehouse.mjs';

function makeDatabase(file){
  // Keep space for the collector and account ledgers even if the new index grows unexpectedly.
  const {bavail,bsize}=statfsSync(join(file,'..'));
  const pageSize=32768,limit=Math.floor((bavail*bsize-256*1024*1024)/pageSize);
  if(limit<1)throw Error('日K仓库可用磁盘空间不足');
  const db=new DatabaseSync(file);
  try{
    db.exec(`
      PRAGMA page_size=${pageSize};
      PRAGMA max_page_count=${Math.min(limit,4294967294)};
      PRAGMA cache_size=-8192;
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=FULL;
      CREATE TABLE summary(version INTEGER,publication TEXT,target TEXT,stocks INTEGER,bars INTEGER);
      CREATE TABLE securities(code TEXT PRIMARY KEY,body TEXT NOT NULL,checksum TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE chunks(code TEXT NOT NULL,seq INTEGER NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(code,seq));
      BEGIN IMMEDIATE;
    `);
    return db;
  }catch(e){db.close();throw e;}
}

function buildStock(runtime,code,receipt,marker,today,target,writeBlock){
  const saved=readDailySource(runtime,code,receipt);
  const rows=validateUnifiedHistory(saved,code,today,{closedThrough:target,checkOnly:true});
  const {rows:unused,...meta}=saved;
  meta.first_date=rows[0].d;
  meta.last_date=rows.at(-1).d;
  verifyReceipt(code,receipt,meta);
  if(receipt.checked_through>target)throw Error(code+' 核验日超出发布范围');
  const chunks=[];
  // Index fixed-size blocks, keeping complete original fields and precision including provenance.
  for(let i=0;i<rows.length;i+=64){
    const part=rows.slice(i,i+64);
    const raw=Buffer.from(JSON.stringify(part));
    if(raw.length>12*1024*1024)throw Error(code+' 历史分段过大');
    const payload=deflateRawSync(raw,{level:1});
    if(!inflateRawSync(payload).equals(raw))throw Error(code+' 日K压缩校验失败');
    writeBlock.run(code,chunks.length,payload);
    chunks.push({start:part[0].d,end:part.at(-1).d,count:part.length,sha:digest(payload)});
  }
  return {marker,receipt:digest(JSON.stringify(receipt)),meta,chunks};
}

function reuseStock(previous,code,receipt,marker,writeBlock){
  if(!previous)return null;
  let hdr,blocks;
  try{
    hdr=indexedHeader(previous,code,receipt,marker);
    blocks=previous.blocks.all(code,0,hdr.chunks.length-1);
    if(blocks.length!==hdr.chunks.length||blocks.some((r,i)=>r.seq!==i||digest(r.payload)!==hdr.chunks[i].sha))return null;
  }catch{return null;}
  for(const block of blocks)writeBlock.run(code,block.seq,block.payload);
  return hdr;
}

export function buildDailyWarehouse({projectRoot,now=new Date(),onProgress=()=>{},rebuild=false}){
  const runtime=warehousePath(projectRoot,'market'),dir=warehouseDir(runtime);
  const pubFile=publicationPath(runtime),calFile=join(runtime,'calendar.json');
  const bytes=readFileSync(pubFile),publication=digest(bytes),pub=JSON.parse(bytes);
  const calendar=readFileSync(calFile),{dates}=JSON.parse(calendar);
  const codes=Object.keys(pub.codes||{}).sort();
  if(pub.schema!=='mquant.paper-daily-records.v1'||!validDate(pub.target)||!codes.length||codes.length>8000||
     codes.some(code=>!/^\d{6}$/.test(code)))throw Error('日K发布回执无效');
  if(!Array.isArray(dates)||!dates.includes(pub.target)||dates.some((d,i)=>!validDate(d)||i&&d<=dates[i-1])||
     !(expectedDailyDate(dates,now,'16:30')>=pub.target))throw Error('日K目标尚未闭合或日历不完整');
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now);
  mkdirSync(dir,{recursive:true});
  const file=randomUUID()+'.sqlite',path=join(dir,file),tmp=path+'.tmp',current=join(dir,'current.json');
  const priorStamp=stamp(current),markers=new Map();
  let prior,previous,db,installed=false,bars=0,reused=0;
  try{
    try{prior=readPointer(runtime);if(!rebuild)previous=openIndex(runtime,prior);}catch{/* Rebuild from approved inputs. */}
    db=makeDatabase(path);
    const writeBlock=db.prepare('INSERT INTO chunks VALUES(?,?,?)');
    const writeHeader=db.prepare('INSERT INTO securities VALUES(?,?,?)');
    for(const [i,code] of codes.entries()){
      const receipt=pub.codes[code],marker=sourceStamp(runtime,code,receipt);
      const copy=reuseStock(previous,code,receipt,marker,writeBlock);
      const hdr=copy||buildStock(runtime,code,receipt,marker,today,pub.target,writeBlock);
      if(copy)reused++;
      const body=JSON.stringify(hdr);
      writeHeader.run(code,body,digest(body));
      markers.set(code,marker);
      bars+=hdr.meta.count;
      if((i+1)%100===0||i===codes.length-1)onProgress({processed:i+1,total:codes.length,bars,reused});
    }
    previous?.db.close();previous=null;
    db.prepare('INSERT INTO summary VALUES(?,?,?,?,?)').run(warehouseVersion,publication,pub.target,codes.length,bars);
    db.exec('COMMIT');
    if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok'||db.prepare('SELECT count(*) AS n FROM securities').get().n!==codes.length)
      throw Error('日K仓库完整性核验未通过');
    db.close();db=null;
    const next={version:warehouseVersion,publication,target:pub.target,stocks:codes.length,bars,reused,
      file,fileStamp:stamp(path),bytes:statSync(path).size,builtAt:new Date().toISOString()};
    const test=openIndex(runtime,next);test.db.close();
    writeFileSync(tmp,JSON.stringify(next),{flag:'wx',flush:true});
    for(const [code,marker] of markers)if(sourceStamp(runtime,code,pub.codes[code])!==marker)
      throw Error(code+' 日K输入在构建期间变化，保留原索引');
    if(digest(readFileSync(pubFile))!==publication||!readFileSync(calFile).equals(calendar)||stamp(current)!==priorStamp)
      throw Error('发布版本、交易日历或索引在构建期间变化，保留原索引');
    renameSync(tmp,current);installed=true;
    // Open read handles remain valid. On Windows a busy prior version can be left in place.
    if(prior)try{rmSync(join(dir,prior.file));}catch{}
    return next;
  }finally{
    previous?.db.close();db?.close();
    if(!installed)for(const name of [path,tmp,path+'-journal'])try{rmSync(name,{force:true});}catch{}
  }
}

if(parentPort&&workerData?.kind==='daily-warehouse'){
  try{
    const result=buildDailyWarehouse({projectRoot:workerData.projectRoot,onProgress:progress=>parentPort.postMessage({progress})});
    parentPort.postMessage({result});
  }catch(error){parentPort.postMessage({error:error.message});}
}
