import {FIRST_STRATEGY_SPEC} from './spec.mjs';
import {historicalExecutionRule} from './market-rules.mjs';
import {validateFactorAvailability} from './factor-availability.mjs';

const blocked=(message,code='LONG_DATA_BLOCKED')=>Object.assign(Error(message),{status:409,code});
const day=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const knownAt=(value,at)=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&Date.parse(value)<=Date.parse(at);

export function inspectLongMarketRequest(store,config){
  const {meta,calendar}=store;
  if(meta.universe?.id!==config.universe.id||meta.universe?.membership!=='point_in_time')throw blocked(`策略请求历史股票池 ${config.universe.id}，年度数据提供 ${meta.universe?.id||'未知'}；缺少匹配的逐日历史成分，不能替换股票池`,'HISTORICAL_UNIVERSE_REQUIRED');
  const required=['historicalMembership','delistedCoverage','symbolHistory','corporateActions','tradingStatus','dailyPriceLimits','benchmark'];
  const missing=required.filter(key=>meta.evidence?.[key]?.verified!==true||!meta.evidence[key].source);
  if(missing.length)throw blocked('年度数据证据未齐：'+missing.join('、'));
  if(!Array.isArray(calendar)||!calendar.length||calendar.some((date,index)=>!day(date)||index&&date<=calendar[index-1]))throw blocked('年度交易日历无效');
  const dates=calendar.filter(date=>date>=config.period.start&&date<=config.period.end),first=calendar.indexOf(dates[0]),baseDate=calendar[first-1];
  if(first<126||!baseDate||!dates.length)throw blocked('缺少完整年度交易日历或126日预热');
  for(let year=Number(config.period.start.slice(0,4));year<=Number(config.period.end.slice(0,4));year++)if(meta.calendarYears?.[year]?.verified!==true||!meta.calendarYears[year].source||calendar.filter(date=>date.startsWith(String(year))).length!==meta.calendarYears[year].sessions)throw blocked(year+'年交易日历不完整或未取得来源证明');
  return {dates,baseDate};
}

// 这里只检查共用原始输入，保存已验证的上市天数/ST列以便不同策略重新筛选。
export function auditLongMarket(store,config,request,{onProgress=()=>{}}={}){
  const {meta,stocks}=store,{dates,baseDate}=request,eligibility={};
  let minMembers=Infinity,maxMembers=0,barRows=0;const seenMembers=new Set();
  for(const [index,date] of [baseDate,...dates].entries()){
    const data=store.loadMarketDay?store.loadMarketDay(date):store.loadDay(date),members=data.members.map(row=>row.code);
    if(!members.length||new Set(members).size!==members.length)throw blocked(date+'历史成员为空或重复');
    if(meta.universe.id==='all_a'){
      const active=Object.keys(stocks).filter(code=>stocks[code].ipoDate<=date&&(!stocks[code].outDate||stocks[code].outDate>date)),set=new Set(members);
      if(active.length!==members.length||active.some(code=>!set.has(code)))throw blocked(date+'全A成员与历史上市退市主表不一致，禁止遗漏成员或静默缩池');
    }
    if(meta.universe.id==='csi300'&&members.length!==300||meta.universe.id==='csi500'&&members.length!==500)throw blocked(date+'指数成分数量不符');
    const listedSessions=[],st=[];
    for(const member of data.members){
      const code=member.code,stock=stocks[code],bar=data.bars[code];
      if(!stock||!day(stock.ipoDate)||stock.ipoDate>date||stock.outDate&&stock.outDate<=date||!member.source||!knownAt(member.available_at,date+'T18:30:00+08:00'))throw blocked(date+' '+code+'历史成员、生命周期或可见时间无效');
      if(!bar||bar.date!==date||bar.code!==code||bar.adjustflag!=='3'||!['0','1'].includes(bar.tradestatus)||!['0','1'].includes(bar.isST)||!Number.isInteger(bar.listedSessions)||bar.listedSessions<1)throw blocked(date+' '+code+'缺少明确原价、状态或上市天数');
      for(const field of ['open','high','low','close','preclose','volume','amount'])if(typeof bar[field]!=='number'||!Number.isFinite(bar[field]))throw blocked(date+' '+code+'无效字段'+field);
      if(Math.min(bar.open,bar.high,bar.low,bar.close,bar.preclose)<=0||bar.volume<0||bar.amount<0||bar.high<Math.max(bar.open,bar.close,bar.low)||bar.low>Math.min(bar.open,bar.close,bar.high)||bar.tradestatus==='1'&&!bar.volume)throw blocked(date+' '+code+'OHLCV异常');
      if(date!==baseDate&&bar.tradestatus==='1')historicalExecutionRule(code,date,bar,stock);
      listedSessions.push(bar.listedSessions);st.push(Number(bar.isST));seenMembers.add(code);barRows++;
    }
    if(date!==baseDate){eligibility[date]={codes:members,listedSessions,st};minMembers=Math.min(minMembers,members.length);maxMembers=Math.max(maxMembers,members.length);}
    if(!(store.benchmark[date]>0))throw blocked(date+'缺少沪深300基准');
    if(index%20===0)onProgress({phase:'auditing',stage:'market',date,processed:index,total:dates.length});
  }
  return {dates,baseDate,eligibility,audit:{symbols:seenMembers.size,minMembers,maxMembers,barRows}};
}

