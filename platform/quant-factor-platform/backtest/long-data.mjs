import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openSync,readSync,closeSync,readFileSync,existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {prepareBacktestConfig} from './contracts.mjs';
import {DEFAULT_BACKTEST_CONFIG,FIRST_STRATEGY_SPEC} from './spec.mjs';
import {prepareCorporateActions} from './corporate-actions.mjs';
import {historicalExecutionRule} from './market-rules.mjs';
import {validateFactorAvailability} from './factor-availability.mjs';
import {createLongValidationCache} from './long-validation-cache.mjs';

export const LONG_DEFAULT_CONFIG={...structuredClone(DEFAULT_BACKTEST_CONFIG),
  period:{start:'2023-01-01',end:'2025-12-31',endPolicy:'explicit'},
  universe:{...DEFAULT_BACKTEST_CONFIG.universe,id:'all_a',minListedTradingDays:126}};
export const LONG_SCHEMA=`
CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE calendar(date TEXT PRIMARY KEY);
CREATE TABLE securities(code TEXT PRIMARY KEY,name TEXT NOT NULL,exchange TEXT NOT NULL,ipo_date TEXT NOT NULL,out_date TEXT,source TEXT NOT NULL);
CREATE TABLE bars(date TEXT NOT NULL,code TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(date,code));
CREATE TABLE memberships(date TEXT NOT NULL,code TEXT NOT NULL,available_at TEXT NOT NULL,source TEXT NOT NULL,PRIMARY KEY(date,code));
CREATE TABLE factors(date TEXT NOT NULL,code TEXT NOT NULL,payload TEXT NOT NULL,available_at TEXT NOT NULL,PRIMARY KEY(date,code));
CREATE TABLE actions(code TEXT NOT NULL,payload TEXT NOT NULL);
CREATE TABLE benchmark(date TEXT PRIMARY KEY,close REAL NOT NULL CHECK(close>0));
CREATE INDEX bars_by_code ON bars(code,date);
CREATE INDEX factors_by_code ON factors(code,date);
`;
export const blocked=(message,code='LONG_DATA_BLOCKED')=>Object.assign(Error(message),{status:409,code});
const day=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const knownAt=(value,at)=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&Date.parse(value)<=Date.parse(at);
export function prepareLongConfig(input={}){
  const prepared=prepareBacktestConfig({...input,period:{...LONG_DEFAULT_CONFIG.period,...input.period},universe:{...LONG_DEFAULT_CONFIG.universe,...input.universe}}),c=prepared.config;
  if(c.period.endPolicy!=='explicit')throw blocked('2023—2025历史回测请明确设置开始日期和结束日期');
  if(c.period.start<'2023-01-01'||c.period.end>'2025-12-31')throw blocked('当前年度交易规则验收范围为2023—2025；其他年份须补齐对应有效期规则');
  if(c.benchmark.id!=='000300.XSHG')throw blocked('年度首版基准为沪深300价格指数');
  if(c.strategy.id===FIRST_STRATEGY_SPEC.id&&c.universe.minListedTradingDays<126)throw blocked('年度版原公式需要至少126条历史预热，最少上市交易日须明确设置为126或以上');
  return prepared;
}
export function fileSha256(file){
  const hash=createHash('sha256'),fd=openSync(file,'r'),buffer=Buffer.alloc(1024*1024);
  try{let length;while((length=readSync(fd,buffer,0,buffer.length,null)))hash.update(buffer.subarray(0,length));}finally{closeSync(fd);}
  return hash.digest('hex');
}
export function inspectLongSnapshot(projectRoot){
  const root=join(projectRoot,'outputs/long-backtest'),path=join(root,'latest-snapshot.json');
  if(!existsSync(path))return {available:false,manifest:null,code:'LONG_SNAPSHOT_REQUIRED',message:'年度数据尚未部署：未找到年度快照清单，请先准备或迁移已验收的三年数据。'};
  let manifest;
  try{manifest=JSON.parse(readFileSync(path,'utf8'));}catch{return {available:false,manifest:null,code:'LONG_SNAPSHOT_INVALID',message:'年度快照清单无法读取，请核对服务器的数据部署。'};}
  if(!/^[a-f0-9]{64}$/.test(manifest?.snapshotId)||manifest.sha256!==manifest.snapshotId||manifest.file!=='data.sqlite')return {available:false,manifest,code:'LONG_SNAPSHOT_INVALID',message:'年度快照清单无效，请重新核对配套清单和数据库。'};
  const file=join(root,'snapshots',manifest.snapshotId,'data.sqlite');
  try{const info=statSync(file);if(info.isFile()&&info.size>0)return {available:true,manifest,file,bytes:info.size};}catch{}
  return {available:false,manifest,code:'LONG_SNAPSHOT_FILE_MISSING',message:'年度快照清单已更新，但服务器缺少对应的 data.sqlite 数据库或文件为空；请先迁移年度数据，Git代码更新不会自动同步本机数据库。'};
}
export function openLongDataset(projectRoot,{verifyHash=true,includeFactors=true,validationCache=true,onProgress=()=>{}}={}){
  const inspected=inspectLongSnapshot(projectRoot);
  if(!inspected.available)throw blocked(inspected.message,inspected.code);
  const {manifest,file}=inspected;
  const validation=verifyHash&&validationCache?createLongValidationCache({projectRoot,database:file,snapshotId:manifest.snapshotId}):null;
  const reusedHash=validation?.hashVerified()===true;
  if(verifyHash){
    onProgress({phase:reusedHash?'loading_verified_data':'verifying_snapshot',processed:0,total:0});
    if(!reusedHash&&fileSha256(file)!==manifest.sha256)throw blocked('年度SQLite快照SHA-256不匹配，停止执行');
    if(validation&&!validation.unchanged())throw blocked('年度快照在核验期间发生变化，请重新提交','LONG_SNAPSHOT_CHANGED');
    if(!reusedHash)validation?.saveHash();
  }
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const store=createLongStore(db,{includeFactors});
    store.integrityValidation=verifyHash?(reusedHash?'cached':'full'):'skipped';
    if(validation)store.validationCache=validation;
    return {manifest,store,close:()=>db.close()};
  }catch(e){db.close();throw e;}
}
export function createLongStore(db,{includeFactors=true}={}){
  const meta=Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(r=>[r.key,JSON.parse(r.value)]));
  if(meta.schema!=='mquant-long-snapshot.v1')throw blocked('不支持的年度快照结构');
  const calendar=db.prepare('SELECT date FROM calendar ORDER BY date').all().map(r=>r.date);
  const stocks=Object.fromEntries(db.prepare('SELECT * FROM securities ORDER BY code').all().map(r=>[r.code,
    {name:r.name,security:r.exchange+'.'+r.code,exchange:r.exchange,ipoDate:r.ipo_date,outDate:r.out_date,source:r.source,adjustments:[],dividends:[]}]));
  for(const r of db.prepare('SELECT code,payload FROM actions').all()){
    if(!stocks[r.code])throw blocked('公司行动包含证券主表外代码');
    const a=JSON.parse(r.payload);
    if(a.kind==='adjustment')stocks[r.code].adjustments.push(a.row);else if(a.kind==='dividend')stocks[r.code].dividends.push(a.row);else throw blocked('未知公司行动来源记录类型');
  }
  const barQuery=db.prepare('SELECT code,payload FROM bars WHERE date=? ORDER BY code');
  const memberQuery=db.prepare('SELECT code,available_at,source FROM memberships WHERE date=? ORDER BY code');
  const factorQuery=db.prepare('SELECT code,payload,available_at FROM factors WHERE date=? ORDER BY code');
  const historyQuery=db.prepare('SELECT date,payload FROM bars WHERE code=? AND date<=? ORDER BY date DESC LIMIT ?');
  const cache=new Map();
  function loadDay(date){
    if(cache.has(date))return cache.get(date);
    const result={bars:Object.fromEntries(barQuery.all(date).map(r=>[r.code,JSON.parse(r.payload)])),
      members:memberQuery.all(date),factors:includeFactors?factorQuery.all(date).map(r=>{
        const payload=JSON.parse(r.payload);
        return {code:r.code,...(payload.schema==='mquant-factor-values.v2'?{values:payload.values,availability:payload.availability}:{values:payload}),availableAt:r.available_at};
      }):[]};
    cache.set(date,result);while(cache.size>3)cache.delete(cache.keys().next().value);return result;
  }
  const bars=Object.fromEntries(Object.keys(stocks).map(code=>[code,new Proxy({}, {get:(_,date)=>typeof date==='string'?loadDay(date).bars[code]:undefined})]));
  const benchmark=Object.fromEntries(db.prepare('SELECT date,close FROM benchmark ORDER BY date').all().map(r=>[r.date,r.close]));
  return {meta,calendar,stocks,bars,benchmark,loadDay,cacheSize:()=>cache.size,
    loadHistoryWindow:(code,date,count)=>historyQuery.all(code,date,count).map(r=>({date:r.date,...JSON.parse(r.payload)}))};
}
function auditLongDataUncached(store,config,{onProgress=()=>{},factorMode='snapshot'}={}){
  const {meta,calendar,stocks}=store;
  if(!['snapshot','computed'].includes(factorMode))throw TypeError('未知年度因子读取方式');
  const sourceFactors=factorMode==='snapshot';
  if(meta.universe?.id!==config.universe.id||meta.universe?.membership!=='point_in_time')throw blocked(`策略请求历史股票池 ${config.universe.id}，年度数据提供 ${meta.universe?.id||'未知'}；缺少匹配的逐日历史成分，不能替换股票池`,'HISTORICAL_UNIVERSE_REQUIRED');
  if(sourceFactors&&(meta.strategyId!==FIRST_STRATEGY_SPEC.id||meta.variant!==FIRST_STRATEGY_SPEC.variant||meta.minListedTradingDays!==config.universe.minListedTradingDays))throw blocked('年度快照策略或因子上市过滤与本次配置不符');
  if(sourceFactors&&(!/^[a-f0-9]{64}$/.test(meta.formula?.formulaSha256||'')||Object.entries(FIRST_STRATEGY_SPEC.factorWeights).some(([k,v])=>meta.formula.factorWeights?.[k]!==v)))throw blocked('年度快照缺少原公式版本或权重不一致');
  const required=['historicalMembership','delistedCoverage','symbolHistory','corporateActions','tradingStatus','dailyPriceLimits','benchmark',...(sourceFactors?['factorWarmup']:[])];
  const missing=required.filter(k=>meta.evidence?.[k]?.verified!==true||!meta.evidence[k].source);
  if(missing.length)throw blocked('年度数据证据未齐：'+missing.join('、'));
  if(!Array.isArray(calendar)||!calendar.length||calendar.some((d,i)=>!day(d)||i&&d<=calendar[i-1]))throw blocked('年度交易日历无效');
  const dates=calendar.filter(d=>d>=config.period.start&&d<=config.period.end),first=calendar.indexOf(dates[0]),baseDate=calendar[first-1];
  const startYear=Number(config.period.start.slice(0,4)),endYear=Number(config.period.end.slice(0,4));
  if(first<126||!baseDate||!dates.length)throw blocked('缺少完整年度交易日历或126日预热');
  for(let y=startYear;y<=endYear;y++)if(meta.calendarYears?.[y]?.verified!==true||!meta.calendarYears[y].source||calendar.filter(d=>d.startsWith(String(y))).length!==meta.calendarYears[y].sessions)throw blocked(y+'年交易日历不完整或未取得来源证明');
  let minMembers=Infinity,maxMembers=0,barRows=0,factorRows=0,originalUndefinedRows=0;
  const seenMembers=new Set(),membersByDay={};
  for(const [index,date] of [baseDate,...dates].entries()){
    const data=store.loadDay(date),members=data.members.map(r=>r.code);
    if(!members.length||new Set(members).size!==members.length)throw blocked(date+'历史成员为空或重复');
    if(meta.universe.id==='all_a'){
      const activeCodes=Object.keys(stocks).filter(code=>stocks[code].ipoDate<=date&&(!stocks[code].outDate||stocks[code].outDate>date));
      const memberSet=new Set(members);
      if(activeCodes.length!==members.length||activeCodes.some(code=>!memberSet.has(code)))throw blocked(date+'全A成员与历史上市退市主表不一致，禁止遗漏成员或静默缩池');
    }
    if(meta.universe.id==='csi300'&&members.length!==300||meta.universe.id==='csi500'&&members.length!==500)throw blocked(date+'指数成分数量不符');
    const eligible=[];
    for(const r of data.members){
      const stock=stocks[r.code],bar=data.bars[r.code];
      if(!stock||!day(stock.ipoDate)||stock.ipoDate>date||stock.outDate&&stock.outDate<=date||!r.source||!knownAt(r.available_at,date+'T18:30:00+08:00'))throw blocked(date+' '+r.code+'历史成员、生命周期或可见时间无效');
      if(!bar||bar.date!==date||bar.code!==r.code||bar.adjustflag!=='3'||!['0','1'].includes(bar.tradestatus)||!['0','1'].includes(bar.isST)||!Number.isInteger(bar.listedSessions)||bar.listedSessions<1)throw blocked(date+' '+r.code+'缺少明确原价、状态或上市天数');
      for(const k of ['open','high','low','close','preclose','volume','amount'])if(typeof bar[k]!=='number'||!Number.isFinite(bar[k]))throw blocked(date+' '+r.code+'无效字段'+k);
      if(Math.min(bar.open,bar.high,bar.low,bar.close,bar.preclose)<=0||bar.volume<0||bar.amount<0||bar.high<Math.max(bar.open,bar.close,bar.low)||bar.low>Math.min(bar.open,bar.close,bar.high)||bar.tradestatus==='1'&&!bar.volume)throw blocked(date+' '+r.code+'OHLCV异常');
      if(date!==baseDate&&bar.tradestatus==='1')historicalExecutionRule(r.code,date,bar,stock);
      if(bar.isST==='0'&&bar.listedSessions>=config.universe.minListedTradingDays)eligible.push(r.code);
      seenMembers.add(r.code);barRows++;
    }
    if(date!==baseDate){
      if(sourceFactors){
      const factorMap=new Map(data.factors.map(r=>[r.code,r]));
      if(factorMap.size!==eligible.length||data.factors.length!==eligible.length)throw blocked(date+'年度因子截面不完整，不静默删股票');
      for(const code of eligible){
        const r=factorMap.get(code);if(!r||!knownAt(r.availableAt,date+'T18:30:00+08:00'))throw blocked(date+' '+code+'因子缺失或来自未来');
        if(validateFactorAvailability(r,{allowUndefined:true,sessionDate:date})){
          const end=calendar.indexOf(date),expected=calendar.slice(end-19,end+1);
          const history=store.loadHistoryWindow?.(code,date,20);
          if(expected.length!==20||r.availability.windowStart!==expected[0]||!history||history.length!==20
            ||history.some((b,i)=>b.date!==expected[19-i]||b.tradestatus!=='0'||b.volume!==0||b.amount!==0))throw blocked(date+' '+code+'无定义因子缺少已验收的连续20日零成交停牌证据');
          originalUndefinedRows++;
        }
        factorRows++;
      }
      }
      membersByDay[date]=eligible;minMembers=Math.min(minMembers,members.length);maxMembers=Math.max(maxMembers,members.length);
    }
    if(!(store.benchmark[date]>0))throw blocked(date+'缺少沪深300基准');
    if(index%20===0)onProgress({phase:'auditing',date,processed:index,total:dates.length});
  }
  const corporate=prepareCorporateActions(stocks,calendar,config.period.start,config.period.end);
  return {dates,historyDates:calendar,baseDate,bars:store.bars,benchmark:store.benchmark,corporateSchedule:corporate.schedule,universes:membersByDay,
    audit:{status:'verified_long_snapshot',universe:meta.universe.id,requestedRange:config.period,tradingDays:dates.length,
      symbols:seenMembers.size,minMembers,maxMembers,barRows,factorRows,originalUndefinedRows,formula:meta.formula,corporateActions:corporate.audit,
      evidence:meta.evidence,calendarYears:meta.calendarYears}};
}

