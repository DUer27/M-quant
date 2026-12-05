// Portable, bounded-memory installation of the exact verified historical files.
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync,linkSync,unlinkSync,renameSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readLibrary} from './stock-library.mjs';
import {readAshare2026BundleEntries} from './paper-a-share-bootstrap.mjs';
import {validateUnifiedHistory} from './paper-unified-history.mjs';
import {validateAfterHours} from './paper-after-hours.mjs';

const defaultDirectory=fileURLToPath(new URL('../../data-bundles/paper-unified-history/',import.meta.url));
const allowedPath=/^(?:unified\/(?:manifest|\d{6})\.json|after-hours\/\d{6}\.json)$/;
const hash=data=>createHash('sha256').update(data).digest('hex');
const parse=data=>JSON.parse(data.toString('utf8').replace(/^\uFEFF/,''));
const demand=(ok,message)=>{if(!ok)throw Error(message);};
const isoDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;

function descriptorAt(directory){
  const bytes=readFileSync(join(directory,'bundle.json'));demand(bytes.length<10*1024*1024,'历史包索引过大');
  const d=parse(bytes);
  demand(d.schema==='mquant.paper-unified-history-bundle.v1'&&d.adjust==='none'&&d.volume_unit==='shares'&&d.amount_unit==='yuan'&&d.contains_accounts===false&&d.contains_credentials===false,'历史包来源、单位或内容声明无效');
  demand(isoDay(d.start)&&isoDay(d.end)&&d.start<=d.end,'历史包日期范围无效');
  demand(typeof d.id==='string'&&Array.isArray(d.stocks)&&d.stocks.length>0&&d.stocks.length<=8000&&d.stocks.length===d.stock_count&&Array.isArray(d.parts)&&d.parts.length>0&&d.parts.length<=100,'历史包股票数或分包数无效');
  const stocks=new Map(),files=new Map(),archives=new Set();let packed=0,inflated=0;
  for(const s of d.stocks){demand(/^\d{6}$/.test(s.code)&&!stocks.has(s.code)&&typeof s.name==='string'&&Number.isSafeInteger(s.bars)&&s.bars>=2&&Number.isSafeInteger(s.months)&&s.months>0,'历史包股票清单无效');stocks.set(s.code,s);}
  for(const p of d.parts){
    demand(/^history-\d{3}\.zip$/.test(p.archive)&&!archives.has(p.archive)&&/^[a-f0-9]{64}$/.test(p.sha256)&&Number.isSafeInteger(p.bytes)&&p.bytes>0&&p.bytes<48*1024*1024&&Number.isSafeInteger(p.uncompressed_bytes)&&p.uncompressed_bytes>0&&p.uncompressed_bytes<=160*1024*1024&&Array.isArray(p.files)&&p.files.length>0&&p.files.length<=5000,'历史包分包声明无效');archives.add(p.archive);
    let sum=0;
    for(const f of p.files){
      demand(typeof f.path==='string'&&allowedPath.test(f.path)&&!files.has(f.path)&&/^[a-f0-9]{64}$/.test(f.sha256)&&Number.isSafeInteger(f.bytes)&&f.bytes>0&&f.bytes<=12*1024*1024,'历史包逐文件路径、大小或哈希无效');
      const code=f.path.match(/\d{6}/)?.[0];demand(!code||stocks.has(code),'历史包含清单外股票');files.set(f.path,f);sum+=f.bytes;
    }
    demand(sum===p.uncompressed_bytes,'历史包解压长度声明不符');packed+=p.bytes;inflated+=sum;
  }
  demand(packed===d.archive_bytes&&inflated===d.uncompressed_bytes&&inflated<4*1024*1024*1024&&files.has('unified/manifest.json')&&[...stocks.keys()].every(code=>files.has('unified/'+code+'.json')),'历史包文件集合或总长度无效');
  demand([...stocks.values()].reduce((n,s)=>n+s.bars,0)===d.daily_bars&&[...stocks.values()].reduce((n,s)=>n+s.months,0)===d.monthly_bars,'历史包K线总数无效');
  return {descriptor:d,stocks,files,descriptorHash:hash(bytes)};
}

