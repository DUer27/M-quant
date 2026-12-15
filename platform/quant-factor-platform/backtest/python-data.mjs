import {setImmediate} from 'node:timers/promises';
import {readCoreManifest,readCoreSnapshot,snapshotUniverse} from './core-data.mjs';
import {prepareCorporateActions} from './corporate-actions.mjs';
import {inspectLongSnapshot,openLongDataset,auditLongDataAsync} from './long-data.mjs';
import {pythonError} from './python-contract.mjs';

const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const fail=(message,code='PYTHON_DATA_BLOCKED')=>{throw pythonError(message,code);};
const numeric=['open','high','low','close','preclose','volume','amount'];
const visibleTime=row=>row.availableAt||row.date+'T15:00:00+08:00';

export async function validatePythonSnapshot(snapshot,config,onProgress=()=>{}){
  if(!['core-backtest-snapshot.v1','python-daily-snapshot.v1'].includes(snapshot?.schema))fail('不支持的 Python 日线快照格式','DATASET_UNAVAILABLE');
  const universe=snapshotUniverse(snapshot),calendar=snapshot.calendar;
  if(universe.id!==config.universe.id||universe.membership!=='point_in_time')fail('请求股票池与冻结快照的历史股票池不一致','HISTORICAL_UNIVERSE_REQUIRED');
  if(!Array.isArray(calendar)||!calendar.length||calendar.some((d,i)=>!validDate(d)||i&&d<=calendar[i-1]))fail('交易日历无效');
  if(!snapshot.period||config.period.start<snapshot.period.start||config.period.end>snapshot.period.end)fail('请求区间未被本次冻结行情覆盖；没有截短请求日期','DATA_RANGE_MISSING');
  const dates=calendar.filter(d=>d>=config.period.start&&d<=config.period.end),first=calendar.indexOf(dates[0]),baseDate=calendar[first-1];
  if(!dates.length||!baseDate)fail('缺少区间交易日或起始估值交易日','DATA_RANGE_MISSING');
  const symbols=Object.keys(snapshot.stocks||{}).sort(),bars={},sourceBars=new Map();
  if(!symbols.length)fail('快照证券主表为空');
  let processed=0;
  for(const code of symbols){
    const stock=snapshot.stocks[code];
    if(!/^\d{6}$/.test(code)||typeof stock.security!=='string'||!validDate(stock.ipoDate)||!Array.isArray(stock.bars)||!Array.isArray(stock.adjustments)||!Array.isArray(stock.dividends))fail(code+'缺少证券身份、生命周期、明确公司行动或行情');
    const indexed=new Map(stock.bars.map(row=>[row.date,row]));if(indexed.size!==stock.bars.length)fail(code+'行情日期重复');sourceBars.set(code,indexed);bars[code]={};
    for(const day of [baseDate,...dates]){
      if(day<stock.ipoDate||stock.outDate&&day>=stock.outDate)continue;
      const raw=indexed.get(day);
      if(!raw||raw.code!==stock.security||raw.adjustflag!=='3'||!['0','1'].includes(raw.tradestatus)||!['0','1'].includes(raw.isST))fail(code+' '+day+'缺少明确原价或交易状态','FIELD_UNAVAILABLE');
      if(!Number.isFinite(Date.parse(visibleTime(raw)))||Date.parse(visibleTime(raw))>Date.parse(day+'T18:30:00+08:00'))fail(code+' '+day+'行情来自未来','FUTURE_DATA');
      const bar={code,date:day,tradestatus:raw.tradestatus,isST:raw.isST};
      for(const field of numeric){if(raw[field]===''||raw[field]===null||raw[field]===undefined||!Number.isFinite(Number(raw[field])))fail(code+' '+day+'缺少'+field,'FIELD_UNAVAILABLE');bar[field]=Number(raw[field]);}
      if(Math.min(bar.open,bar.high,bar.low,bar.close,bar.preclose)<=0||bar.volume<0||bar.amount<0||bar.high<Math.max(bar.open,bar.low,bar.close)||bar.low>Math.min(bar.open,bar.high,bar.close)||bar.tradestatus==='1'&&!bar.volume)fail(code+' '+day+'OHLCV无效');
      bars[code][day]=bar;
      if(++processed%2000===0){onProgress({phase:'auditing',processed,total:symbols.length*dates.length});await setImmediate();}
    }
  }
  const universes={};
  for(const day of dates){
    const entry=snapshot.memberships?.[day];
    if(!entry||!Array.isArray(entry.members)||!entry.members.length||!Array.isArray(entry.versionDates)||!entry.versionDates.length||entry.versionDates.some(d=>!validDate(d)||d>day)||entry.members.some(r=>!validDate(r.updateDate)||r.updateDate>day))fail(day+'缺少当时可见的历史成分','HISTORICAL_UNIVERSE_REQUIRED');
    const members=entry.members.map(row=>row.code.split('.').at(-1));
    if(new Set(members).size!==members.length||members.some(code=>!snapshot.stocks[code]||!bars[code][day]))fail(day+'历史成分缺少行情或存在重复');
    if(universe.id==='csi300'&&members.length!==300||universe.id==='csi500'&&members.length!==500)fail(day+'历史成分数量不匹配');
    if(universe.id==='all_a'){const active=symbols.filter(code=>snapshot.stocks[code].ipoDate<=day&&(!snapshot.stocks[code].outDate||snapshot.stocks[code].outDate>day));if(!universe.membershipEvidence||!universe.includesHistoricalDelisted||active.length!==members.length||active.some(code=>!members.includes(code)))fail(day+'缺少完整历史全A成员及退市覆盖证据','HISTORICAL_UNIVERSE_REQUIRED');}
    universes[day]=members.filter(code=>bars[code][day].isST==='0'&&calendar.filter(d=>d>=snapshot.stocks[code].ipoDate&&d<=day).length>=config.universe.minListedTradingDays);
  }
  const benchmark=Object.fromEntries((snapshot.benchmark||[]).map(row=>[row.date,Number(row.close)]));
  if(config.benchmark.id!=='000300.XSHG'||[baseDate,...dates].some(day=>!(benchmark[day]>0)))fail('缺少本次请求基准的完整原始价格','FIELD_UNAVAILABLE');
  const corporate=prepareCorporateActions(snapshot.stocks,calendar,config.period.start,config.period.end);
  return {snapshot,stocks:snapshot.stocks,calendar,universeId:universe.id,sourceBars,
    history:(code,end,count)=>[...sourceBars.get(code).values()].filter(row=>row.date<=end).sort((a,b)=>a.date.localeCompare(b.date)).slice(-count),
    data:{dates,historyDates:calendar,baseDate,bars,benchmark,universes,corporateSchedule:corporate.schedule,audit:{status:'passed_for_python_daily_snapshot',source:snapshot.source,universe:universe.id,tradingDays:dates.length,symbols:symbols.length,corporateActions:corporate.audit,limitations:[snapshot.availabilityModel||'供应商历史日线重建；未提供逐字段原始发布档案', '不要求固定因子公式；仅校验行情、历史成员、公司行动和实际API请求']}}};
}