export function auditLongData(store,config,{onProgress=()=>{},factorMode='snapshot'}={}){
  const validation=store.validationCache;
  if(validation&&!validation.unchanged())throw blocked('年度快照在运行前发生变化，请重新提交','LONG_SNAPSHOT_CHANGED');
  const cached=validation?.readAudit(config,factorMode);
  const dates=store.calendar.filter(date=>date>=config.period.start&&date<=config.period.end);
  if(cached&&cached.dates.length===dates.length&&cached.dates.every((date,index)=>date===dates[index])
    &&cached.baseDate===store.calendar[store.calendar.indexOf(dates[0])-1]){
    const corporate=prepareCorporateActions(store.stocks,store.calendar,config.period.start,config.period.end);
    onProgress({phase:'loading_verified_data',processed:dates.length,total:dates.length});
    return {dates:cached.dates,baseDate:cached.baseDate,historyDates:store.calendar,bars:store.bars,benchmark:store.benchmark,
      corporateSchedule:corporate.schedule,universes:cached.universes,
      audit:{...cached.audit,corporateActions:corporate.audit,validation:{mode:'cached',integrity:store.integrityValidation,verifiedAt:cached.verifiedAt}}};
  }
  const data=auditLongDataUncached(store,config,{onProgress,factorMode});
  if(validation&&!validation.unchanged())throw blocked('年度快照在核验期间发生变化，请重新提交','LONG_SNAPSHOT_CHANGED');
  const saved=validation?.saveAudit(config,factorMode,data)===true;
  data.audit.validation={mode:'full',integrity:store.integrityValidation||'uncached',cacheStored:saved};
  return data;
}