function readPart(directory,part){
  const file=join(directory,part.archive);demand(statSync(file).size===part.bytes,'历史分包长度不符：'+part.archive);
  const bytes=readFileSync(file);demand(hash(bytes)===part.sha256,'历史分包SHA-256不符：'+part.archive);
  const entries=readAshare2026BundleEntries(bytes,{maxArchive:48*1024*1024,maxInflated:160*1024*1024,maxEntries:5000,allowedPath});
  demand(entries.size===part.files.length,'历史分包文件数不符');
  for(const f of part.files){const data=entries.get(f.path);demand(data&&data.length===f.bytes&&hash(data)===f.sha256,'历史文件校验失败：'+f.path);}
  return entries;
}

function publish(file,data,priorHash){
  mkdirSync(join(file,'..'),{recursive:true});const temp=file+'.bundle-'+randomUUID()+'.tmp';
  try{
    writeFileSync(temp,data,{flag:'wx'});
    if(priorHash){if(!existsSync(file)||hash(readFileSync(file))!==priorHash)return false;renameSync(temp,file);return true;}
    try{linkSync(temp,file);return true;}catch(error){if(existsSync(file)||error.code==='EEXIST')return false;throw error;}
  }finally{if(existsSync(temp))unlinkSync(temp);}
}

export function initializeUnifiedHistoryBundle({projectRoot,bundleDirectory=defaultDirectory,checkOnly=false,now=()=>new Date()}={}){
  const result={state:'pending',source:'a-share-unified',imported:0,updated:0,preserved:0,missing:0,local_differences:0,cache_complete:false};
  try{
    const {descriptor:d,stocks,files,descriptorHash}=descriptorAt(bundleDirectory),library=readLibrary(projectRoot),names=new Map((library?.stocks||[]).map(s=>[s.code,s.name]));
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now());demand(d.end<today,'历史包包含尚未闭合的日期');
    Object.assign(result,{bundle_id:d.id,stock_count:d.stock_count,daily_bars:d.daily_bars,monthly_bars:d.monthly_bars,after_hours_known:d.after_hours_known,start:d.start,end:d.end});
    if([...stocks].some(([code,s])=>names.get(code)!==s.name))return {...result,state:'configuration_changed',message:'股票库与合并历史包的代码或名称不同，原配置和数据保留。'};
    const runtime=join(projectRoot,'outputs/live-market-data'),receiptPath=join(runtime,'unified-history/bundle-receipt.json');
    let previous=null;try{previous=parse(readFileSync(receiptPath));}catch{}
    if(previous?.schema!=='mquant.paper-unified-history-receipt.v1')previous=null;
    const target=name=>name.startsWith('unified/')?join(runtime,'unified-history',name.slice(8)):join(runtime,'after-hours/2026',name.slice(12));
    const work=new Map(),matching={},stamps={};
    for(const [name,f] of files){
      const path=target(name);
      if(!existsSync(path)){result.missing++;work.set(name,{path,priorHash:null});continue;}
      const stat=statSync(path),stamp={bytes:stat.size,mtime:stat.mtimeMs},priorStamp=previous?.stamps?.[name];
      const unchanged=!checkOnly&&previous?.descriptor_sha256===descriptorHash&&previous.files?.[name]===f.sha256&&priorStamp?.bytes===stamp.bytes&&priorStamp?.mtime===stamp.mtime;
      const actual=unchanged?f.sha256:hash(readFileSync(path));
      if(actual===f.sha256){result.preserved++;matching[name]=actual;stamps[name]=stamp;}
      else if(previous?.files?.[name]===actual){work.set(name,{path,priorHash:actual});}
      else{result.preserved++;result.local_differences++;}
    }
    // Verify every archive before any file is published, including later parts.
    for(const p of d.parts){const path=join(bundleDirectory,p.archive);demand(statSync(path).size===p.bytes&&hash(readFileSync(path))===p.sha256,'历史分包缺失或校验失败：'+p.archive);}
    if(work.size){
      // First pass validates every file/row. Second pass publishes only selected
      // missing files or unchanged files installed by an earlier bundle version.
      let bars=0,months=0,known=0,manifest;
      for(const p of d.parts){
        const entries=readPart(bundleDirectory,p);
        for(const [name,data] of entries){
          const saved=parse(data);
          if(name==='unified/manifest.json'){manifest=saved;continue;}
          const code=name.match(/\d{6}/)[0],stock=stocks.get(code);
          if(name.startsWith('after-hours/')){demand(saved.as_of===d.end,'盘后截止日与包不符');validateAfterHours(saved,code);continue;}
          const rows=validateUnifiedHistory(saved,code,today),count=new Set(rows.map(r=>r.d.slice(0,7))).size;
          demand(saved.name===stock.name&&rows.length===stock.bars&&count===stock.months&&rows[0].d===stock.first&&rows.at(-1).d===stock.last&&saved.target_start===d.start&&saved.as_of===d.end,'合并历史覆盖与索引不符：'+code);
          const rawKnown=saved.rows.filter(r=>r.afterHoursAmount!=null).length;demand(rawKnown===stock.after_hours_known,'盘后已知数与索引不符');
          bars+=rows.length;months+=count;known+=rawKnown;
        }
      }
      demand(manifest?.schema==='mquant.unified-history-build.v1'&&manifest.pass&&manifest.stocks===stocks.size&&manifest.records?.length===stocks.size&&bars===d.daily_bars&&months===d.monthly_bars&&known===d.after_hours_known,'历史清单或全库条数不符');
      demand(new Set(manifest.records.map(r=>r.code)).size===stocks.size&&manifest.records.every(r=>stocks.has(r.code)&&r.sha256===files.get('unified/'+r.code+'.json').sha256&&r.bars===stocks.get(r.code).bars),'合并清单文件哈希与分包不符');
      if(!checkOnly){
        for(const p of d.parts){
          if(!p.files.some(f=>work.has(f.path)))continue;
          const entries=readPart(bundleDirectory,p);
          for(const f of p.files){
            const item=work.get(f.path);if(!item)continue;
            if(publish(item.path,entries.get(f.path),item.priorHash)){if(item.priorHash)result.updated++;else result.imported++;matching[f.path]=f.sha256;}
          }
        }
        for(const [name,item] of work){
          if(!existsSync(item.path))continue;
          const stat=statSync(item.path);
          if(hash(readFileSync(item.path))===files.get(name).sha256){matching[name]=files.get(name).sha256;stamps[name]={bytes:stat.size,mtime:stat.mtimeMs};}
          else result.local_differences++;
        }
      }
    }
    if(checkOnly)return {...result,state:work.size?'needs_initialization':result.local_differences?'local_data_preserved':'present',cache_complete:!work.size&&!result.local_differences,message:'随仓库合并历史包校验通过；缺失文件启动时恢复，已有本机修改保留。'};
    result.missing=[...files.keys()].filter(name=>!existsSync(target(name))).length;
    result.cache_complete=!result.missing&&!result.local_differences;
    if(Object.keys(matching).length&&(work.size||previous?.descriptor_sha256!==descriptorHash||!previous?.stamps)){
      mkdirSync(join(receiptPath,'..'),{recursive:true});const temp=receiptPath+'.'+randomUUID()+'.tmp';
      try{writeFileSync(temp,JSON.stringify({schema:'mquant.paper-unified-history-receipt.v1',bundle_id:d.id,descriptor_sha256:descriptorHash,installed_at:now().toISOString(),complete:result.cache_complete,files:matching,stamps},null,2)+'\n',{flag:'wx'});renameSync(temp,receiptPath);}finally{if(existsSync(temp))unlinkSync(temp);}
    }
    result.state=result.local_differences?'local_data_preserved':result.missing?'incomplete':result.imported||result.updated?'initialized':'already_present';
    result.message='合并历史包：'+d.stock_count+'只、'+d.daily_bars+'根日K；恢复'+result.imported+'个文件、更新'+result.updated+'个旧包文件，保留'+result.local_differences+'个本机差异；历史截至'+d.end+'。';return result;
  }catch(error){return {...result,state:'failed',error_code:error.code||'BUNDLE_INVALID',message:'合并历史包未完成初始化：'+error.message};}
}