export async function openPythonDataset(projectRoot,config,onProgress=()=>{}){
  let core;try{core=readCoreManifest(projectRoot);}catch(error){if(error.code!=='ENOENT')throw error;}
  if(core?.period&&config.period.start>=core.period.start&&config.period.end<=core.period.end){
    const {snapshot,manifest}=readCoreSnapshot(projectRoot),dataset=await validatePythonSnapshot(snapshot,config,onProgress);
    return {...dataset,snapshotId:manifest.snapshotId,isLong:false,close(){}};
  }
  const availability=inspectLongSnapshot(projectRoot);
  if(!availability.available)fail(core?'请求区间未被现有日线快照覆盖，且没有可用的年度数据库':availability.message,core?'DATA_RANGE_MISSING':availability.code);
  const opened=openLongDataset(projectRoot,{includeFactors:false,onProgress});
  try{
    const data=await auditLongDataAsync(opened.store,config,{onProgress,factorMode:'computed'});
    return {snapshot:{stocks:opened.store.stocks},stocks:opened.store.stocks,calendar:opened.store.calendar,data,snapshotId:opened.manifest.snapshotId,universeId:opened.store.meta.universe.id,isLong:true,
      history:(code,end,count)=>opened.store.loadHistoryWindow(code,end,count).reverse(),close:opened.close,store:opened.store};
  }catch(error){opened.close();throw error;}
}

