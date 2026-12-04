import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync,linkSync,unlinkSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inflateRawSync} from 'node:zlib';
import {readLibrary,matchesHistoricalDailyPool} from './stock-library.mjs';

const defaultBundleDirectory=fileURLToPath(new URL('../../data-bundles/',import.meta.url));
const digest=data=>createHash('sha256').update(data).digest('hex');
const parse=data=>JSON.parse(data.toString('utf8').replace(/^\uFEFF/,''));
const demand=(ok,message)=>{if(!ok)throw Error(message);};
const readJson=file=>parse(readFileSync(file));
const isoDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;

// Only the small, pinned repository archive is supported. No arbitrary ZIP paths
// are extracted; callers publish the explicitly validated cache entries below.
export function readHistoryBundleEntries(bytes,limit=8*1024*1024) {
  demand(bytes.length>=22&&bytes.length<=4*1024*1024,'历史包大小超出允许范围');
  let end=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(bytes.readUInt32LE(i)===0x06054b50&&i+22+bytes.readUInt16LE(i+20)===bytes.length){end=i;break;}
  demand(end>=0,'历史包ZIP目录无效');
  const count=bytes.readUInt16LE(end+10),directory=bytes.readUInt32LE(end+16),directorySize=bytes.readUInt32LE(end+12);
  demand(bytes.readUInt16LE(end+4)===0&&bytes.readUInt16LE(end+6)===0&&bytes.readUInt16LE(end+8)===count&&count>0&&count<=53&&directory+directorySize===end,'历史包ZIP分卷或目录格式不支持');
  const entries=new Map();let cursor=directory,total=0;
  for(let i=0;i<count;i++){
    demand(cursor+46<=end&&bytes.readUInt32LE(cursor)===0x02014b50,'历史包条目目录无效');
    const flags=bytes.readUInt16LE(cursor+8),method=bytes.readUInt16LE(cursor+10),compressed=bytes.readUInt32LE(cursor+20),size=bytes.readUInt32LE(cursor+24),nameLength=bytes.readUInt16LE(cursor+28),extraLength=bytes.readUInt16LE(cursor+30),commentLength=bytes.readUInt16LE(cursor+32),offset=bytes.readUInt32LE(cursor+42);
    demand(cursor+46+nameLength+extraLength+commentLength<=end&&!(flags&1)&&[0,8].includes(method),'历史包条目格式不支持');
    const name=bytes.subarray(cursor+46,cursor+46+nameLength).toString('utf8');
    demand(name==='manifest.json'||name==='latest.json'||name==='使用说明.txt'||/^cache\/(00|30|60)\d{4}\.json$/.test(name),'历史包包含不允许的文件路径');
    demand(!entries.has(name)&&size>0&&size<=512*1024&&(total+=size)<=limit,'历史包包含重复条目或解压大小超限');
    demand(offset+30<=directory&&bytes.readUInt32LE(offset)===0x04034b50,'历史包条目头无效');
    const localNameLength=bytes.readUInt16LE(offset+26),localExtraLength=bytes.readUInt16LE(offset+28),start=offset+30+localNameLength+localExtraLength;
    demand(bytes.readUInt16LE(offset+8)===method&&bytes.subarray(offset+30,offset+30+localNameLength).toString('utf8')===name&&start+compressed<=directory,'历史包条目位置或名称不符');
    const payload=bytes.subarray(start,start+compressed),data=method===0?Buffer.from(payload):inflateRawSync(payload,{maxOutputLength:size});
    demand(data.length===size,'历史包解压长度不符');entries.set(name,data);cursor+=46+nameLength+extraLength+commentLength;
  }
  demand(cursor===end,'历史包目录包含多余内容');return entries;
}

