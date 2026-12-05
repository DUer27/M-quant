import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync,linkSync,unlinkSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inflateRawSync} from 'node:zlib';
import {readLibrary} from './stock-library.mjs';

const defaultBundleDirectory=fileURLToPath(new URL('../../data-bundles/paper-a-share-2026/',import.meta.url));
const digest=data=>createHash('sha256').update(data).digest('hex');
const parse=data=>JSON.parse(data.toString('utf8').replace(/^\uFEFF/,''));
const demand=(ok,message)=>{if(!ok)throw Error(message);};
const codePattern=/^\d{6}$/;
const dataPath=/^(?:manifest\.json|daily\/\d{6}\.csv|monthly\/\d{6}\.json)$/;

// Read only the fixed flat paths accepted by this importer. The archive SHA and
// per-file hashes are checked before any runtime cache file is published.
export function readAshare2026BundleEntries(bytes,{maxArchive=90*1024*1024,maxInflated=220*1024*1024,maxEntries=12000,allowedPath=dataPath}={}) {
  demand(Buffer.isBuffer(bytes)&&bytes.length>=22&&bytes.length<=maxArchive,'全A历史包大小超出允许范围');
  let end=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(bytes.readUInt32LE(i)===0x06054b50&&i+22+bytes.readUInt16LE(i+20)===bytes.length){end=i;break;}
  demand(end>=0,'全A历史包ZIP目录无效');
  const count=bytes.readUInt16LE(end+10),directory=bytes.readUInt32LE(end+16),directorySize=bytes.readUInt32LE(end+12);
  demand(bytes.readUInt16LE(end+4)===0&&bytes.readUInt16LE(end+6)===0&&bytes.readUInt16LE(end+8)===count&&count>0&&count<=maxEntries&&directory+directorySize===end,'全A历史包分卷、ZIP64或目录格式不支持');
  const entries=new Map();let cursor=directory,total=0;
  for(let i=0;i<count;i++){
    demand(cursor+46<=end&&bytes.readUInt32LE(cursor)===0x02014b50,'全A历史包条目目录无效');
    const flags=bytes.readUInt16LE(cursor+8),method=bytes.readUInt16LE(cursor+10),compressed=bytes.readUInt32LE(cursor+20),size=bytes.readUInt32LE(cursor+24),nameLength=bytes.readUInt16LE(cursor+28),extraLength=bytes.readUInt16LE(cursor+30),commentLength=bytes.readUInt16LE(cursor+32),offset=bytes.readUInt32LE(cursor+42);
    demand(cursor+46+nameLength+extraLength+commentLength<=end&&!(flags&1)&&[0,8].includes(method),'全A历史包条目格式不支持');
    const name=bytes.subarray(cursor+46,cursor+46+nameLength).toString('utf8');
    demand((name==='bundle-index.json'||allowedPath.test(name))&&!entries.has(name),'全A历史包包含重复条目或不允许的文件路径');
    demand(size>0&&size<=32*1024*1024&&(total+=size)<=maxInflated,'全A历史包解压大小超限');
    demand(offset+30<=directory&&bytes.readUInt32LE(offset)===0x04034b50,'全A历史包条目头无效');
    const localNameLength=bytes.readUInt16LE(offset+26),localExtraLength=bytes.readUInt16LE(offset+28),start=offset+30+localNameLength+localExtraLength;
    demand(bytes.readUInt16LE(offset+8)===method&&bytes.subarray(offset+30,offset+30+localNameLength).toString('utf8')===name&&start+compressed<=directory,'全A历史包条目位置或名称不符');
    const payload=bytes.subarray(start,start+compressed),data=method===0?Buffer.from(payload):inflateRawSync(payload,{maxOutputLength:size});
    demand(data.length===size,'全A历史包解压长度不符');entries.set(name,data);cursor+=46+nameLength+extraLength+commentLength;
  }
  demand(cursor===end,'全A历史包目录包含多余内容');return entries;
}

