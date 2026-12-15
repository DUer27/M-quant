import {warehousePath} from './warehouse-paths.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep, resolve, relative, isAbsolute, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { effectiveConfig, readLibrary, dailyPoolHash } from './stock-library.mjs';
import { parseHistoryCsvLine, historyDate } from './history-catalog-worker.mjs';
import { validateConfig as activityConfig } from './factor-activity-service.mjs';
import { DEFAULT_CONFIG as mappingDefaults } from './return-mapping-service.mjs';

const workerPath=fileURLToPath(new URL('../../tools/research_market_data.py',import.meta.url));
const providers = [
  { id:'published', label:'采集中心已发布日线', available:true, reason:'' },
  { id:'sina', label:'新浪', available:true, reason:'' },
  { id:'eastmoney', label:'东方财富', available:true, reason:'' },
  { id:'tencent', label:'腾讯', available:true, reason:'前复权日线缺少真实成交额。' },
  { id:'tdx', label:'通达信', available:false, reason:'当前接口只提供约250根不复权日线，无法满足研究口径。' },
  { id:'legacy', label:'旧缓存重算', available:false, reason:'仅使用旧缓存重算。' },
];
const fail = (message, status=400) => Object.assign(new Error(message), {status});
const check = (condition, message) => { if (!condition) throw fail(message,422); };
const hash = value => createHash('sha256').update(value).digest('hex');
const jsonHash = value => hash(JSON.stringify(value));
const canonical = value => JSON.stringify(sortedJson(value));
function sortedJson(value) {
  if(Array.isArray(value))return value.map(sortedJson);
  return value && typeof value==='object' ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,sortedJson(value[key])])) : value;
}
const sha = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const realSources=new Set(['sina.daily.qfq','eastmoney.daily.qfq','tencent.daily.qfq']);
function csvTable(raw) {
  const lines=raw.toString('utf8').replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
  const header=parseHistoryCsvLine(lines.shift());
  check(new Set(header).size===header.length,'日线字段重复。');
  return {header,rows:lines.map(line=>{
    const cells=parseHistoryCsvLine(line);
    check(cells.length===header.length,'日线字段数量错误。');
    return Object.fromEntries(header.map((key,i)=>[key,cells[i]]));
  })};
}
const idPattern = /^md_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const plain = value => value && typeof value==='object' && !Array.isArray(value);
const needAmount = config => config.factors?.some(f=>f.id==='liquidity' && f.enabled);
const day = value => typeof value==='string' && value.length===10 && historyDate(value,'1d')===value;
const json = (path,fallback) => existsSync(path) ? JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,'')) : fallback;
function matchStocks(a,b) {
  if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length)return false;
  const valid = stock => typeof stock?.code==='string' && /^\d{6}$/.test(stock.code)
    && typeof stock.name==='string' && stock.name.trim().length>0;
  if(!a.every(valid)||!b.every(valid))return false;
  const names=new Map(a.map(stock=>[stock.code,stock.name]));
  return names.size===a.length && new Set(b.map(stock=>stock.code)).size===b.length
    && b.every(stock=>names.get(stock.code)===stock.name);
}
const initialProgress = n => ({requested:n,completed:0,failed:0,failures:[]});