function loadBundle(directory,today) {
  const descriptor=readJson(join(directory,'paper-history-bundle.json'));
  demand(descriptor.schema==='mquant.bundled-paper-history.v1'&&descriptor.source==='sina.daily.raw'&&descriptor.adjust==='none'&&descriptor.historical_only===true,'历史包来源或复权声明无效');
  demand(typeof descriptor.archive==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/.test(descriptor.archive)&&/^[a-f0-9]{64}$/.test(descriptor.sha256),'历史包文件名或校验值无效');
  const archive=readFileSync(join(directory,descriptor.archive));demand(digest(archive)===descriptor.sha256,'历史包SHA-256校验失败，请重新拉取完整版本');
  const entries=readHistoryBundleEntries(archive),manifest=parse(entries.get('manifest.json'));
  demand(manifest.schema==='mquant.independent-history-bundle.v1'&&manifest.source===descriptor.source&&manifest.adjust==='none'&&manifest.contains_accounts===false&&manifest.contains_credentials===false,'历史包清单声明无效');
  demand(Array.isArray(manifest.stocks)&&manifest.stocks.length===descriptor.stock_count&&manifest.stocks.length>=1&&manifest.stocks.length<=50&&manifest.library_version===descriptor.library_version,'历史包股票数量或版本不符');
  const codes=manifest.stocks.map(s=>s.code),members=Object.keys(manifest.files||{});
  demand(new Set(codes).size===codes.length&&codes.every(c=>typeof c==='string'&&/^(00|30|60)\d{4}$/.test(c))&&JSON.stringify(codes)===JSON.stringify(manifest.daily_codes)&&entries.size===codes.length+3&&members.length===codes.length+1,'历史包股票清单或文件集合不符');
  demand(members.every(name=>name==='latest.json'||codes.some(c=>name==='cache/'+c+'.json'))&&members.includes('latest.json'),'历史包含未声明的缓存');
  for(const name of members)demand(entries.has(name)&&digest(entries.get(name))===manifest.files[name],'历史包逐文件校验失败');
  const report=parse(entries.get('latest.json'));
  demand(report.schema==='paper-independent-daily-run.v1'&&report.source===descriptor.source&&report.adjust==='none'&&report.pool_version===descriptor.library_version&&report.state==='synced'&&report.coverage?.ready===codes.length&&report.coverage?.total===codes.length&&report.coverage?.failed===0,'历史包采集报告不符');
  let bars=0;const dates=new Set();
  for(const stock of manifest.stocks){
    const cache=parse(entries.get('cache/'+stock.code+'.json'));
    demand(cache.schema==='paper-independent-daily-cache.v1'&&cache.code===stock.code&&cache.name===stock.name&&cache.source===descriptor.source&&cache.adjust==='none'&&cache.volume_unit==='share'&&cache.amount_unit==='yuan'&&cache.pool_version===descriptor.library_version&&cache.run_id===report.run_id,'历史包缓存来源、单位或轮次不符');
    demand(Array.isArray(cache.rows)&&cache.rows.length===cache.count&&cache.count===manifest.bars_per_stock?.[stock.code]&&cache.count>=25&&cache.count<=250&&isoDay(cache.as_of)&&cache.as_of<today&&Number.isFinite(Date.parse(cache.received_at)),'历史包条数或历史日期无效，请同时检查服务端日期');
    let previous='';
    for(const r of cache.rows){
      const prices=[r.open,r.high,r.low,r.close];
      demand(isoDay(r.date)&&r.date>previous&&r.date<=cache.as_of&&prices.every(p=>typeof p==='number'&&Number.isFinite(p)&&p>0&&p<=1000000&&Math.abs(p*100-Math.round(p*100))<1e-5)&&r.high>=Math.max(r.open,r.close,r.low)&&r.low<=Math.min(r.open,r.close),'历史包日线日期或OHLC无效');
      demand(Number.isSafeInteger(r.volume_shares)&&r.volume_shares>=0&&(r.amount_yuan===null||typeof r.amount_yuan==='number'&&Number.isFinite(r.amount_yuan)&&r.amount_yuan>=0),'历史包成交量或金额无效');previous=r.date;
    }
    demand(previous===cache.as_of,'历史包末日期不符');bars+=cache.count;dates.add(cache.as_of);
  }
  demand(bars===descriptor.bar_count&&bars===manifest.total_bars&&JSON.stringify([...dates].sort())===JSON.stringify(descriptor.as_of_dates),'历史包总条数或日期声明不符');
  return {descriptor,manifest,entries,report,codes};
}

function publishMissing(file,data) {
  if(existsSync(file))return false;
  mkdirSync(join(file,'..'),{recursive:true});const temp=file+'.seed-'+randomUUID()+'.tmp';
  try{writeFileSync(temp,data,{flag:'wx'});try{linkSync(temp,file);return true;}catch(error){if(error.code==='EEXIST')return false;throw error;}}
  finally{if(existsSync(temp))unlinkSync(temp);}
}

