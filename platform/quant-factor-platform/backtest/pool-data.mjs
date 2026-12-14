import {defaultFractionalPolicy} from '../assets/fractional-shares.js';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DEFAULT_BACKTEST_CONFIG} from './spec.mjs';
import {prepareBacktestConfig,canonicalJson} from './contracts.mjs';
import {poolStrategy,POOL_VARIANT} from './pool-strategies.mjs';
import {poolBlocked,selectPoolCandidates} from './pool-adapter.mjs';
import {timestamp} from './adapters/data-access.mjs';
import {prepareCorporateActions} from './corporate-actions.mjs';
import {historicalExecutionRule,feesOnDate} from './market-rules.mjs';
import {FEE_RULES} from './short-data.mjs';

export const poolHash=value=>createHash('sha256').update(typeof value==='string'||Buffer.isBuffer(value)?value:canonicalJson(value)).digest('hex');
export const usesShortPoolRules=(config,spec=poolStrategy(config.strategy.id))=>spec.feeModel==='short_202611'&&config.period.start>=FEE_RULES.validFrom&&config.period.end<=FEE_RULES.validThrough;
const validDay=day=>typeof day==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(day)&&new Date(day+'T00:00:00Z').toISOString().slice(0,10)===day;
export function poolDefaultConfig(spec,period){
  const config=structuredClone(DEFAULT_BACKTEST_CONFIG);
  config.corporateActions.fractionalSharePolicy=defaultFractionalPolicy(period);
  config.strategy={id:spec.id,version:'v1',variant:spec.variant||POOL_VARIANT};
  config.period={...period,endPolicy:'explicit'};config.universe.id=spec.universe;
  if(spec.mode==='lcr_fixed_dynamic'){config.universe.membership='fixed_research_hindsight';config.universe.includeDelisted=false;}
  if(spec.mode==='lcr_pool_dynamic')config.universe.membership='last_observed_historical_slice';
  config.universe.minListedTradingDays=60;config.benchmark.id=spec.benchmarkId||'000905.XSHG';
  config.portfolio.selectionCount=spec.topN;config.portfolio.maxHoldings=spec.topN;
  if(spec.maxSingleWeight!==undefined)config.portfolio.maxSingleWeight=spec.maxSingleWeight;
  config.portfolio.rebalanceEveryTradingDays=spec.mode.includes('dynamic')?1:5;
  return config;
}
export function preparePoolConfig(input,snapshot){
  const spec=poolStrategy(input?.strategy?.id);if(!spec)throw poolBlocked('策略池中尚无本策略执行规则');
  const defaults=poolDefaultConfig(spec,snapshot.period);
  const patch={...input,strategy:{...defaults.strategy,...input.strategy},period:{...defaults.period,...input.period},universe:{...defaults.universe,...input.universe},benchmark:{...defaults.benchmark,...input.benchmark},portfolio:{...defaults.portfolio,...input.portfolio}};
  if(patch.strategy.variant!==defaults.strategy.variant||patch.strategy.version!=='v1')throw poolBlocked('策略执行口径或版本不符');
  if(patch.universe.id!==spec.universe||patch.universe.membership!==defaults.universe.membership||patch.universe.includeDelisted!==defaults.universe.includeDelisted||patch.benchmark.id!==defaults.benchmark.id||patch.universe.minListedTradingDays!==60)throw poolBlocked('策略股票池、基准或上市过滤与原始输入不一致');
  if(patch.period.endPolicy!=='explicit'||patch.period.start<snapshot.period.start||patch.period.end>snapshot.period.end)throw poolBlocked(`本策略输入仅覆盖 ${snapshot.period.start} 至 ${snapshot.period.end}，请明确选择其中区间`);
  // 复用公共参数、交易时序、费用和风险边界校验，再恢复已登记的策略身份。
  const validated=prepareBacktestConfig({...patch,strategy:DEFAULT_BACKTEST_CONFIG.strategy,universe:{...patch.universe,id:'csi500',membership:'point_in_time',includeDelisted:true}}).config;
  const config={...validated,strategy:patch.strategy,universe:patch.universe};
  if(config.portfolio.selectionCount>config.portfolio.maxHoldings)throw poolBlocked('选股数量超过持仓上限');
  if(spec.maxSingleWeight!==undefined&&config.portfolio.maxSingleWeight>spec.maxSingleWeight)throw poolBlocked('本策略原执行包的单股权重上限为'+spec.maxSingleWeight);
  if(spec.mode.includes('dynamic')&&config.portfolio.rebalanceEveryTradingDays!==1)throw poolBlocked('信号驱动版本必须逐日检查持仓规则');
  return {config,configHash:poolHash(config)};
}
const cache=new Map();
export function inspectPoolSnapshot(projectRoot,strategyId){
  if(!poolStrategy(strategyId))throw poolBlocked('策略未登记');
  const directory=join(projectRoot,'outputs/pool-backtest/inputs',strategyId),manifestFile=join(directory,'latest.json');
  if(!existsSync(manifestFile))throw poolBlocked('执行规则已接入，尚缺本策略冻结输入；需准备原始因子、历史股票池、原价、交易状态及公司行动',poolStrategy(strategyId).missingInputCode||'POOL_SNAPSHOT_REQUIRED');
  const manifest=JSON.parse(readFileSync(manifestFile,'utf8'));
  if(!/^[a-f0-9]{64}$/.test(manifest.snapshotId||'')||manifest.strategyId!==strategyId)throw poolBlocked('策略输入清单或身份无效');
  const file=join(directory,manifest.snapshotId+'.json'),stat=statSync(file);
  if(!stat.isFile()||!stat.size)throw poolBlocked('策略输入文件为空','POOL_SNAPSHOT_REQUIRED');
  return {manifest,file,bytes:stat.size,mtimeMs:stat.mtimeMs};
}
export function readPoolSnapshot(projectRoot,strategyId){
  const {manifest,file,bytes:size,mtimeMs}=inspectPoolSnapshot(projectRoot,strategyId),key=file+':'+size+':'+mtimeMs;
  if(cache.has(key))return cache.get(key);
  const bytes=readFileSync(file);if(poolHash(bytes)!==manifest.snapshotId)throw poolBlocked('策略输入SHA-256不匹配');
  const result={manifest,snapshot:JSON.parse(bytes),file};
  cache.clear();cache.set(key,result);return result;
}
export function validatePoolData(snapshot,config){
  const spec=poolStrategy(config.strategy.id);
  const shortRules=usesShortPoolRules(config,spec);
  if(snapshot.schema!=='pool-backtest-snapshot.v1'||snapshot.strategyId!==spec.id||snapshot.variant!==(spec.variant||POOL_VARIANT)||snapshot.universe.id!==spec.universe)throw poolBlocked('输入快照策略、口径或股票池不匹配');
  if(spec.universe!=='fixed_research'&&snapshot.universe.membership!==config.universe.membership)throw poolBlocked('输入历史成分口径不匹配');
  if(!Array.isArray(snapshot.sourceFiles)||!snapshot.sourceFiles.length||snapshot.sourceFiles.some(row=>!row.file||!/^[a-f0-9]{64}$/.test(row.sha256)))throw poolBlocked('输入缺少来源文件指纹');
  if(!snapshot.sourcePolicy||!snapshot.sourceScriptSha256||snapshot.benchmark?.id!==config.benchmark.id)throw poolBlocked('输入缺少数据口径、公式版本或基准身份');
  if(spec.requiredEvidence&&!snapshot.sourceFiles.some(row=>row.file===spec.source))throw poolBlocked('专属输入缺少本策略原公式文件指纹','STRATEGY_FORMULA_REQUIRED');
  for(const key of spec.requiredEvidence||[]){const evidence=snapshot.inputEvidence?.[key];
    if(evidence?.verified!==true||!Array.isArray(evidence.sourceFiles)||!evidence.sourceFiles.length||evidence.sourceFiles.some(row=>!snapshot.sourceFiles.some(source=>source.file===row.file&&source.sha256===row.sha256)))throw poolBlocked('缺少原策略输入证据：'+key,spec.missingInputCode);
  }
  const calendar=snapshot.calendar;
  if(!Array.isArray(calendar)||calendar.some((day,i)=>!validDay(day)||i&&day<=calendar[i-1]))throw poolBlocked('历史交易日历无效');
  const first=calendar.findIndex(day=>day>=config.period.start&&day<=config.period.end);
  const last=calendar.findLastIndex(day=>day>=config.period.start&&day<=config.period.end);
  if(first<1||last<first)throw poolBlocked('所选日期不在交易日历中或缺少起始基点');
  const dates=calendar.slice(first,last+1),baseDate=calendar[first-1],bars={},stocks=snapshot.stocks;
  if(!stocks||!Object.keys(stocks).length)throw poolBlocked('缺少证券与行情');
  for(const [code,stock] of Object.entries(stocks)){
    if(!/^\d{6}$/.test(code)||!validDay(stock.ipoDate)||!Array.isArray(stock.adjustments)||!Array.isArray(stock.dividends))throw poolBlocked('证券主表或公司行动来源缺失');
    if(!Array.isArray(stock.bars)||new Set(stock.bars.map(row=>row.date)).size!==stock.bars.length)throw poolBlocked(code+'行情日期重复或缺失');
    const byDay=new Map(stock.bars.map(row=>[row.date,row]));bars[code]={};
    for(const date of [baseDate,...dates]){
      if(date<stock.ipoDate||stock.outDate&&date>=stock.outDate)continue;
      const row=byDay.get(date);if(!row||row.code!==code||row.adjustflag!=='3'||!['0','1'].includes(row.tradestatus)||!['0','1'].includes(row.isST))throw poolBlocked(`${code} ${date} 缺少明确原价或历史交易状态`);
      for(const key of ['open','high','low','close','preclose','volume','amount'])if(typeof row[key]!=='number'||!Number.isFinite(row[key]))throw poolBlocked(`${code} ${date} 缺少 ${key}`);
      if(Math.min(row.open,row.high,row.low,row.close,row.preclose)<=0||row.volume<0||row.amount<0||row.high<Math.max(row.open,row.low,row.close)||row.low>Math.min(row.open,row.high,row.close)||row.tradestatus==='1'&&!row.volume)throw poolBlocked('行情或成交状态冲突');
      if(date!==baseDate&&row.tradestatus==='1'&&!shortRules)historicalExecutionRule(code,date,row,stock);
      bars[code][date]=row;
    }
  }
  const signalDates=dates.filter((_day,index)=>index%config.portfolio.rebalanceEveryTradingDays===0);
  // 最后一天不再发出无法在本区间成交的新调仓指令。
  const requiredDates=signalDates.filter(date=>date!==dates.at(-1));
  let excludedRows=0;
  for(const date of requiredDates){
    const factor=snapshot.factorSnapshots?.[date],asOf=date+'T18:30:00+08:00';
    if(!factor||!factor.sourceVersion||timestamp(factor.asOf)>timestamp(asOf)||!Array.isArray(factor.members)||!factor.members.length||new Set(factor.members).size!==factor.members.length||!factor.membershipSource)throw poolBlocked(date+' 缺少当时可见的因子截面或股票池');
    if(spec.universe==='fixed_research'){
      if(config.universe.membership!=='fixed_research_hindsight'||snapshot.universe.membership!=='fixed_research_hindsight')throw poolBlocked('固定最新名单必须明确标记事后选样，不得冒充历史股票池');
      timestamp(factor.membershipAvailableAt);
    }else if(timestamp(factor.membershipAvailableAt)>timestamp(asOf))throw poolBlocked('股票池来自未来');
    if(spec.universe==='csi500'&&factor.members.length!==500)throw poolBlocked(date+'历史中证500原始成分必须完整提供500只');
    if(spec.universe==='csi300'&&factor.members.length!==300)throw poolBlocked(date+'历史沪深300原始成分必须完整提供300只');
    const rows=factor.rows||[],excluded=factor.excluded||[],codes=[...rows,...excluded].map(row=>row.code),members=new Set(factor.members);
    if(codes.length!==members.size||new Set(codes).size!==members.size||codes.some(code=>!members.has(code)))throw poolBlocked(date+'因子覆盖不完整，缺失不能静默缩池');
    for(const row of rows){
      if(!bars[row.code]?.[date]||bars[row.code][date].isST!=='0')throw poolBlocked(date+'因子包含池外、失效或ST样本');
      if(timestamp(row.dataAsOf)>timestamp(asOf)||timestamp(row.availableAt)>timestamp(asOf)||timestamp(row.availableAt)<timestamp(row.dataAsOf))throw poolBlocked(date+'因子来自未来或时点不明');
      if(Object.keys(row.values||{}).some(key=>/future|forward_return|target_return/i.test(key)))throw poolBlocked('交易输入禁止包含未来收益标签');
    }
    selectPoolCandidates(spec,rows,[],config.portfolio.selectionCount);
    for(const row of excluded)if(!row.reason)throw poolBlocked('排除样本必须有明确原因');
    excludedRows+=excluded.length;
  }
  const benchmark=Object.fromEntries(snapshot.benchmark.rows.map(row=>[row.date,row.close]));
  if(new Set(snapshot.benchmark.rows.map(row=>row.date)).size!==snapshot.benchmark.rows.length)throw poolBlocked('基准日期重复');
  for(const date of [baseDate,...dates]){if(!(benchmark[date]>0))throw poolBlocked(date+'基准行情缺失');if(!shortRules&&date!==baseDate)feesOnDate(date);}
  const corporate=prepareCorporateActions(stocks,calendar,config.period.start,config.period.end);
  return {dates,baseDate,bars,benchmark,corporateSchedule:corporate.schedule,requiredDates,
    audit:{status:'passed_for_pool_snapshot',strategyId:spec.id,tradingDays:dates.length,symbols:Object.keys(stocks).length,universe:spec.universe,membershipPolicy:config.universe.membership,hindsightSelected:spec.universe==='fixed_research',excludedRows,factorNames:Object.keys(spec.factors),sourcePolicy:snapshot.sourcePolicy,sourceFiles:snapshot.sourceFiles,sourceScriptSha256:snapshot.sourceScriptSha256,corporateActions:corporate.audit,limitations:[spec.boundary,snapshot.sourcePolicy]}};
}