function loadBundle(directory) {
  const descriptor=parse(readFileSync(join(directory,'bundle.json')));
  demand(descriptor.schema==='mquant.paper-a-share-2026-bundle.v1'&&descriptor.adjust==='none'&&descriptor.contains_accounts===false&&descriptor.contains_credentials===false,'全A历史包声明无效');
  demand(typeof descriptor.archive==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/.test(descriptor.archive)&&/^[a-f0-9]{64}$/.test(descriptor.sha256)&&/^[a-f0-9]{64}$/.test(descriptor.index_sha256),'全A历史包文件名或校验值无效');
  const archivePath=join(directory,descriptor.archive),archiveSize=statSync(archivePath).size;
  demand(archiveSize===descriptor.archive_bytes,'全A历史包长度与描述不符');
  const archive=readFileSync(archivePath);demand(digest(archive)===descriptor.sha256,'全A历史包SHA-256校验失败，请重新拉取完整版本');
  const entries=readAshare2026BundleEntries(archive),indexBytes=entries.get('bundle-index.json');
  demand(indexBytes&&digest(indexBytes)===descriptor.index_sha256,'全A历史包索引校验失败');
  const index=parse(indexBytes),manifestBytes=entries.get('manifest.json');
  demand(index.schema==='mquant.paper-a-share-2026-bundle-index.v1'&&manifestBytes,'全A历史包清单缺失或版本无效');
  const manifest=parse(manifestBytes),stocks=manifest.stocks||[],files=index.entries||[];
  demand(manifest.schema==='paper.a-share-2026-universe.v1'&&manifest.poolId===descriptor.pool_id&&manifest.poolVersion===descriptor.pool_version&&manifest.end===descriptor.end,'全A行情清单与数据包版本不一致');
  demand(stocks.length===descriptor.stock_count&&stocks.length===manifest.requested&&manifest.ready===stocks.length&&manifest.missing===0&&index.stockCount===stocks.length&&index.poolId===descriptor.pool_id&&index.poolVersion===descriptor.pool_version&&index.end===descriptor.end,'全A股票数量或覆盖状态与数据包声明不一致');
  const codes=stocks.map(row=>row.code),expectedNames=new Map();
  demand(new Set(codes).size===codes.length&&codes.every(code=>typeof code==='string'&&codePattern.test(code)),'全A清单股票代码重复或无效');
  for(const stock of stocks)demand(['ready','partial'].includes(stock.state)&&Number.isInteger(stock.dailyBars)&&stock.dailyBars>=2&&Number.isInteger(stock.months)&&stock.months>=1&&stock.months<=12,'全A清单含有未就绪行情');
  const expected=new Set(['manifest.json',...codes.flatMap(code=>[`daily/${code}.csv`,`monthly/${code}.json`])]);
  demand(entries.size===expected.size+1&&entries.size===descriptor.entry_count&&[...entries.keys()].every(name=>name==='bundle-index.json'||expected.has(name)),'全A历史包文件集合与股票清单不一致');
  demand(Array.isArray(files)&&files.length===expected.size&&new Set(files.map(file=>file.path)).size===files.length,'全A历史包逐文件清单有重复或缺失');
  const stockByCode=new Map(stocks.map(stock=>[stock.code,stock]));let dailyBars=0,monthlyBars=0;
  for(const file of files){
    const bytes=entries.get(file.path);demand(bytes&&bytes.length===file.bytes&&digest(bytes)===file.sha256,'全A历史包文件校验失败：'+file.path);
    if(file.path==='manifest.json')continue;
    const code=file.path.match(/\d{6}/)?.[0],stock=stockByCode.get(code);demand(stock,'全A历史包包含清单外股票：'+file.path);
    if(file.path.startsWith('daily/')){
      const text=bytes.toString('utf8').replace(/^\uFEFF/,''),lines=text.split(/\r?\n/).filter(Boolean);
      demand(lines.length===stock.dailyBars+1&&lines[0].startsWith('date,code,name,open,high,low,close,volume,'),'全A日线条数或字段无效：'+code);
      dailyBars+=stock.dailyBars;
    }else{
      const monthly=parse(bytes);
      demand(monthly.schema==='paper.a-share-2026-monthly.v1'&&monthly.code===code&&monthly.adjust==='none'&&monthly.provider===stock.provider&&monthly.bars?.length===stock.months,'全A月K与逐股覆盖清单不一致：'+code);
      monthlyBars+=monthly.bars.length;
    }
  }
  demand(dailyBars===descriptor.daily_bars&&dailyBars===index.dailyBars&&monthlyBars===descriptor.monthly_bars&&monthlyBars===index.monthlyBars&&monthlyBars===manifest.monthlyBars,'全A行情总条数与数据包声明不一致');
  demand([...entries.values()].reduce((total,value)=>total+value.length,0)===descriptor.uncompressed_bytes,'全A历史包解压总长度与描述不符');
  expectedNames.clear();for(const stock of stocks)expectedNames.set(stock.code,stock.name);
  return {descriptor,index,manifest,entries,expectedNames};
}