function providerFor(scope,source) {
  if (!['factor-activity','return-mapping'].includes(scope)) throw fail('研究范围无效。');
  const provider = providers.find(p=>p.id===source);
  if (!provider) throw fail('行情来源无效。');
  return provider;
}
function atomic(path,value) {
  const temp = path+'.'+randomUUID()+'.tmp';
  try { writeFileSync(temp,JSON.stringify(value),'utf8'); renameSync(temp,path); }
  finally { rmSync(temp,{force:true}); }
}
function table(path) {
  const lines = readFileSync(path,'utf8').replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
  const keys = parseHistoryCsvLine(lines.shift());
  const code = keys.indexOf('code'), name = keys.indexOf('name');
  check(code>=0 && name>=0,'股票池字段不完整。');
  return lines.map(line=>{
    const row=parseHistoryCsvLine(line);
    return {code:row[code]?.padStart(6,'0'),name:row[name]};
  });
}
async function requestBody(req) {
  let size=0; const chunks=[];
  for await (const chunk of req) {
    const bytes=Buffer.from(chunk);size+=bytes.length;
    if (size>8192) throw fail('行情请求过大。',413);
    chunks.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw fail('请求须为有效 JSON。'); }
}
function runPython(root, python, request) {
  return new Promise((ok,reject)=>{
    const child=spawn(python,[workerPath],{
      cwd:root,stdio:['pipe','pipe','ignore'],env:{...process.env,PYTHONIOENCODING:'utf-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    let stdout='', stopError=null;
    function stop(message) { stopError=fail(message,503); child.kill('SIGKILL'); }
    const timer=setTimeout(()=>stop('所选来源的取数任务超时。'),30*60*1000);
    child.on('error',()=>{clearTimeout(timer);reject(fail('无法启动研究行情采集。',503));});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      if (stopError) return;
      stdout+=chunk;
      if (stdout.length>256*1024) stop('取数任务输出超出限制。');
    });
    child.on('close',code=>{
      clearTimeout(timer);
      if (stopError || code!==0) return reject(stopError || fail('研究行情采集异常结束。',503));
      try { ok(JSON.parse(stdout)); } catch { reject(fail('研究行情采集返回无效结果。',503)); }
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(request));
  });
}

export function createResearchMarketData({projectRoot,platformRoot,pythonExecutable,sendJson,runWorker}) {
  const project=realpathSync(projectRoot);
  const root=warehousePath(project,'research');
  const running=new Map();
  const validateCache=new Map();
  // Fixed paths only. Check every existing ancestor before accessing or creating it.
  function internal(path) {
    if (path===project) return path;
    check(path.startsWith(project+sep),'研究行情路径越界。');
    internal(dirname(path));
    const stat=lstatSync(path,{throwIfNoEntry:false});
    check(!stat?.isSymbolicLink(),'研究行情路径含符号链接。');
    return path;
  }
  function directory(path) { mkdirSync(internal(path),{recursive:true}); return path; }
  function boundedFile(path,limit) {
    const file=internal(path),stat=lstatSync(file);
    check(stat.isFile() && stat.size>0 && stat.size<=limit,'已发布日线文件超限、为空或类型无效。');
    return readFileSync(file);
  }
  const jobs=join(root,'jobs'), snapshots=join(root,'snapshots'), index=join(root,'index');
  const worker=runWorker || (request=>runPython(project,pythonExecutable,request));
  function state(scope) {
    if (scope==='factor-activity') {
      const saved=json(join(project,'outputs/live-market-data/factor-activity/config.json'),null);
      const config=activityConfig(saved?.config || {});
      return {config,revision:saved?.revision || 0,configHash:jsonHash(config)};
    }
    return json(join(platformRoot,'data/return-mapping/config.json'),
      {config:mappingDefaults,revision:0,configHash:jsonHash(mappingDefaults)});
  }
  const settings=()=>json(join(platformRoot,'config/market-data.json'),{});
  function sample(scope,config) {
    let stocks;
    if (scope==='factor-activity') {
      const managed=effectiveConfig(settings(),readLibrary(project),'daily').managed_symbols;
      stocks=managed || table(warehousePath(project,'liquid50'));
    } else {
      check(config.universe==='csi500' && Number.isInteger(config.maxAssets) &&
        config.maxAssets>=20 && config.maxAssets<=200,'收益映射股票池参数无效。');
      const pool=table(warehousePath(project,'csi500'));
      const sorted=[...new Map(pool.map(s=>[s.code,s])).values()].sort((a,b)=>a.code.localeCompare(b.code));
      const count=Math.min(config.maxAssets,sorted.length);
      const step=count>1 ? (sorted.length-1)/(count-1) : 0;
      stocks=Array.from({length:count},(_,i)=>sorted[i===count-1 ? sorted.length-1 : Math.floor(i*step)]);
    }
    check(stocks.length>0 && stocks.length<=500 && new Set(stocks.map(s=>s.code)).size===stocks.length &&
      stocks.every(s=>/^[036]\d{5}$/.test(s.code) && typeof s.name==='string' && s.name.length>0 && !/[\r\n]/.test(s.name)),
      '当前研究股票池为空或包含无效股票。');
    return stocks;
  }
  function readSnapshot(dir) {
    const readFile=(name,limit)=>{
      const file=internal(join(dir,name)), stat=lstatSync(file);
      check(stat.isFile() && stat.size<=limit,'快照文件超限或类型无效。');
      return readFileSync(file);
    };
    const raw=readFile('manifest.json',512*1024);
    const manifest=JSON.parse(raw);
    check(manifest.dataPath==='daily.csv' && manifest.calendarPath==='calendar.json','快照数据文件路径无效。');
    const csv=readFile(manifest.dataPath,512*1024*1024);
    const cal=readFile(manifest.calendarPath,2*1024*1024);
    const dh=hash(csv), ch=hash(cal);
    check(dh===manifest.dataHash && ch===manifest.calendarHash,'快照数据或日历指纹已变化。');
    const publication=manifest.source==='published' ? readFile('source-publication.json',512*1024) : null;
    if(publication)check(hash(publication)===manifest.origin?.publicationHash,'原发布事实证据指纹已变化。');
    return {manifest,csv,cal,publication,signature:hash([hash(raw),dh,ch,...(publication?[hash(publication)]:[])].join('\n'))};
  }
  function inspect(files) {
    const {manifest:m,signature,csv,cal,publication}=files;
    if (validateCache.has(signature)) return validateCache.get(signature);
    const coverage=m.coverage;
    check(m.schemaVersion==='research-market-data.v1' && idPattern.test(m.snapshotId) &&
      providerFor(m.scope,m.source).available && m.sourceLabel && m.volumeUnit==='hands' && m.adjustment==='qfq' &&
      (m.requestedAsOf===null || day(m.requestedAsOf)) && day(m.targetDate) && day(m.firstDate) &&
      m.lastDate===m.targetDate && m.firstDate<=m.lastDate && (!m.requestedAsOf || m.targetDate<=m.requestedAsOf) &&
      Number.isFinite(Date.parse(m.createdAt)) && /^[a-f0-9]{64}$/.test(m.requestHash),'快照元信息或行情口径无效。');
    check(Array.isArray(m.stocks) && m.assets===m.stocks.length && m.assets>0 &&
      m.poolHash===dailyPoolHash({managed_symbols:m.stocks}) && coverage?.requested===m.assets &&
      coverage.completed===m.assets && coverage.failed===0 && Array.isArray(coverage.failures) && !coverage.failures.length,
      '快照未完整覆盖声明股票池。');
    const calendar=JSON.parse(cal), days=calendar.dates;
    check(calendar.source==='akshare.tool_trade_date_hist_sina' && Array.isArray(days) &&
      days.at(-1)===m.targetDate && days.every((v,i)=>day(v) && (!i || v>days[i-1])),'快照交易日历无效。');
    const validDates=new Set(days), stocks=new Map(m.stocks.map(s=>[s.code,s.name]));
    check(stocks.size===m.assets,'快照股票清单重复。');
    const lines=csv.toString('utf8').replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
    const header=parseHistoryCsvLine(lines.shift());
    const fields=['date','code','name','open','close','high','low','volume','amount','source','adjust','volume_unit'];
    const ix=fields.map(key=>header.indexOf(key));
    check(ix.every(i=>i>=0) && new Set(header).size===header.length && Number.isSafeInteger(m.rows) &&
      m.rows===lines.length && m.rows>0,'快照日线字段或行数无效。');
    const seen=new Set(), last=new Set(),sourceByCode=new Map(); let first=m.targetDate,missingAmount=false;
    let publishedMeta;
    if(m.source==='published') {
      const o=m.origin;
      check(plain(o) && Object.keys(o).sort().join(',')==='calendarHash,publicationHash,publicationPath,schema,sourceCounts,sourceHash,sourcePath' &&
        o.schema==='published-market-data-origin.v1' && o.publicationPath==='source-publication.json' &&
        [o.sourceHash,o.calendarHash,o.publicationHash].every(sha) &&
        typeof o.sourcePath==='string' && /^outputs\/live-market-data\/snapshots\/[^/]+\/daily-qfq\.csv$/.test(o.sourcePath) && !o.sourcePath.split('/').includes('..') &&
        publication && hash(publication)===o.publicationHash,'已发布日线缺少有效原始来源证据。');
      publishedMeta=JSON.parse(publication);
      check(canonical(publishedMeta)===publication.toString('utf8') && publishedMeta.adjust==='qfq' && publishedMeta.volume_unit==='hands' &&
        typeof publishedMeta.run_id==='string' && o.sourcePath===`outputs/live-market-data/snapshots/${publishedMeta.run_id}/daily-qfq.csv` &&
        typeof publishedMeta.snapshot==='string' && (publishedMeta.snapshot===o.sourcePath || publishedMeta.snapshot.split(sep).join('/').endsWith('/'+o.sourcePath)) &&
        day(publishedMeta.data_date) && m.lastDate<=publishedMeta.data_date && Number.isSafeInteger(publishedMeta.rows) && m.rows<=publishedMeta.rows &&
        publishedMeta.stocks===m.assets && publishedMeta.pool_hash===m.poolHash &&
        Number.isSafeInteger(publishedMeta.pool_version) && publishedMeta.pool_version>0 && typeof publishedMeta.pool_id==='string' && publishedMeta.pool_id.length>0 &&
        isDeepStrictEqual(publishedMeta.source_counts,o.sourceCounts),
        '原发布事实与快照范围、单位或股票池不一致。');
    }
    for (const line of lines) {
      const cells=parseHistoryCsvLine(line);
      const [date,code,name,o,c,h,l,v,a,source,adj,unit]=ix.map(i=>cells[i]);
      const key=code+date;
      check(cells.length===header.length && validDates.has(date) && stocks.get(code)===name && !seen.has(key) &&
        (m.source==='published'?realSources.has(source):source===m.source+'.daily.qfq') && adj==='qfq' && unit==='hands','日线存在重复、来源或口径错误。');
      check([o,c,h,l].every(n=>n!=='' && Number.isFinite(+n) && +n>0) && +h+1e-8>=Math.max(+o,+c,+l) &&
        +l-1e-8<=Math.min(+o,+c,+h) && v!=='' && Number.isFinite(+v) && +v>=0 &&
        (a==='' || (Number.isFinite(+a) && +a>=0)) && (source!=='tencent.daily.qfq' || a===''),'快照日线价格、成交量或成交额无效。');
      check(!sourceByCode.has(code) || sourceByCode.get(code)===source,'同一证券不能混接日线来源。');
      sourceByCode.set(code,source);
      seen.add(key);
      if (date===m.targetDate) last.add(code);
      if (date<first) first=date;
      if (a==='') missingAmount=true;
    }
    check(first===m.firstDate && last.size===m.assets,'快照日期或末日股票覆盖不完整。');
    if(publishedMeta) {
      const counts={};for(const source of sourceByCode.values())counts[source]=(counts[source]||0)+1;
      check(isDeepStrictEqual(counts,publishedMeta.source_counts),'快照真实来源计数与原发布事实不一致。');
    }
    if (validateCache.size>=12) validateCache.delete(validateCache.keys().next().value);
    validateCache.set(signature,missingAmount);
    return missingAmount;
  }
  function readPublication() {
    try {
      const runtime=warehousePath(project,'market');
      const status=JSON.parse(boundedFile(join(runtime,'status.json'),2*1024*1024));
      const meta=status.last_success;
      check(plain(meta) && typeof meta.snapshot==='string' && typeof meta.run_id==='string' &&
        meta.adjust==='qfq' && meta.volume_unit==='hands' && day(meta.data_date) &&
        Number.isSafeInteger(meta.rows) && meta.rows>0 && Number.isSafeInteger(meta.stocks) && meta.stocks>0 &&
        Number.isSafeInteger(meta.pool_version) && meta.pool_version>0 && typeof meta.pool_id==='string' && meta.pool_id.length>0,
        '采集中心缺少有效的成功发布记录或前复权单位证明。');
      const localTime=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
      const completedAfter=settings().completed_bar_after || '16:30';
      check(meta.data_date<localTime.slice(0,10) || meta.data_date===localTime.slice(0,10) && localTime.slice(11)>=completedAfter,
        '发布快照含尚未完成的交易日。');
      let path=resolve(project,meta.snapshot);
      const requestedRoot=resolve(projectRoot);
      if(requestedRoot!==project && path.startsWith(requestedRoot+sep))path=join(project,relative(requestedRoot,path));
      const sourcePath=relative(project,path).split(sep).join('/');
      check(!isAbsolute(sourcePath) && sourcePath===`outputs/live-market-data/snapshots/${meta.run_id}/daily-qfq.csv` && basename(path)==='daily-qfq.csv',
        '已发布日线必须指向本项目采集中心的固定快照。');
      const csv=boundedFile(path,512*1024*1024),cal=boundedFile(join(runtime,'calendar.json'),2*1024*1024);
      check(!csv.toString('utf8',0,120).includes('version https://git-lfs.github.com/spec/'),'已发布日线仍为LFS指针。');
      const calendar=JSON.parse(cal);
      check(calendar.source==='akshare.tool_trade_date_hist_sina' && Array.isArray(calendar.dates) && calendar.dates.length>0 &&
        calendar.dates.every((d,i)=>day(d)&&(!i||d>calendar.dates[i-1])) && calendar.dates.includes(meta.data_date),'原发布交易日历无效或未覆盖截止日。');
      const {header,rows}=csvTable(csv),names=new Map();
      check(rows.length===meta.rows && ['date','code','name','open','close','high','low','volume','amount','source','adjust'].every(k=>header.includes(k)),
        '发布记录与日线行数或必要字段不一致。');
      for(const row of rows) {
        check(/^[036]\d{5}$/.test(row.code) && row.name && (!names.has(row.code)||names.get(row.code)===row.name), '已发布证券代码或名称无效。');
        if(header.includes('security'))check(row.security===row.code+(row.code.startsWith('6')?'.XSHG':'.XSHE'),'已发布证券交易所标识错误。');
        if(header.includes('volume_unit'))check(row.volume_unit==='hands','已发布成交量单位不一致。');
        names.set(row.code,row.name);
      }
      check(names.size===meta.stocks,'发布记录与日线股票数不一致。');
      const publication=Buffer.from(canonical(meta));
      const origin={schema:'published-market-data-origin.v1',publicationPath:'source-publication.json',publicationHash:hash(publication),
        sourcePath,sourceHash:hash(csv),calendarHash:hash(cal),sourceCounts:meta.source_counts};
      const stocks=[...names].map(([code,name])=>({code,name}));
      const firstDate=rows.reduce((first,row)=>row.date<first?row.date:first,meta.data_date);
      const days=calendar.dates.filter(d=>d>=firstDate && d<=meta.data_date);
      const normalized=header.includes('volume_unit')?csv:Buffer.from(csv.toString('utf8').replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/).map((line,i)=>line+(i?',hands':',volume_unit')).join('\n')+'\n');
      const manifest={schemaVersion:'research-market-data.v1',snapshotId:'md_00000000-0000-4000-8000-000000000000',scope:'factor-activity',source:'published',sourceLabel:'采集中心已发布日线',
        volumeUnit:'hands',adjustment:'qfq',requestedAsOf:null,targetDate:meta.data_date,firstDate,lastDate:meta.data_date,createdAt:new Date().toISOString(),requestHash:'0'.repeat(64),
        stocks,assets:stocks.length,poolHash:meta.pool_hash,coverage:{requested:stocks.length,completed:stocks.length,failed:0,failures:[]},rows:rows.length,origin};
      inspect({manifest,csv:normalized,cal:Buffer.from(JSON.stringify({source:calendar.source,dates:days})),publication,signature:hash(canonical(origin))});
      return {meta,origin,rows,calendar};
    } catch(error) {throw error.status ? error : fail('无法核验采集中心已发布日线、发布记录或真实日历。',422);}
  }
  function qualifyPublication(publication,stocks,config,startDate=settings().start_date || '2024-01-01') {
    const names=new Map(publication.rows.map(r=>[r.code,r.name]));
    const missing=stocks.filter(s=>names.get(s.code)!==s.name);
    const extra=[...names.keys()].filter(code=>!stocks.some(s=>s.code===code));
    check(!missing.length && !extra.length,
      `已发布日线股票池不匹配：发布 ${names.size} 只 / 请求 ${stocks.length} 只，缺 ${missing.length} 只${missing.length?'（'+missing.slice(0,8).map(s=>s.code).join('、')+(missing.length>8?' 等':'')+'）':''}；不能自动换池或缩池。`);
    const cutoff=config.asOf && config.asOf<publication.meta.data_date ? config.asOf : publication.meta.data_date;
    const dates=publication.calendar.dates.filter(d=>d>=startDate && d<=cutoff),target=dates.at(-1);
    check(target,'指定日期范围内没有已发布日线。');
    const rows=publication.rows.filter(r=>r.date>=startDate && r.date<=target);
    const minimum=settings().min_history_days || 240;
    for(const stock of stocks) {
      const bars=rows.filter(r=>r.code===stock.code);
      check(bars.length>=minimum && bars.some(r=>r.date===target),`已发布日线 ${stock.code} 在研究范围内历史不足或缺少截止日报价。`);
    }
    check(!needAmount(config) || rows.every(r=>r.amount!==''),'已发布日线缺少因子需要的真实成交额。');
    return {rows,dates,target};
  }
  function verifyPublishedCandidate(request,files,current) {
    check(isDeepStrictEqual(current.origin,request.publicationOrigin) && isDeepStrictEqual(files.manifest.origin,request.publicationOrigin),
      '本地核验期间原发布日线、日历或发布事实已变化。');
    const expected=qualifyPublication(current,request.stocks,{asOf:request.requestedAsOf,factors:request.requireAmount?[{id:'liquidity',enabled:true}]:[]},request.startDate);
    const candidate=csvTable(files.csv).rows;
    check(candidate.length===expected.rows.length && files.manifest.targetDate===expected.target &&
      isDeepStrictEqual(JSON.parse(files.cal).dates,expected.dates),'候选快照的日期或行数与原发布范围不一致。');
    const sourceRows=new Map(expected.rows.map(row=>[row.date+row.code,row]));
    for(const row of candidate) {
      const original=sourceRows.get(row.date+row.code);
      check(original && ['date','code','name','source','adjust'].every(k=>row[k]===original[k]) &&
        (!Object.hasOwn(original,'security') || row.security===original.security) &&
        ['open','close','high','low','volume','amount'].every(k=>row[k]===''?original[k]==='':original[k]!=='' && Number(row[k])===Number(original[k])),
        '候选日线与原发布真实报价或来源不一致。');
    }
  }
  const registryPath=(scope,source)=>internal(join(index,scope+'-'+source+'.json'));
  const registry=(scope,source)=>json(registryPath(scope,source),{snapshots:[],job:null});
  function recorded(scope,ref) {
    check(plain(ref) && idPattern.test(ref.snapshotId) && providerFor(scope,ref.source).available,'请提供有效的已发布来源和快照编号。');
    const entry=registry(scope,ref.source).snapshots.find(s=>s.id===ref.snapshotId);
    check(entry,'该来源尚未发布指定快照。');
    const files=readSnapshot(join(snapshots,ref.snapshotId));
    check(files.signature===entry.signature && files.manifest.snapshotId===ref.snapshotId &&
      files.manifest.scope===scope && files.manifest.source===ref.source,'已发布快照的内容或来源发生变化。');
    return files;
  }
  function resolveInput(scope,ref,config) {
    try {
      const files=recorded(scope,ref);
      if (Object.keys(ref).some(key=>!['snapshotId','source'].includes(key)))
        check(isDeepStrictEqual(ref,files.manifest),'保存的清单与已发布快照不一致。');
      check(matchStocks(files.manifest.stocks,sample(scope,config)),'快照与当前研究股票池不一致。');
      const missingAmount=inspect(files);
      check(!needAmount(config) || !missingAmount,'所选快照缺少因子需要的真实成交额。');
      return files.manifest;
    } catch(error) { throw error.status ? error : fail('无法核验研究快照文件。',422); }
  }
  function signature(manifest) {
    try {
      const files=recorded(manifest.scope,manifest);
      check(isDeepStrictEqual(files.manifest,manifest),'传入清单与已发布快照不一致。');
      return files.signature;
    } catch(error) { throw error.status ? error : fail('无法核验研究快照指纹。',422); }
  }
  function status(scope,source) {
    const provider=providerFor(scope,source);
    const result={scope,source,providers:providers.map(p=>({...p})),ready:null,job:null};
    if(source==='published') {
      const selected=result.providers.find(p=>p.id==='published');
      try {
        const saved=state(scope),stocks=sample(scope,saved.config),publication=readPublication();
        const names=new Map(publication.rows.map(r=>[r.code,r.name]));
        result.publication={source:'published',scope,sourceLabel:selected.label,lastDate:publication.meta.data_date,assets:publication.meta.stocks,rows:publication.meta.rows,
          coverage:{requested:stocks.length,completed:stocks.filter(s=>names.get(s.code)===s.name).length},
          missingCodes:stocks.filter(s=>names.get(s.code)!==s.name).map(s=>s.code),extraCodes:[...names.keys()].filter(code=>!stocks.some(s=>s.code===code))};
        qualifyPublication(publication,stocks,saved.config);
      } catch(error) {selected.available=false;selected.reason=error.status?error.message:'无法核验采集中心已发布日线。';}
    }
    if (!provider.available) return result;
    const record=registry(scope,source), saved=state(scope);
    if (record.snapshots.length) {
      const stocks=sample(scope,saved.config), poolHash=dailyPoolHash({managed_symbols:stocks});
      for (const entry of record.snapshots.filter(e=>e.poolHash===poolHash).reverse()) {
        try {
          const files=recorded(scope,{snapshotId:entry.id,source});
          const missingAmount=inspect(files);
          if(needAmount(saved.config) && missingAmount)continue;
          if (matchStocks(files.manifest.stocks,stocks)) {result.ready=files.manifest;break;}
        } catch { /* Modified or broken snapshots cannot be advertised as verified. */ }
      }
    }
    if (record.job?.state==='running') {
      const progress=json(internal(join(jobs,record.job.jobId,'progress.json')),record.job.progress);
      result.job={...record.job,progress};
      if (!ownerAlive(scope,record.job.jobId)) Object.assign(result.job,{state:'failed',error:'服务已中断，本次任务未发布快照。'});
    } else result.job=record.job;
    return result;
  }
  const lockPath=scope=>internal(join(jobs,scope+'.lock'));
  function ownerAlive(scope,jobId) {
    const lock=json(lockPath(scope),null);
    if (!Number.isInteger(lock?.pid) || lock.pid<=0 || (jobId && lock.jobId!==jobId)) return false;
    try {process.kill(lock.pid,0);return true;} catch(e) {return e.code==='EPERM';}
  }
  function lockScope(scope,jobId) {
    const busy=()=>fail('该研究已有行情任务正在进行。',409);
    if (running.has(scope)) throw busy();
    const path=lockPath(scope);
    // Install a fully written lease atomically so another server cannot observe a partial PID.
    const lease=join(jobs,jobId+'.lease'), reclaim=path+'.reclaim';
    writeFileSync(lease,JSON.stringify({pid:process.pid,jobId}),{flag:'wx'});
    try {
      try { linkSync(lease,path); }
      catch(error) {
        if (error.code!=='EEXIST') throw error;
        if (ownerAlive(scope)) throw busy();
        try { linkSync(lease,reclaim); }
        catch(e) { if(e.code==='EEXIST') throw busy(); throw e; }
        try {
          if (ownerAlive(scope)) throw busy();
          rmSync(path,{force:true});
          try {linkSync(lease,path);}
          catch(e) {if(e.code==='EEXIST') throw busy();throw e;}
        } finally {rmSync(reclaim,{force:true});}
      }
    } finally {rmSync(lease,{force:true});}
    running.set(scope,jobId);
  }
  async function execute(request,jobDir,job) {
    const {scope,source}=request;
    const path=registryPath(scope,source);
    let publishedDir=null, committed=false;
    try {
      const outcome=await worker(request,jobDir);
      if (outcome?.progress) job.progress=outcome.progress;
      if (outcome?.state!=='succeeded') throw fail(outcome?.error || '研究行情任务失败。',422);
      const latest=state(scope);
      check(latest.revision===request.revision && latest.configHash===request.configHash &&
        matchStocks(request.stocks,sample(scope,latest.config)),'采集期间研究参数或股票池已变化，请重新拉取。');
      const candidate=internal(join(jobDir,'candidate')), files=readSnapshot(candidate), m=files.manifest;
      check(m.sourceLabel===request.sourceLabel && m.snapshotId===request.snapshotId && m.scope===scope && m.source===source && m.requestHash===request.requestHash &&
        m.requestedAsOf===request.requestedAsOf && matchStocks(m.stocks,request.stocks),'采集结果与本次请求不符。');
      const missingAmount=inspect(files);
      if(source==='published')verifyPublishedCandidate(request,files,readPublication());
      check(!request.requireAmount || !missingAmount,'所选行情缺少因子需要的真实成交额。');
      const record=registry(scope,source);
      const destination=internal(join(snapshots,m.snapshotId));
      renameSync(candidate,destination); publishedDir=destination;
      if(source==='published')verifyPublishedCandidate(request,readSnapshot(destination),readPublication());
      record.snapshots.push({id:m.snapshotId,poolHash:m.poolHash,signature:files.signature});
      Object.assign(job,{state:'succeeded',snapshotId:m.snapshotId,progress:m.coverage});
      atomic(path,{...record,job}); committed=true;
    } catch(error) {
      job.state='failed';delete job.snapshotId;
      job.progress=json(internal(join(jobDir,'progress.json')),job.progress);
      job.error=error.status ? error.message : '研究行情任务未能通过核验或发布。';
      atomic(path,{...registry(scope,source),job});
    } finally {
      try {
        if (publishedDir && !committed) rmSync(internal(publishedDir),{recursive:true,force:true});
        rmSync(internal(join(jobDir,'candidate')),{recursive:true,force:true});
      } finally {
        running.delete(scope); rmSync(lockPath(scope),{force:true});
      }
    }
  }
  function start(input) {
    check(plain(input) && Object.keys(input).every(k=>['scope','source','revision','configHash'].includes(k)),
      '取数请求只接受研究、来源和已保存参数版本。');
    const {scope,source,revision,configHash}=input, provider=providerFor(scope,source);
    if (!provider.available) throw fail(provider.reason,422);
    const saved=state(scope);
    if (revision!==saved.revision || configHash!==saved.configHash) throw fail('研究参数版本已变化，请先保存。',409);
    if (source==='tencent' && needAmount(saved.config)) throw fail('腾讯缺少真实成交额，无法用于已启用的成交额因子。',422);
    const stocks=sample(scope,saved.config), options=settings(), jobId=randomUUID();
    const publication=source==='published'?readPublication():null;
    if(publication)qualifyPublication(publication,stocks,saved.config);
    const request={scope,source,revision,configHash,...(publication?{publicationOrigin:publication.origin}:{}),poolHash:dailyPoolHash({managed_symbols:stocks}),
      startDate:options.start_date || '2024-01-01',requestedAsOf:saved.config.asOf || null};
    Object.assign(request,{projectRoot:project,requestHash:jsonHash(request),jobId,snapshotId:'md_'+randomUUID(),sourceLabel:provider.label,stocks,
      completedBarAfter:options.completed_bar_after || '16:30',minHistoryDays:options.min_history_days || 240,
      sourceIntervalSeconds:Number.isFinite(options.source_interval_seconds) ? Math.max(0.6,options.source_interval_seconds) : 0.6,
      retries:Number.isInteger(options.retries) ? Math.min(1,Math.max(0,options.retries)) : 1,
      timeout:options.request_timeout || 10,requireAmount:Boolean(needAmount(saved.config))});
    directory(jobs); directory(index); directory(snapshots);
    lockScope(scope,jobId);
    const job={jobId,scope,source,state:'running',progress:initialProgress(stocks.length)};
    try {
      const jobDir=directory(join(jobs,jobId));
      atomic(registryPath(scope,source),{...registry(scope,source),job});
      const response=status(scope,source);
      void execute(request,jobDir,job).catch(()=>{ /* Disk write failures leave no registered new snapshot. */ });
      return response;
    } catch(error) {running.delete(scope);rmSync(lockPath(scope),{force:true});throw error;}
  }
  async function handle(req,res,pathname) {
    if (!pathname.startsWith('/research-data-api/')) return false;
    try {
      if (req.method==='GET' && pathname==='/research-data-api/status') {
        const params=new URL(req.url,'http://localhost').searchParams;
        sendJson(res,status(params.get('scope'),params.get('source')));
      } else if (req.method==='POST' && pathname==='/research-data-api/refresh') {
        sendJson(res,start(await requestBody(req)),202);
      } else throw fail('研究行情接口无效。',404);
    } catch(error) {sendJson(res,{error:error.status ? error.message : '无法读取或保存研究行情状态。'},error.status || 500);}
    return true;
  }
  // An unpinned calculation may only bind to a complete snapshot of the current publication.
  // Earlier releases and independent sources require a deliberate snapshot selection.
  function currentPublishedInput(scope,config){
    const current=readPublication(),stocks=sample(scope,config);
    const expected=qualifyPublication(current,stocks,config);
    const ready=status(scope,'published').ready;
    check(ready && isDeepStrictEqual(current.origin,ready.origin) && ready.targetDate===expected.target &&
      ready.rows===expected.rows.length,'请先在数据共享中核验当前发布日线并生成对应的研究快照。');
    return resolveInput(scope,ready,config);
  }
  return {handle,status,resolveInput,signature,currentPublishedInput};
}