// Idempotent startup initialization: only fill missing Sina raw files. Existing
// data, provider controls and all account directories remain outside this write set.
export function initializePaperHistoryBundle({projectRoot,bundleDirectory=defaultBundleDirectory,now=()=>new Date(),checkOnly=false}={}) {
  const result={state:'pending',source:'sina.daily.raw',imported:0,preserved:0,missing:0,seeded_history:false,message:''};
  try{
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now());
    const bundle=loadBundle(bundleDirectory,today),{descriptor,manifest,entries,codes}=bundle;
    Object.assign(result,{bundle_id:descriptor.id,bundle_sha256:descriptor.sha256,stock_count:codes.length,bar_count:descriptor.bar_count,as_of_dates:descriptor.as_of_dates});
    const library=readLibrary(projectRoot),daily=library?.stocks?.filter(s=>s.daily).map(({code,name})=>({code,name}));
    if(!library||!matchesHistoricalDailyPool(projectRoot,library,descriptor.library_version)||JSON.stringify(daily)!==JSON.stringify(manifest.stocks.map(({code,name})=>({code,name}))))return {...result,state:'configuration_changed',message:'当前日线股票池与随附历史包不同，已保留当前配置；请按当前股票池获取数据。'};
    const runtime=join(projectRoot,'outputs/live-market-data/providers/sina/daily-raw'),controlFile=join(runtime,'control.json'),receiptFile=join(runtime,'bundled-history.json');
    let control=null,receipt=null;try{if(existsSync(controlFile))control=readJson(controlFile);}catch{return {...result,state:'control_unreadable',message:'已有取数控制记录无法核实，已保留原数据；请先核查取数状态。'};}
    const age=control?(now()-Date.parse(control.started_at))/1000:Infinity;
    if(control?.state==='running'&&(!Number.isFinite(age)||age<0))return {...result,state:'control_unreadable',message:'已有取数开始时间无法核实，暂缓历史包初始化；原数据保留。'};
    if(control?.state==='running'&&age>=0&&age<370)return {...result,state:'collection_active',message:'该来源正在取数，暂缓历史包初始化；原数据保留。'};
    try{if(existsSync(receiptFile))receipt=readJson(receiptFile);}catch{}
    result.seeded_history=receipt?.schema==='mquant.bundled-history-receipt.v1'&&receipt.bundle_sha256===descriptor.sha256&&Array.isArray(receipt.imported_codes)&&receipt.imported_codes.length>0;
    const absent=codes.filter(c=>!existsSync(join(runtime,'cache',c+'.json')));result.missing=absent.length;result.preserved=codes.length-absent.length;
    if(checkOnly)return {...result,state:absent.length?'needs_initialization':'present',message:absent.length?'历史包校验通过，启动项目或运行初始化命令即可补齐缓存。':'历史包校验通过，目标缓存文件已存在；实际可用数量请核对模拟盘。'};
    const imported=[];
    for(const code of absent)if(publishMissing(join(runtime,'cache',code+'.json'),entries.get('cache/'+code+'.json'))){imported.push(code);result.imported=imported.length;result.missing--;}
    result.imported=imported.length;result.missing=codes.filter(c=>!existsSync(join(runtime,'cache',c+'.json'))).length;result.preserved=codes.length-imported.length;
    if(imported.length){
      if(imported.length===codes.length&&!existsSync(controlFile))publishMissing(join(runtime,'latest.json'),entries.get('latest.json'));
      const prior=receipt?.bundle_sha256===descriptor.sha256?receipt.imported_codes||[]:[],seeded=codes.filter(code=>digest(readFileSync(join(runtime,'cache',code+'.json')))===manifest.files['cache/'+code+'.json']);
      const value={schema:'mquant.bundled-history-receipt.v1',bundle_id:descriptor.id,bundle_sha256:descriptor.sha256,imported_at:now().toISOString(),imported_codes:[...new Set([...prior,...imported])],seeded_codes:seeded,source_run_id:bundle.report.run_id,as_of_dates:descriptor.as_of_dates};
      // Receipt replacement carries only bootstrap metadata, never vendor controls.
      const temp=receiptFile+'.'+randomUUID()+'.tmp';try{writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx'});renameSync(temp,receiptFile);}finally{if(existsSync(temp))unlinkSync(temp);}result.seeded_history=true;
    }
    result.state=imported.length?'initialized':'already_present';result.message=imported.length?'已从随仓库历史包补齐'+imported.length+'只新浪日线；该历史数据不是本轮联网更新。':'已有缓存完整保留；随仓库历史包校验通过。';return result;
  }catch(error){return {...result,state:'failed',error_code:error.code||'BUNDLE_INVALID',message:error.code==='ENOENT'?'仓库历史包或配置缺失，请完整拉取最新版本。':['EACCES','EPERM','EROFS'].includes(error.code)?'历史缓存初始化需要数据目录写权限，已有数据已保留。':'历史缓存初始化校验失败：'+error.message};}
}