function publishMissing(file,data) {
  if(existsSync(file))return false;
  mkdirSync(join(file,'..'),{recursive:true});const temp=file+'.seed-'+randomUUID()+'.tmp';
  try{writeFileSync(temp,data,{flag:'wx'});try{linkSync(temp,file);return true;}catch(error){if(existsSync(file)||error.code==='EEXIST')return false;throw error;}}
  finally{if(existsSync(temp))unlinkSync(temp);}
}

// Idempotently fills only missing 2026 A-share files in the ignored runtime data directory.
export function initializePaperAshare2026Bundle({projectRoot,bundleDirectory=defaultBundleDirectory,checkOnly=false}={}) {
  const result={state:'pending',source:'a-share-2026',imported:0,preserved:0,missing:0,cache_complete:false,message:''};
  try{
    const {descriptor,manifest,entries,expectedNames}=loadBundle(bundleDirectory);
    Object.assign(result,{bundle_id:descriptor.id,bundle_sha256:descriptor.sha256,stock_count:descriptor.stock_count,daily_bars:descriptor.daily_bars,monthly_bars:descriptor.monthly_bars,end:descriptor.end});
    const library=readLibrary(projectRoot),current=new Map((library?.stocks||[]).map(stock=>[stock.code,stock.name]));
    if(!library||[...expectedNames].some(([code,name])=>current.get(code)!==name))return {...result,state:'configuration_changed',message:'当前股票库与随附全A行情包的代码或名称不一致；保留现有配置，未导入数据。'};
    const root=join(projectRoot,'outputs/live-market-data/paper-universe/2026-daily-raw');
    const targets=[['manifest.json',join(root,'manifest.json')],...manifest.stocks.flatMap(stock=>[
      [`daily/${stock.code}.csv`,join(root,stock.code+'.csv')],
      [`monthly/${stock.code}.json`,join(root,'monthly',stock.code+'.json')],
    ])];
    const absent=targets.filter(([,path])=>!existsSync(path));result.missing=absent.length;result.preserved=targets.length-absent.length;
    if(checkOnly)return {...result,state:absent.length?'needs_initialization':'present',cache_complete:absent.length===0,message:absent.length?'全A行情包及文件校验通过；启动服务或运行初始化命令即可补齐缺失的日线与月K。':'全A行情包校验通过，日线/月K目标文件均已存在。'};
    for(const [entry,path] of absent)if(publishMissing(path,entries.get(entry)))result.imported++;
    result.missing=targets.filter(([,path])=>!existsSync(path)).length;result.preserved=targets.length-result.imported;
    result.cache_complete=result.missing===0;
    if(result.imported){
      if(result.cache_complete){
        const receiptPath=join(root,'bundle-receipt.json'),receipt={schema:'mquant.paper-a-share-2026-bundle-receipt.v1',bundle_id:descriptor.id,bundle_sha256:descriptor.sha256,imported_at:new Date().toISOString(),initialized_files:targets.length,stock_count:descriptor.stock_count,daily_bars:descriptor.daily_bars,monthly_bars:descriptor.monthly_bars,end:descriptor.end};
        publishMissing(receiptPath,Buffer.from(JSON.stringify(receipt,null,2)+'\n'));
      }
    }
    result.state=result.imported?'initialized':result.missing?'incomplete':'already_present';
    result.message=result.imported?'已从随仓库历史包补齐'+result.imported+'个文件，覆盖'+descriptor.stock_count+'只全A股票；截至'+descriptor.end+'，不是实时行情。':result.missing?'行情包校验通过，但部分缓存未能写入；请检查数据目录权限和磁盘空间。':'全A行情缓存已存在；随仓库历史包校验通过。';
    return result;
  }catch(error){return {...result,state:'failed',error_code:error.code||'BUNDLE_INVALID',message:error.code==='ENOENT'?'随仓库全A历史包或股票库文件缺失，请完整拉取代码版本。':['EACCES','EPERM','EROFS'].includes(error.code)?'全A行情缓存初始化需要数据目录写权限，现有数据已保留。':'全A行情包校验失败：'+error.message};}
}