export function longUniverses(market,config){
  return Object.fromEntries(market.dates.map(date=>{const row=market.eligibility[date];return [date,row.codes.filter((_code,index)=>row.st[index]===0&&row.listedSessions[index]>=config.universe.minListedTradingDays)];}));
}

export function inspectLongFactorRequest(store,config){
  const {meta}=store;
  if(meta.strategyId!==FIRST_STRATEGY_SPEC.id||meta.variant!==FIRST_STRATEGY_SPEC.variant||meta.minListedTradingDays!==config.universe.minListedTradingDays)throw blocked('年度快照策略或因子上市过滤与本次配置不符');
  if(!/^[a-f0-9]{64}$/.test(meta.formula?.formulaSha256||'')||Object.entries(FIRST_STRATEGY_SPEC.factorWeights).some(([key,value])=>meta.formula.factorWeights?.[key]!==value))throw blocked('年度快照缺少原公式版本或权重不一致');
  if(meta.evidence?.factorWarmup?.verified!==true||!meta.evidence.factorWarmup.source)throw blocked('年度数据证据未齐：factorWarmup');
}

export function auditLongFactors(store,dates,universes,{onProgress=()=>{}}={}){
  let factorRows=0,originalUndefinedRows=0;
  for(const [index,date] of dates.entries()){
    const eligible=universes[date],rows=store.loadFactors?store.loadFactors(date):store.loadDay(date).factors,factors=new Map(rows.map(row=>[row.code,row]));
    if(factors.size!==eligible.length||rows.length!==eligible.length)throw blocked(date+'年度因子截面不完整，不静默删股票');
    for(const code of eligible){
      const row=factors.get(code);if(!row||!knownAt(row.availableAt,date+'T18:30:00+08:00'))throw blocked(date+' '+code+'因子缺失或来自未来');
      if(validateFactorAvailability(row,{allowUndefined:true,sessionDate:date})){
        const end=store.calendar.indexOf(date),expected=store.calendar.slice(end-19,end+1),history=store.loadHistoryWindow?.(code,date,20);
        if(expected.length!==20||row.availability.windowStart!==expected[0]||!history||history.length!==20||history.some((bar,i)=>bar.date!==expected[19-i]||bar.tradestatus!=='0'||bar.volume!==0||bar.amount!==0))throw blocked(date+' '+code+'无定义因子缺少已验收的连续20日零成交停牌证据');
        originalUndefinedRows++;
      }
      factorRows++;
    }
    if(index%20===0)onProgress({phase:'auditing',stage:'factors',date,processed:index,total:dates.length});
  }
  return {factorRows,originalUndefinedRows};
}
