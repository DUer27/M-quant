import {createReadStream} from 'node:fs';
import {lstat,stat,readdir,readFile} from 'node:fs/promises';
import {join,basename} from 'node:path';
import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import {parentPort,workerData,isMainThread} from 'node:worker_threads';

export const MAX_FILE_BYTES=24*1024*1024;
const chinaDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
export function parseHistoryCsvLine(line){
  const result=[];let text='',quoted=false;
  for(let i=0;i<line.length;i++){const c=line[i];if(c==='"'){if(quoted&&line[i+1]==='"'){text+='"';i++;}else quoted=!quoted;}else if(c===','&&!quoted){result.push(text);text='';}else text+=c;}
  if(quoted)throw Error('CSV字段引号未闭合，不推测跨行记录');result.push(text);return result;
}
export function historyDate(value,frequency){
  const text=String(value??'');const match=/^(\d{4}-\d{2}-\d{2})(?:$|[ T])/.exec(text);if(!match)return null;
  const date=match[1],parsed=new Date(date+'T00:00:00Z');if(!Number.isFinite(+parsed)||parsed.toISOString().slice(0,10)!==date)return null;
  if(frequency==='1m'){
    if(!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text))return null;
    const timed=new Date(text.replace(' ','T')+(/(?:Z|[+-]\d{2}:?\d{2})$/.test(text)?'':'+08:00'));
    if(!Number.isFinite(+timed))return null;return chinaDay.format(timed);
  }
  return date;
}
export async function discoverHistoryFiles(roots,codes=null){
  const files=[],errors=[];
  for(const root of roots){
    let entries;try{entries=await readdir(root.path,{withFileTypes:true});}catch(error){if(error.code!=='ENOENT')errors.push({location:root.label,reason:'目录读取失败：'+error.code});continue;}
    for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
      const pattern=root.format==='csv'?/^(\d{6})\.csv$/:/^(\d{6})\.json$/;
      const match=pattern.exec(entry.name);if(!entry.isFile()||!match||codes&&!codes.includes(match[1]))continue;
      if(files.length>=12000)throw Error('文件数超过本次12000个检查上限，请缩小范围');
      files.push({root_key:root.key,location_label:root.label,filename:entry.name,path:join(root.path,entry.name),format:root.format,code:match[1]});
    }
  }
  return {files,errors};
}
export async function inspectHistoryFile(file,{cutoff='2026-12-31',previewId=null,previewYear='all',names={}}={}){
  const initial=await lstat(file.path);if(!initial.isFile()||initial.isSymbolicLink())throw Error('仅检查固定目录中的普通文件');
  if(initial.size>MAX_FILE_BYTES)throw Error('单文件超过24MB检查上限，需按日期分片');
  const groups=new Map(),hash=createHash('sha256');let invalidDates=0,futureRows=0,outsideRows=0;
  const consume=(raw,defaults={})=>{
    const frequency=file.format==='csv'?'1d':'1m',time=raw.date||raw.time||raw.datetime,date=historyDate(time,frequency);
    if(!date){invalidDates++;return;}if(date<'2009-01-01'||date>'2026-12-31'){outsideRows++;return;}if(date>cutoff){futureRows++;return;}
    const code=String(raw.code||defaults.code||file.code).padStart(6,'0');if(code!==file.code)throw Error('行情代码与文件名不一致');
    const source=String(raw.source||defaults.source||'unknown'),adjustRaw=String(raw.adjust||defaults.adjust||'unknown');
    const adjust=['none','raw',''].includes(adjustRaw)?(adjustRaw===''?'unknown':'none'):adjustRaw;
    const volumeUnit=String(raw.volume_unit||defaults.volume_unit||'unknown');
    const id=createHash('sha256').update([file.root_key,file.filename,code,frequency,source,adjust,...(volumeUnit==='unknown'?[]:[volumeUnit])].join('|')).digest('hex').slice(0,24);
    if(!groups.has(id))groups.set(id,{id,code,name:String(raw.name||defaults.name||names[code]||''),frequency,source,adjust,volume_unit:volumeUnit,rows:0,years:{},first_date:null,last_date:null,invalid_rows:0,duplicates:0,out_of_order:0,non_positive_adjusted:0,seen:new Set(),last_time:null,preview:[]});
    const group=groups.get(id),identity=String(time);
    if(group.seen.has(identity)){group.duplicates++;return;}group.seen.add(identity);
    if(group.last_time&&identity<group.last_time)group.out_of_order++;group.last_time=identity;
    const numbers=['open','high','low','close','volume'].map(key=>raw[key]===null||raw[key]===undefined||String(raw[key]).trim()===''?NaN:Number(raw[key]));
    const [open,high,low,close,volume]=numbers;
    if(numbers.some(n=>!Number.isFinite(n))||volume<0||high<Math.max(open,close,low)||low>Math.min(open,close,high)||Math.min(open,high,low,close)<=0&&adjust==='none'){group.invalid_rows++;return;}
    if(Math.min(open,high,low,close)<=0)group.non_positive_adjusted++;
    group.rows++;const year=date.slice(0,4);group.years[year]=(group.years[year]||0)+1;
    group.first_date=group.first_date===null||date<group.first_date?date:group.first_date;group.last_date=group.last_date===null||date>group.last_date?date:group.last_date;
    if(previewId===id&&(previewYear==='all'||year===String(previewYear))&&group.preview.length<50)group.preview.push({time:identity,open,high,low,close,volume,amount:raw.amount??raw.amount_yuan??null,source,adjust});
  };
  if(file.format==='csv'){
    const stream=createReadStream(file.path);stream.on('data',chunk=>hash.update(chunk));const lines=createInterface({input:stream,crlfDelay:Infinity});let keys=null;
    for await(const line of lines){if(!line.trim())continue;if(line.length>256*1024){stream.destroy();throw Error('CSV单行超过检查上限');}const cells=parseHistoryCsvLine(line.replace(/^\uFEFF/,''));if(!keys){keys=cells.map(k=>k.trim());if(!['date','open','high','low','close','volume'].every(key=>keys.includes(key))){stream.destroy();throw Error('CSV缺少标准日期或OHLCV列，需先适配字段');}continue;}if(cells.length!==keys.length)throw Error('CSV列数不一致，文件需核查');consume(Object.fromEntries(keys.map((key,i)=>[key,cells[i]])));}
  }else{
    const bytes=await readFile(file.path);hash.update(bytes);const value=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')),data=value.data||value;
    if(!Array.isArray(data.rows))throw Error('分钟缓存缺少真实rows数组');for(const row of data.rows)consume({...row,volume:row.volume??row.volume_shares},data);
  }
  const final=await stat(file.path);if(initial.size!==final.size||initial.mtimeMs!==final.mtimeMs)throw Error('检查期间源文件发生变化，请重新检查');
  if(groups.size===0)throw Error(`文件没有可建档的范围内记录；日期异常${invalidDates}条、晚于检查上限${futureRows}条、范围外${outsideRows}条`);
  if([...groups.values()].every(group=>group.rows===0))throw Error('文件内记录均未通过基础OHLCV检查，原文件已保留，不能计作有效库存');
  const fileHash=hash.digest('hex');
  return [...groups.values()].map(group=>{
    const issues=[];if(group.invalid_rows)issues.push(`${group.invalid_rows}条OHLCV异常`);if(group.duplicates)issues.push(`${group.duplicates}条重复记录`);if(group.out_of_order)issues.push(`${group.out_of_order}条时间失序`);if(invalidDates)issues.push(`${invalidDates}条日期异常`);if(futureRows)issues.push(`${futureRows}条晚于检查上限，已排除`);if(outsideRows)issues.push(`${outsideRows}条不在2009—2026范围，未计入`);if(group.non_positive_adjusted)issues.push('存在非正复权价，仅保留来源记录');if(group.source==='unknown')issues.push('来源未识别');if(!['none','qfq','hfq'].includes(group.adjust))issues.push('复权口径未识别');if(group.frequency==='1m')issues.push('分钟候选尚未核验闭合，不供正式回测');
    const {seen,last_time,preview,...publicGroup}=group;
    return {...publicGroup,issues,preview,file:{root_key:file.root_key,filename:file.filename,format:file.format,code:file.code,size:final.size,mtime_ms:final.mtimeMs,sha256:fileHash},location_label:file.location_label,unit_note:group.volume_unit==='shares'?'成交量：股；价格/成交额口径以来源记录为准':group.volume_unit==='hands'?'成交量：手；未提供成交额时保持缺失':group.frequency==='1m'?'价格与量额单位按来源规则核验':'价格、成交量及成交额单位待源规则核验',backtest_eligible:false};
  });
}
export async function auditHistoryFiles({roots,codes,cutoff,names,excludedCodes=[]},progress=()=>{}){
  const discovered=await discoverHistoryFiles(roots,codes),datasets=[],errors=[...discovered.errors];let processed=0,lastProgress=0;
  const excluded=discovered.files.filter(file=>excludedCodes.includes(file.code)).map(file=>({code:file.code,file:file.filename,location:file.location_label,reason:'已按发行公告确认为可转债，不计入股票库存；原文件保留'}));
  discovered.files=discovered.files.filter(file=>!excludedCodes.includes(file.code));
  progress({processed,total:discovered.files.length,current:'正在读取真实行情文件'});
  for(const file of discovered.files){try{const found=await inspectHistoryFile(file,{cutoff,names});for(const row of found){if(row.rows)datasets.push(row);else errors.push({location:file.location_label,file:file.filename,reason:`来源 ${row.source} 的记录未通过基础检查，未计入库存`});}}catch(error){errors.push({location:file.location_label,file:file.filename,reason:error.message});}processed++;if(Date.now()-lastProgress>150||processed===discovered.files.length){progress({processed,total:discovered.files.length,current:file.filename});lastProgress=Date.now();}}
  return {datasets,errors,excluded,processed,total:discovered.files.length};
}
if(!isMainThread){auditHistoryFiles(workerData,value=>parentPort.postMessage({type:'progress',value})).then(value=>parentPort.postMessage({type:'result',value})).catch(error=>parentPort.postMessage({type:'error',message:error.message}));}