export function createPythonDataBroker(dataset,config,financials){
  let current=null;
  const securities=new Map(Object.entries(dataset.stocks).map(([code,stock])=>[stock.security,code]));
  const resolve=security=>{const code=securities.get(security);if(!code)fail('证券身份不在本次冻结主表中：'+security,'SECURITY_UNAVAILABLE');return code;};
  const asOf=()=>{if(!current)fail('当前尚无合法模拟决策时点','CALLBACK_CONTEXT_INVALID');return current.date+'T18:30:00+08:00';};
  const at=value=>{const time=value??asOf();if(typeof time!=='string')fail('数据截止时间必须为ISO字符串');const parsed=Date.parse(time.length===10?time+'T18:30:00+08:00':time);if(!Number.isFinite(parsed))fail('无效的数据截止时间');if(parsed>Date.parse(asOf()))fail('禁止请求模拟决策时点之后的数据','FUTURE_DATA');return {time:parsed,date:new Date(parsed+8*3600000).toISOString().slice(0,10)};};
  const currentMembers=()=>{const rows=dataset.data.universes[current?.date];return Array.isArray(rows)?rows:rows?.codes||[];};
  const normalizeSecurities=input=>{const values=typeof input==='string'?[input]:input;if(!Array.isArray(values)||!values.length||new Set(values).size!==values.length)fail('securities 必须为非空且不重复的证券标识数组');return values.map(security=>({security,code:resolve(security)}));};
  const currentData=input=>{const requested=input??currentMembers().map(code=>dataset.stocks[code].security);if(Array.isArray(requested)&&!requested.length)return {};return Object.fromEntries(normalizeSecurities(requested).map(({security,code})=>{const row=dataset.data.bars[code]?.[current.date];if(!row)fail(security+'当前行情不可用','FIELD_UNAVAILABLE');return [security,{...row,security,datetime:current.date+'T15:00:00+08:00',availableAt:asOf(),sourceVersion:dataset.snapshotId}];}));};
  return {setContext:value=>{current=value;},resolve,currentMembers,currentData,
    call(method,params={}){
      asOf();
      if(method==='get_current_data')return currentData(params.securities);
      if(method==='get_fundamentals'){
        if(!financials)fail('本次 Python 运行尚未配置历史财务提供者','CAPABILITY_UNAVAILABLE');
        const end=at(params.as_of),symbols=normalizeSecurities(params.securities);
        if(params.as_of!=null&&!validDate(params.as_of.slice(0,10)))fail('财务截止日期无效');
        if(params.as_of!=null&&!validDate(params.as_of)&&!/T.*(?:Z|[+-]\d\d:\d\d)$/.test(params.as_of))
          fail('财务截止时间需要日期或带时区的时间');
        return financials.getFinancialsAsOf({codes:symbols.map(s=>s.code),fields:params.fields,asOf:new Date(end.time).toISOString()})
          .then(result=>result.rows.map((row,i)=>({...row,security:symbols[i].security,sourceVersion:result.sourceVersion.split(',')[i]})));
      }
      if(method==='get_universe'){const end=at(params.as_of);if(params.universe_id!==dataset.universeId)fail('本次数据没有请求的历史股票池','HISTORICAL_UNIVERSE_REQUIRED');const rows=dataset.data.universes[end.date];if(!rows)fail('缺少该时点的历史成员','HISTORICAL_UNIVERSE_REQUIRED');return (Array.isArray(rows)?rows:rows.codes).map(code=>dataset.stocks[code].security);}
      if(method!=='get_history')fail('Python 数据API尚未实现：'+method,'CAPABILITY_UNAVAILABLE');
      if((params.frequency||'1d')!=='1d'||(params.adjust||'none')!=='none')fail('本次仅提供原价日线；请求的频率或复权数据未接入','CAPABILITY_UNAVAILABLE');
      if(!Number.isInteger(params.count)||params.count<1||params.count>10000||!Array.isArray(params.fields)||!params.fields.length||params.fields.some(f=>typeof f!=='string'||!f))fail('历史窗口或字段参数无效');
      const codes=normalizeSecurities(params.securities),end=at(params.end),rows=[];
      if(codes.length*params.count>200000)fail('单次历史查询超过200000条，请分批取数','RESOURCE_LIMIT_EXCEEDED');
      for(const {security,code} of codes){
        let requested=params.count,candidates=dataset.history(code,end.date,requested),visible=candidates.filter(row=>Date.parse(visibleTime(row))<=end.time);
        while(visible.length<params.count&&candidates.length===requested&&requested<10000){requested=Math.min(10000,Math.max(requested+1,requested*2));candidates=dataset.history(code,end.date,requested);visible=candidates.filter(row=>Date.parse(visibleTime(row))<=end.time);}
        const history=visible.slice(-params.count);
        if(history.length!==params.count)fail(security+'历史窗口不足 '+params.count+' 条','INSUFFICIENT_WARMUP');
        for(const raw of history){const row={security,datetime:raw.date+'T15:00:00+08:00',availableAt:visibleTime(raw),sourceVersion:dataset.snapshotId};for(const field of params.fields){if(!Object.hasOwn(raw,field)||raw[field]===''||raw[field]===null||raw[field]===undefined)fail(security+'缺少历史字段 '+field,'FIELD_UNAVAILABLE');row[field]=numeric.includes(field)?Number(raw[field]):raw[field];if(typeof row[field]==='number'&&!Number.isFinite(row[field]))fail(security+'历史字段无效 '+field,'FIELD_UNAVAILABLE');}rows.push(row);}
      }
      return rows;
    },
  };
}
