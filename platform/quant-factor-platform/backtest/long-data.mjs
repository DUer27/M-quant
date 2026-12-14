import {defaultFractionalPolicy} from '../assets/fractional-shares.js';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openSync,readSync,closeSync,readFileSync,existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {prepareBacktestConfig} from './contracts.mjs';
import {DEFAULT_BACKTEST_CONFIG,FIRST_STRATEGY_SPEC} from './spec.mjs';
import {prepareCorporateActions} from './corporate-actions.mjs';
import {createLongValidationCache} from './long-validation-cache.mjs';
import {inspectLongMarketRequest,auditLongMarket,longUniverses,inspectLongFactorRequest,auditLongFactors} from './long-data-validation.mjs';
import {resolveLongUniverse} from './long-universe.mjs';

const annualPeriod={start:'2023-01-01',end:'2025-12-31',endPolicy:'explicit'};
export const LONG_DEFAULT_CONFIG={...structuredClone(DEFAULT_BACKTEST_CONFIG),
  period:annualPeriod,
  corporateActions:{...DEFAULT_BACKTEST_CONFIG.corporateActions,fractionalSharePolicy:defaultFractionalPolicy(annualPeriod)},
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
export function openLongDataset(projectRoot,{verifyHash=true,includeFactors=true,validationCache=true,validationCoordinator,onProgress=()=>{},universeId,strategyId,period,expectedUniverseBinding}={}){
  const inspected=inspectLongSnapshot(projectRoot);
  if(!inspected.available)throw blocked(inspected.message,inspected.code);
  const {manifest,file}=inspected;
  const universe=universeId?resolveLongUniverse(projectRoot,{universeId,strategyId,period},manifest.universe?.id||'all_a'):null;
  if(expectedUniverseBinding!==undefined&&(universe?.identity.sha256||null)!==expectedUniverseBinding)throw blocked('年度任务提交后历史股票池输入已改变，请重新提交','LONG_UNIVERSE_CHANGED');
  const validation=verifyHash&&validationCache?createLongValidationCache({projectRoot,database:file,snapshotId:manifest.snapshotId,dependencyFiles:universe?.files||[]}):null;
  const reusedHash=validation?.hashVerified()===true;
  if(verifyHash){
    onProgress({phase:reusedHash?'loading_verified_data':'verifying_snapshot',processed:0,total:0});
    if(!reusedHash&&fileSha256(file)!==manifest.sha256)throw blocked('年度SQLite快照SHA-256不匹配，停止执行');
    if(validation&&!validation.unchanged())throw blocked('年度快照在核验期间发生变化，请重新提交','LONG_SNAPSHOT_CHANGED');
    if(!reusedHash)validation?.saveHash();
  }
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const store=createLongStore(db,{includeFactors,universe});
    store.integrityValidation=verifyHash?(reusedHash?'cached':'full'):'skipped';
    if(validation){store.validationCache=validation;if(validationCoordinator)store.validationCoordinator=validationCoordinator;}
    return {manifest,store,close:()=>db.close()};
  }catch(e){db.close();throw e;}
}
export async function openLongDatasetAsync(projectRoot,options={}){
  const coordinator=options.validationCoordinator;
  if(!coordinator||options.validationCache===false||options.verifyHash===false)return openLongDataset(projectRoot,options);
  const inspected=inspectLongSnapshot(projectRoot);
  if(!inspected.available)throw blocked(inspected.message,inspected.code);
  const validation=createLongValidationCache({projectRoot,database:inspected.file,snapshotId:inspected.manifest.snapshotId});
  return coordinator.run(validation.coordinationKey('integrity'),()=>openLongDataset(projectRoot,options),()=>options.onProgress?.({phase:'waiting_for_validation',processed:0,total:0}));
}
export function createLongStore(db,{includeFactors=true,universe}={}){
  const meta=Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(r=>[r.key,JSON.parse(r.value)]));
  if(meta.schema!=='mquant-long-snapshot.v1')throw blocked('不支持的年度快照结构');
  if(universe&&meta.universe?.id!=='all_a')throw blocked('外部沪深300成分只能绑定已核验的全A原价底库','HISTORICAL_UNIVERSE_REQUIRED');
  if(universe){meta.universe={...meta.universe,id:universe.identity.universeId,membership:'point_in_time'};
    meta.evidence={...meta.evidence,historicalMembership:{verified:true,source:universe.identity.sourceFiles[1].file,sha256:universe.identity.sha256,policy:universe.identity.policy}};}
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
  function loadFactors(date){return includeFactors?factorQuery.all(date).map(row=>{const payload=JSON.parse(row.payload);return {code:row.code,...(payload.schema==='mquant-factor-values.v2'?{values:payload.values,availability:payload.availability}:{values:payload}),availableAt:row.available_at};}):[];}
  function loadMarketDay(date){
    if(cache.has(date))return cache.get(date);
    const result={bars:Object.fromEntries(barQuery.all(date).map(r=>[r.code,JSON.parse(r.payload)])),
      members:universe?(universe.members[date]||[]):memberQuery.all(date)};
    cache.set(date,result);while(cache.size>3)cache.delete(cache.keys().next().value);return result;
  }
  function loadDay(date){const data=loadMarketDay(date);if(!Object.hasOwn(data,'factors'))data.factors=loadFactors(date);return data;}
  const bars=Object.fromEntries(Object.keys(stocks).map(code=>[code,new Proxy({}, {get:(_,date)=>typeof date==='string'?loadMarketDay(date).bars[code]:undefined})]));
  const benchmark=Object.fromEntries(db.prepare('SELECT date,close FROM benchmark ORDER BY date').all().map(r=>[r.date,r.close]));
  return {meta,calendar,stocks,bars,benchmark,loadDay,loadMarketDay,loadFactors,cacheSize:()=>cache.size,universeBinding:universe?.identity||null,
    loadHistoryWindow:(code,date,count)=>historyQuery.all(code,date,count).map(r=>({date:r.date,...JSON.parse(r.payload)}))};
}
export function auditLongData(store,config,{onProgress=()=>{},factorMode='snapshot'}={}){
  const validation=store.validationCache;
  const unchanged=()=>{if(validation&&!validation.unchanged())throw blocked('年度快照在核验期间发生变化，请重新提交','LONG_SNAPSHOT_CHANGED');};
  unchanged();if(!['snapshot','computed'].includes(factorMode))throw TypeError('未知年度因子读取方式');
  const request=inspectLongMarketRequest(store,config),{dates,baseDate}=request;
  if(factorMode==='snapshot')inspectLongFactorRequest(store,config);
  let market=validation?.readMarket(config);
  const marketCached=!!market&&market.baseDate===baseDate&&market.dates.length===dates.length&&market.dates.every((date,index)=>date===dates[index]);
  let marketSaved=marketCached;
  if(!marketCached){market=auditLongMarket(store,config,request,{onProgress});unchanged();marketSaved=validation?.saveMarket(config,market)===true;}
  const universes=longUniverses(market,config);
  let factors={factorRows:0,originalUndefinedRows:0},factorsCached=factorMode==='computed',factorsSaved=factorsCached;
  if(factorMode==='snapshot'){
    const cached=validation?.readFactors(config),expected=dates.reduce((count,date)=>count+universes[date].length,0);
    factorsCached=!!cached&&cached.factorRows===expected;factorsSaved=factorsCached;
    if(factorsCached)factors=cached;
    else{factors=auditLongFactors(store,dates,universes,{onProgress});unchanged();factorsSaved=validation?.saveFactors(config,factors)===true;}
  }
  const corporate=prepareCorporateActions(store.stocks,store.calendar,config.period.start,config.period.end);unchanged();
  const mode=marketCached&&factorsCached?'cached':'full';
  if(mode==='cached'||marketCached)onProgress({phase:'loading_verified_data',stage:mode==='cached'?'all':'market',processed:dates.length,total:dates.length});
  return {dates,baseDate,historyDates:store.calendar,bars:store.bars,benchmark:store.benchmark,corporateSchedule:corporate.schedule,universes,
    audit:{status:'verified_long_snapshot',universe:store.meta.universe.id,requestedRange:config.period,tradingDays:dates.length,...market.audit,
      factorRows:factors.factorRows,originalUndefinedRows:factors.originalUndefinedRows,formula:store.meta.formula,corporateActions:corporate.audit,evidence:store.meta.evidence,calendarYears:store.meta.calendarYears,
      validation:{mode,market:marketCached?'cached':'full',factors:factorMode==='computed'?'computed':factorsCached?'cached':'full',integrity:store.integrityValidation||'uncached',cacheStored:marketSaved&&factorsSaved,verifiedAt:market.verifiedAt||new Date().toISOString()}}};
}

export async function auditLongDataAsync(store,config,options={}){
  if(!store.validationCoordinator||!store.validationCache)return auditLongData(store,config,options);
  inspectLongMarketRequest(store,config);
  if((options.factorMode||'snapshot')==='snapshot')inspectLongFactorRequest(store,config);
  return store.validationCoordinator.run(store.validationCache.coordinationKey('market',config),()=>auditLongData(store,config,options),()=>options.onProgress?.({phase:'waiting_for_validation',processed:0,total:0}));
}
