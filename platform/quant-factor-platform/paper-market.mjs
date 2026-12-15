import {warehousePath} from './warehouse-paths.mjs';
// Read saved collection results only. This adapter never fetches data or submits orders.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {matchesHistoricalDailyPool} from './stock-library.mjs';
import {validateIntradayObservation} from './paper-intraday.mjs';
import {createAfterHoursOverlay} from './paper-after-hours.mjs';
import {createUnifiedHistory} from './paper-unified-history.mjs';

const number = (v, label, positive = false) => {
  const parsed=typeof v==='number'?v:typeof v==='string'&&/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v.trim())?Number(v):NaN;
  if (!Number.isFinite(parsed) || (positive ? parsed <= 0 : parsed < 0)) throw new Error(`${label}数值无效`);
  return parsed;
};
const optionalNumber = (v,label) => v==null || typeof v==='string'&&!v.trim() ? null : number(v,label);
const notReady = (source,message) => Object.assign(new Error(message),{code:'SOURCE_NOT_READY',source,status:409});
const day = v => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v) throw new Error('行情日期无效');
  return v;
};
const clock = v => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\+08:00$/.test(v) || !Number.isFinite(Date.parse(v))) throw new Error('行情时刻无效');
  day(v.slice(0, 10)); if (+v.slice(11, 13) > 23 || +v.slice(14, 16) > 59 || +v.slice(17, 19) > 59) throw new Error('行情时刻无效'); return v;
};
function bar(r, d, volume, amount) {
  const [o, h, l, c] = ['open', 'high', 'low', 'close'].map(k => number(r[k], k, true));
  if (h < Math.max(o, c) - 1e-8 || l > Math.min(o, c) + 1e-8 || h < l) throw new Error('OHLC范围冲突');
  const turnoverRate=optionalNumber(r.turnover_rate_pct,'换手率');
  const afterHoursVolume=optionalNumber(r.after_hours_volume_shares,'盘后量');
  const afterHoursAmount=optionalNumber(r.after_hours_amount_yuan,'盘后额');
  return { d: day(d), o, h, l, c, v: number(volume, '成交量'), amount: optionalNumber(amount,'成交额'),
    ...(turnoverRate==null?{}:{turnoverRate}),
    ...(afterHoursVolume==null?{}:{afterHoursVolume:afterHoursVolume/100}),
    ...(afterHoursAmount==null?{}:{afterHoursAmount}) };
}
function sortedUnique(rows, key) {
  const map = new Map(); let duplicates = 0;
  for (const row of rows) {
    const k = key(row), old = map.get(k);
    if (old && JSON.stringify(old) !== JSON.stringify(row)) throw new Error('同时间行情冲突');
    if (old) duplicates++; else map.set(k, row);
  }
  return { rows: [...map.values()].sort((a, b) => key(a).localeCompare(key(b))), duplicates };
}
function quote(q, volume, amount) {
  const b = bar({ ...q, close: q.last }, '2000-01-01', volume, amount);
  return { last: b.c, open: b.o, high: b.h, low: b.l, volume: b.v, amount: b.amount, volRatio: null };
}

export function combineSinaFeeds({network,history,rawHistory,stocks,poolVersion,sourceRevision,errors=[],builtAt=new Date().toISOString()}) {
  const symbols=[],unavailable=[],warnings=[...errors,'报价/分钟采用不复权；日线优先使用原前复权缓存，缺少时可读取独立不复权日线。每只股票、每个周期明确标注口径，不将不同口径拼成一条序列。','综合展示不授予策略或实时成交资格；分钟闭合和实时撮合仍未验收。'];
  if([network,history,rawHistory].some(feed=>feed?.meta?.poolVersion!==undefined&&feed.meta.poolVersion!==poolVersion))throw Error('新浪综合行情的股票池版本不一致');
  for(const stock of stocks) {
    const n=network?.symbols.find(s=>s.code===stock.code),h=history?.symbols.find(s=>s.code===stock.code)||rawHistory?.symbols.find(s=>s.code===stock.code);
    if(!n&&!h){unavailable.push({code:stock.code,reason:'报价、分钟与日线均无有效缓存'});continue;}
    if(n&&(n.provenance.quote!=='sina.quote'||n.provenance.adjust!=='none'))throw Error('综合行情报价来源或复权口径无效');
    if(h&&!((h.provenance.daily==='sina.daily.qfq'&&h.provenance.adjust==='qfq')||(h.provenance.daily==='sina.daily.raw'&&h.provenance.adjust==='none')))throw Error('综合行情日线来源或复权口径无效');
    const base=n||h;
    symbols.push({...base,name:stock.name,tag:'新浪综合',day:h?.day||[],min:n?.min||[],
      depth:n?.depth||{asks:[],bids:[]},
      provenance:{...base.provenance,daily:h?.provenance.daily||null,minute:n?.provenance.minute||null,
        adjust:n&&h&&h.provenance.adjust!=='none'?'by_series':base.provenance.adjust,quoteAdjust:n?'none':h?.provenance.adjust,minuteAdjust:n?.min.length?'none':null,dailyAdjust:h?.provenance.adjust||null,
        dailyAsOf:h?.provenance.sourceDate||null,dailyReceivedAt:h?.provenance.receivedAt||null,
        strategyEligible:false,closureVerified:false,
        componentErrors:[...(!n?['报价未接入，报价栏显示历史收盘']:[]),...(!h?['日线未接入，长周期不可用']:[]),...(n&&!n.min.length?['分钟未接入，分时/1分不可用']:[])]}});
  }
  if(!symbols.length)throw Error('新浪综合行情无可用数据：'+errors.join('；'));
  warnings.push(...(network?.meta.warnings||[]).filter(w=>!w.includes('不拼接前复权')), ...(history?.meta.warnings||[]).filter(w=>!w.includes('独立展示')));
  const coverage={quotes:symbols.filter(s=>s.provenance.quote==='sina.quote').length,minutes:symbols.filter(s=>s.min.length).length,daily:symbols.filter(s=>s.day.length).length,total:stocks.length};
  return {meta:{schema:'mquant.paper-market.v1',mode:'sina',source:'新浪综合行情',builtAt,poolVersion,sourceRevision,requested:stocks.length,available:symbols.length,unavailable,warnings,coverage,executionAllowed:false,
    isolation:'同一入口 · 分周期口径 · 仅供观察'},defaultSymbol:symbols[0].code,watchlist:symbols.map(s=>s.code),ticker:[],symbols};
}

export function createPaperMarket({ projectRoot, parseCsv, now = () => new Date(), runtimeRoot=process.env.M_QUANT_MARKET_DATA_DIR||warehousePath(projectRoot,'market') }) {
  const savedRoot = runtimeRoot;
  const overlayAfterHours=createAfterHoursOverlay({runtimeRoot:savedRoot});
  const unifiedHistory=createUnifiedHistory({projectRoot,runtimeRoot:savedRoot,now});
  const dailyRuntimeRoots=[...new Set([savedRoot,warehousePath(projectRoot,'market'),join(projectRoot,'outputs')])];
  let yearIndexStamp=-1,yearIndexCache=null;
  const read = path => {
    if (statSync(path).size > 12 * 1024 * 1024) throw new Error('数据文件过大');
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  };
  const json = path => JSON.parse(read(path));
  function yearIndex() {
    const path=join(savedRoot,'paper-universe/2026-daily-raw/manifest.json');
    if(!existsSync(path))return null;
    const stamp=statSync(path).mtimeMs;
    if(stamp!==yearIndexStamp){yearIndexCache=json(path);yearIndexStamp=stamp;}
    return yearIndexCache;
  }
  function dailyHistorySources(code) {
    return [
      {path:join(projectRoot,'outputs/sources/akshare/raw/a_share_daily',code+'.csv'),source:'akshare.history.qfq',adjust:'qfq',defaultVolumeUnit:'hands'},
      ...dailyRuntimeRoots.flatMap(root=>[
        {path:join(root,'cache',code+'.csv'),source:'market-data.daily-cache.qfq',adjust:'qfq',defaultVolumeUnit:'hands'},
        {path:join(root,'paper-universe/2026-daily-raw',code+'.csv'),source:'mquant.a-share-2026.daily',adjust:'none',defaultVolumeUnit:'shares'},
        {path:join(root,'history-archive/daily/sina-none',code+'.csv'),source:'sina.history.raw',adjust:'none',defaultVolumeUnit:'shares'},
        {path:join(root,'history-archive/daily/tencent-none',code+'.csv'),source:'tencent.history.raw',adjust:'none',defaultVolumeUnit:'hands'}
      ])
    ].filter((item,index,all)=>all.findIndex(other=>other.path===item.path)===index);
  }
  function readDailyCandidate(candidate,code,start,today) {
    const rows=[],sources=new Set();
    for(const row of parseCsv(read(candidate.path))){
      const d=String(row.date||'').slice(0,10);if(d<start||d>today||!/^\d{4}-\d{2}-\d{2}$/.test(d))continue;
      day(d);
      if(row.code&&String(row.code).split('.')[0].padStart(6,'0')!==code)throw Error('本地日线代码与所选股票不符');
      const declaredAdjust=String(row.adjust||candidate.adjust).toLowerCase();
      if(declaredAdjust!==candidate.adjust)throw Error('本地日线复权口径与来源目录不符');
      const source=String(row.source||candidate.source),unit=String(row.volume_unit||(
        source==='sina.history.raw'||/^(688|689)/.test(code)&&['akshare.stock_zh_a_hist_tx','tencent.ifzq.fqkline'].includes(source)?'shares':candidate.defaultVolumeUnit
      )).toLowerCase();
      const volume=number(row.volume,'成交量');
      rows.push({...bar({open:row.open,high:row.high,low:row.low,close:row.close,
        turnover_rate_pct:row.turnover_rate_pct??row.turnover??null,after_hours_volume_shares:row.after_hours_volume_shares??null,
        after_hours_amount_yuan:row.after_hours_amount_yuan??null},d,
        ['share','shares'].includes(unit)?volume/100:volume,row.amount),_source:source});
      sources.add(source);
    }
    return {adjust:candidate.adjust,rows:sortedUnique(rows,r=>r.d).rows,sources:[...sources],path:candidate.path};
  }
  function compatibleBars(a,b) {
    return ['o','h','l','c'].every(key=>Math.abs(a[key]-b[key])<=0.011)&&Math.abs(a.v-b.v)<=0.011;
  }
  const compatibleVolume=(a,b)=>Math.abs(a.v-b.v)<=1.01;
  function compareHistories(a,b) {
    const sufficientA=a.rows.length>=25,sufficientB=b.rows.length>=25;
    if(sufficientA!==sufficientB)return Number(sufficientB)-Number(sufficientA);
    return (sufficientA?b.rows.at(-1).d.localeCompare(a.rows.at(-1).d):0)||b.rows.length-a.rows.length||a.rows[0].d.localeCompare(b.rows[0].d)||b.rows.at(-1).d.localeCompare(a.rows.at(-1).d);
  }
  function combineDailyCandidates(candidates) {
    const usable=candidates.filter(candidate=>candidate.rows.length).sort(compareHistories);
    if(!usable.length)return null;
    const bars=new Map(usable[0].rows.map(row=>[row.d,row])),sources=new Set(usable[0].sources),fieldSources=new Set(),merged=[usable[0].path],skipped=[];
    for(const candidate of usable.slice(1)){
      const incoming=new Map(candidate.rows.map(row=>[row.d,row])),overlap=[...incoming.keys()].filter(date=>bars.has(date));
      if(!overlap.length){skipped.push('未验证复权序列重叠，未合并 '+candidate.sources.join('/'));continue;}
      const priceCompatible=overlap.every(date=>compatibleBars(bars.get(date),incoming.get(date)));
      let fieldRows=0;
      for(const date of overlap){
        const row=incoming.get(date),old=bars.get(date);if(!compatibleVolume(old,row))continue;
        const enriched={...old};
        if(enriched.amount==null&&row.amount!=null){enriched.amount=row.amount;fieldRows++;}
        if(enriched.turnoverRate==null&&row.turnoverRate!=null){enriched.turnoverRate=row.turnoverRate;fieldRows++;}
        if(enriched.afterHoursVolume==null&&row.afterHoursVolume!=null){enriched.afterHoursVolume=row.afterHoursVolume;fieldRows++;}
        if(enriched.afterHoursAmount==null&&row.afterHoursAmount!=null){enriched.afterHoursAmount=row.afterHoursAmount;fieldRows++;}
        bars.set(date,enriched);
      }
      if(!priceCompatible){
        if(fieldRows){candidate.sources.forEach(source=>fieldSources.add(source));skipped.push('复权价格不同，未拼接K线；仅按同日且成交量匹配补充量额字段：'+candidate.sources.join('/'));}
        else skipped.push('重叠OHLCV不一致，未合并 '+candidate.sources.join('/'));
        continue;
      }
      for(const [date,row] of incoming){
        const old=bars.get(date);
        if(!old){bars.set(date,row);continue;}
        const enriched={...old};
        for(const key of ['amount','turnoverRate','afterHoursVolume','afterHoursAmount'])if(enriched[key]==null&&row[key]!=null)enriched[key]=row[key];
        bars.set(date,enriched);
      }
      candidate.sources.forEach(source=>sources.add(source));merged.push(candidate.path);
    }
    return {rows:[...bars.values()].sort((a,b)=>a.d.localeCompare(b.d)),sources:[...sources].sort(),fieldSources:[...fieldSources].sort(),merged,skipped};
  }
  function dailyUniverse({query='',offset=0,limit=30}={}) {
    const library=json(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json'));
    let published=null;try{published=json(join(savedRoot,'paper-market/daily-records.json'));if(published.schema!=='mquant.paper-daily-records.v1'||!published.codes||Array.isArray(published.codes)||!Array.isArray(published.last_codes))throw Error('模拟盘日K记录索引无效');}catch(error){if(error.code!=='ENOENT')throw error;}
    query=String(query||'').trim().toLocaleLowerCase();offset=Number(offset);limit=Number(limit);
    if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>100)throw Error('全A历史股票列表分页参数无效');
    const stocks=library.stocks.filter(s=>!query||s.code.includes(query)||s.name.toLocaleLowerCase().includes(query));
    const index=yearIndex(),annual=new Map((index?.stocks||[]).map(row=>[row.code,row]));
    return {schema:'paper.daily-universe.v1',source:'本地股票管理库',poolVersion:library.version,total:stocks.length,offset,limit,
      publication:published?{runId:published.last_run,target:published.target,stocks:published.last_codes.length,totalStocks:Object.keys(published.codes).length}:null,
      records:stocks.slice(offset,offset+limit).map(({code,name,daily,quote,minute})=>({code,name,enabledDaily:!!daily,enabledQuote:!!quote,enabledMinute:!!minute,
        hasLocalHistory:!!published?.codes[code]||existsSync(join(savedRoot,'unified-history',code+'.json'))||dailyHistorySources(code).some(source=>existsSync(source.path)),
        dailyCollection:published?.codes[code]?{runId:published.codes[code].run_id,checkedThrough:published.codes[code].checked_through,rows:published.codes[code].rows}:null,
        year2026:annual.get(code)?{dailyBars:annual.get(code).dailyBars||0,months:annual.get(code).months||0,completedMonths:annual.get(code).completedMonths||0,
          firstDate:annual.get(code).firstDate||null,lastDate:annual.get(code).lastDate||null,state:annual.get(code).state||'unknown',availabilityNote:annual.get(code).availabilityNote||null,
          paperReplaySupported:/^(00|30|60)\d{4}$/.test(code)&&!/ST|退/i.test(name)}:null}))};
  }
  function getAllMarketDaily(code) {
    const library=json(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json'));
    if(typeof code!=='string'||!/^\d{6}$/.test(code))throw Error('股票代码须为6位数字，请搜索并选择一只A股');
    const stock=library.stocks.find(s=>s.code===code);if(!stock)throw Error('该股票不在当前A股主表中，请先更新股票库');
    const candidates=dailyHistorySources(code).filter(candidate=>existsSync(candidate.path));
    if(!candidates.length)throw notReady('a-share-daily',`${stock.name} ${code} 尚无本地日线历史，请先完成该股历史数据采集。`);
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now());
    const targetStart=new Date(today+'T00:00:00Z');targetStart.setUTCFullYear(targetStart.getUTCFullYear()-5);
    const start=targetStart.toISOString().slice(0,10),loaded=[],sourceErrors=[];
    for(const candidate of candidates){try{loaded.push(readDailyCandidate(candidate,code,start,today));}catch(error){sourceErrors.push(`${candidate.source}读取失败：${error.message}`);}}
    if(!loaded.length)throw Error(sourceErrors.join('；')||'本地日线缓存均不可用');
    const byAdjust=new Map();for(const candidate of loaded){if(!byAdjust.has(candidate.adjust))byAdjust.set(candidate.adjust,[]);byAdjust.get(candidate.adjust).push(candidate);}
    const series=[...byAdjust.entries()].map(([adjust,items])=>({adjust,...combineDailyCandidates(items)})).filter(item=>item.rows?.length)
      .sort(compareHistories);
    const selected=series[0];if(!selected||selected.rows.length<2)throw notReady('a-share-daily',`${stock.name} ${code} 的五年范围内可用日线不足两根。`);
    const fieldSources=new Set(selected.fieldSources||[]),selectedDates=new Map(selected.rows.map(row=>[row.d,row]));
    for(const candidate of loaded.filter(row=>row.adjust!==selected.adjust)){
      const incoming=new Map(candidate.rows.map(row=>[row.d,row]));let enriched=0;
      for(const [date,base] of selectedDates){
        const other=incoming.get(date);if(!other||!compatibleVolume(base,other))continue;
        if(base.amount==null&&other.amount!=null){base.amount=other.amount;enriched++;}
        if(base.turnoverRate==null&&other.turnoverRate!=null){base.turnoverRate=other.turnoverRate;enriched++;}
        if(base.afterHoursVolume==null&&other.afterHoursVolume!=null){base.afterHoursVolume=other.afterHoursVolume;enriched++;}
        if(base.afterHoursAmount==null&&other.afterHoursAmount!=null){base.afterHoursAmount=other.afterHoursAmount;enriched++;}
      }
      if(enriched)candidate.sources.forEach(source=>fieldSources.add(source));
    }
    const adjust=selected.adjust,daily=selected.rows.map(({_source,...row})=>row),source=selected.merged.length>1?'local.daily.verified-merge':selected.sources.length===1?selected.sources[0]:'local.daily.cache';
    const first=daily[0].d,last=daily.at(-1).d,listed=stock.listed_date||stock.listingDate||null;
    const expectedFirst=listed&&listed>start?listed:start,firstGap=(Date.parse(first+'T00:00:00Z')-Date.parse(expectedFirst+'T00:00:00Z'))/86400000;
    const historyComplete=firstGap>=0&&firstGap<=7;
    const coverage={targetStart:start,firstDate:first,lastDate:last,bars:daily.length,requestedYears:5,
      complete:!!historyComplete,note:historyComplete?'本地缓存首个日期覆盖五年区间起始交易日附近':'本地缓存起始日期晚于五年范围；当前图表显示全部已缓存记录',latestBarMayBeIncomplete:last===today};
    const previous=daily.at(-2),latest=daily.at(-1);
    const result={code,name:stock.name,tag:'全A五年历史',type:'stock',dp:2,tick:.01,prevClose:previous.c,
      quote:{last:latest.c,open:latest.o,high:latest.h,low:latest.l,volume:latest.v,amount:latest.amount,volRatio:null},
      day:daily,min:[],depth:{asks:[],bids:[]},
      provenance:{quote:'historical.close',daily:source,minute:null,adjust,sourceDate:last,sourceTime:null,receivedAt:null,
        dailyAsOf:last,historyStart:first,historyTargetStart:start,historyBars:daily.length,historyComplete:!!historyComplete,
        historySources:selected.sources,historyFieldSources:[...fieldSources].sort(),historyMergeCount:Math.max(0,selected.merged.length-1),
        strategyEligible:false,closureVerified:false}};
    return {meta:{schema:'mquant.paper-market.v1',mode:'a-share-daily',source:'沪深北A股五年历史日线',builtAt:now().toISOString(),poolVersion:library.version,
      requested:library.stocks.length,available:1,unavailable:[],coverage:{daily:1,total:library.stocks.length,history:coverage},executionAllowed:false,
      warnings:[`本次仅载入所选一只股票；历史区间 ${first}—${last}，共${daily.length}根日线。`,`${adjust==='qfq'?'使用本地前复权历史缓存':'使用本地不复权历史档案'}；报价字段为历史收盘，不含实时盘口或分钟。`,`同口径来源文件合并${selected.merged.length-1}份；缓存来源标记：${selected.sources.join('、')||'本地缓存'}；异口径行情保持隔离。`,...(fieldSources.size?[`成交额、换手率等缺失字段由本地来源按同日成交量匹配补充：${[...fieldSources].sort().join('、')}。`]:[]),`五年边界覆盖：${historyComplete?'首个缓存日期覆盖区间起始交易日附近':'本地缓存起始日期晚于五年范围'}；区间逐日缺口尚未核验。`,...sourceErrors,...selected.skipped,...(last===today?['本地日线包含今日记录；该K线可能尚未收盘。']:[])]},
      defaultSymbol:code,watchlist:[code],ticker:[],symbols:[result]};
  }
  function getAshare2026(code) {
    const library=json(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json'));
    if(typeof code!=='string'||!/^\d{6}$/.test(code))throw Error('股票代码须为6位数字，请搜索并选择一只A股');
    const stock=library.stocks.find(s=>s.code===code);if(!stock)throw Error('该股票不在当前A股主表中，请先更新股票库');
    const preparedPath=join(savedRoot,'paper-universe/2026-daily-raw',code+'.csv');
    const sourcePath=preparedPath;
    if(!existsSync(sourcePath))throw notReady('a-share-2026',stock.name+' '+code+' 尚无本机日线缓存；股票仍可索引，完成2026历史数据准备后即可查看月K。');
    const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now()),rows=[],sourceSet=new Set();
    for(const row of parseCsv(read(sourcePath))){
      const d=String(row.date||'').slice(0,10);
      if(d<'2026-01-01'||d>=today||!/^\d{4}-\d{2}-\d{2}$/.test(d))continue;
      day(d);
      if(row.code&&String(row.code).padStart(6,'0')!==code)throw Error('本地日线代码与所选股票不符');
      sourceSet.add(String(row.source||'local.qfq'));
      const volume=number(row.volume,'成交量'),unit=String(row.volume_unit||'hands').toLowerCase();
      rows.push(bar({open:row.open,high:row.high,low:row.low,close:row.close,
        turnover_rate_pct:row.turnover_rate_pct??row.turnover??null,
        after_hours_volume_shares:row.after_hours_volume_shares??null,after_hours_amount_yuan:row.after_hours_amount_yuan??null},d,
        ['share','shares'].includes(unit)?volume/100:volume,row.amount==null||row.amount===''?null:number(row.amount,'成交额')));
    }
    const daily=sortedUnique(rows,r=>r.d).rows;
    if(!daily.length)throw notReady('a-share-2026',stock.name+' '+code+' 当前没有2026年已缓存日线；该股票仍能搜索索引。');
    if(sourceSet.size>1)throw Error(stock.name+' '+code+' 的2026日线缓存混用了多个来源，已停止展示并等待同源重建。');
    let previous=daily.length>1?daily.at(-2):null;
    if(!previous&&daily.length<2)throw notReady('a-share-2026',stock.name+' '+code+' 的2026数据不足两根日线，暂不能形成可比较的模拟行情。');
    previous=previous||daily.at(-2);
    const latest=daily.at(-1),first=daily[0].d,last=latest.d,manifest=yearIndex();
    const coverageRecord=manifest?.stocks?.find?.(record=>record.code===code);
    let monthly=[];
    const monthlyPath=join(savedRoot,'paper-universe/2026-daily-raw/monthly',code+'.json');
    if(existsSync(monthlyPath)){
      const saved=json(monthlyPath);
      if(saved.schema!=='paper.a-share-2026-monthly.v1'||saved.code!==code||saved.adjust!=='none'||!['eastmoney','tencent'].includes(saved.provider)||!Array.isArray(saved.bars)||saved.bars.length>12)throw Error('该股票月K索引的代码、复权口径或条数无效');
      monthly=saved.bars.map(row=>bar({open:row.o,high:row.h,low:row.l,close:row.c,turnover_rate_pct:row.turnoverRate??null},
        day(row.d),number(row.v,'月成交量'),row.amount==null?null:number(row.amount,'月成交额')));
    }else{
      const grouped=new Map();
      for(const row of daily){
        const month=row.d.slice(0,7),old=grouped.get(month);
        if(!old)grouped.set(month,{...row});
        else{
          old.h=Math.max(old.h,row.h);old.l=Math.min(old.l,row.l);old.c=row.c;old.v+=row.v;
          old.amount=old.amount==null||row.amount==null?null:old.amount+row.amount;
          old.turnoverRate=old.turnoverRate==null||row.turnoverRate==null?null:old.turnoverRate+row.turnoverRate;
        }
      }
      monthly=[...grouped.values()];
    }
    const dataSources=[...new Set([...sourceSet].flatMap(source=>source.split(';')))].sort();
    const partialMonth=last.slice(0,7)===today.slice(0,7);
    const completedMonthlyBars=coverageRecord?.completedMonths??Math.max(0,monthly.length-(partialMonth?1:0));
    const result={code,name:stock.name,tag:'全A·2026历史观察',type:'stock',dp:2,tick:.01,prevClose:previous.c,
      quote:{last:latest.c,open:latest.o,high:latest.h,low:latest.l,volume:latest.v,amount:latest.amount,volRatio:null},
      day:daily,monthly,min:[],depth:{asks:[],bids:[]},
      provenance:{quote:'historical.close',daily:'mquant.a-share.2026.daily',dailyProviders:dataSources,minute:null,adjust:'none',
        sourceDate:last,sourceTime:null,receivedAt:null,dailyAsOf:last,dailyYear:2026,historyStart:first,historyBars:daily.length,
        monthlyBars:monthly.length,completedMonthlyBars,partialCurrentMonth:partialMonth,strategyEligible:false,closureVerified:false}};
    return {meta:{schema:'mquant.paper-market.v1',mode:'a-share-2026',source:'全A本地2026历史行情 · 月K与模拟观察',builtAt:now().toISOString(),
      poolVersion:library.version,requested:1,available:1,unavailable:[],coverage:{daily:1,total:library.stocks.length,history:{
        year:2026,firstDate:first,lastDate:last,bars:daily.length,monthlyBars:monthly.length,completedMonthlyBars,
        partialCurrentMonth:partialMonth,state:coverageRecord?.state||'local-cache'}},
      defaultTimeframe:'月',executionAllowed:false,warnings:[
        '当前载入'+daily.length+'根2026年本地日线，汇总为'+monthly.length+'根月K：'+first+'—'+last+'。',
        partialMonth?'最新月K仅包含截至'+last+'的已缓存交易日，当前月尚未收盘。':'月K仅依据本地已保存日线聚合。',
        '数据采用不复权；最新报价是'+last+'历史收盘，不含实时盘口或分钟。该来源可创建受限历史模拟账户，不代表实时成交。实际来源：'+(dataSources.join('、')||'本地缓存')+'。',
        ...(monthly.length<12?['2026年仅有'+monthly.length+'个有数据月份；无数据月份保持空缺，不补造K线。']:[]),
        ...(coverageRecord?.availabilityNote?[coverageRecord.availabilityNote]:[])]},
      defaultSymbol:code,watchlist:[code],ticker:[],symbols:[result]};
  }
  function getIndependentDaily() {
    const library=json(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json')),stocks=library.stocks.filter(s=>s.daily||s.quote);
    let receipt=null;try{receipt=json(join(savedRoot,'providers/sina/daily-raw/bundled-history.json'));}catch{}
    const symbols=[],unavailable=[],today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(now());
    for(const stock of stocks) {
      try {
        if(!/^(00|30|60)\d{4}$/.test(stock.code))throw Error('暂不支持该股票类型');
        const saved=json(join(savedRoot,'providers/sina/daily-raw/cache',stock.code+'.json'));
        if(saved.schema!=='paper-independent-daily-cache.v1'||saved.code!==stock.code||saved.source!=='sina.daily.raw'||saved.adjust!=='none'||saved.volume_unit!=='share'||saved.amount_unit!=='yuan'||!matchesHistoricalDailyPool(projectRoot,library,saved.pool_version)||!Array.isArray(saved.rows)||saved.rows.length>250||saved.count!==saved.rows.length)throw Error('该来源缓存的代码、单位或股票池版本不符，请重新获取');
        const rows=sortedUnique(saved.rows.map(r=>bar(r,r.date,number(r.volume_shares,'成交股数')/100,r.amount_yuan)),r=>r.d).rows;
        const receivedAt=clock(saved.received_at);
        if(rows.length<25||rows.some(r=>r.d>=today||r.d>receivedAt.slice(0,10))||rows.at(-1).d!==day(saved.as_of))throw Error('独立日线数量或历史日期不符，请重新获取');
        const last=rows.at(-1),previous=rows.at(-2);
        symbols.push({code:stock.code,name:stock.name,tag:'新浪不复权历史',type:'stock',prevClose:previous.c,quote:{last:last.c,open:last.o,high:last.h,low:last.l,volume:last.v,amount:last.amount,volRatio:null},day:rows,min:[],depth:{asks:[],bids:[]},provenance:{daily:'sina.daily.raw',quote:'historical.close',adjust:'none',sourceDate:last.d,sourceTime:null,receivedAt,strategyEligible:false,closureVerified:false,cacheOrigin:receipt?.source_run_id===saved.run_id&&(receipt?.seeded_codes||receipt?.imported_codes)?.includes(stock.code)?'bundled-history':'collection-cache'}});
      }catch(e){unavailable.push({code:stock.code,reason:e.code==='ENOENT'?'尚未获取该来源的历史数据':e.message});}
    }
    if(!symbols.length)throw notReady('sina-daily','尚无新浪独立历史日线。点击“获取最新数据”准备数据，无需安装通达信；至少25根过去日线后可新建回放。');
    const bundledCount=symbols.filter(s=>s.provenance.cacheOrigin==='bundled-history').length;
    return {meta:{schema:'mquant.paper-market.v1',mode:'sina-daily',source:'新浪独立历史日线（不复权）',builtAt:now().toISOString(),poolVersion:library.version,available:symbols.length,requested:stocks.length,unavailable,executionAllowed:false,bundledHistoryStocks:bundledCount,warnings:[...(bundledCount?['当前'+bundledCount+'只沿用随版本提供的历史包；日期以各股标示为准，不代表本轮联网取数或实时行情。']:[]),'独立获取并保存，不读取通达信或新浪前复权缓存。仅今天之前的历史日线，不含实时行情；来源有网络失败或缺口时可重试。','历史模拟使用固定快照，价格异常跳空保守跳过，未还原分红送转。']},defaultSymbol:symbols[0].code,watchlist:symbols.map(s=>s.code),ticker:[],symbols};
  }
  function getTdxHistory() {
    const library=json(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json'));
    const selected=library.stocks.filter(s=>s.daily), report=json(join(savedRoot,'tdx-history/latest.json'));
    const controlPath=join(savedRoot,'tdx-history/control.json');
    let control;try{control=json(controlPath);}catch(e){if(e.code!=='ENOENT')throw e;}
    if(control && control.request_id!==report.request_id) throw Error('本轮日线同步尚未返回结果，请稍后刷新');
    if(report.schema!=='tdx-history.v1' || report.source!=='tdx.local.daily' || report.adjust!=='none' || !matchesHistoricalDailyPool(projectRoot,library,report.pool_version) || JSON.stringify(report.stocks?.map(s=>s.code))!==JSON.stringify(selected.map(s=>s.code)))throw Error('通达信历史名单或股票库版本已变化，请重新同步');
    const symbols=[],unavailable=[];
    for(const stock of selected) {
      try {
        if(!/^\d{6}$/.test(stock.code))throw Error('股票代码无效');
        const result=report.results.find(s=>s.code===stock.code);
        if(!result || result.state==='failed')throw Error(result?.reason||'本轮尚未完成此股票');
        const saved=json(join(savedRoot,`tdx-history/cache/${stock.code}.json`));
        if(saved.schema!=='tdx-daily-cache.v1' || saved.code!==stock.code || saved.source!=='tdx.local.daily' || saved.adjust!=='none' || saved.pool_version!==report.pool_version || saved.run_id!==report.run_id || !Array.isArray(saved.rows) || saved.rows.length>20000 || saved.count!==saved.rows.length)throw Error('日线缓存来源或轮次不符');
        const daily=sortedUnique(saved.rows.map(r=>bar(r,r.date,number(r.volume_shares,'日线量')/100,r.amount_yuan)),r=>r.d).rows;
        if(daily.length<2 || daily.at(-1).d!==day(saved.as_of))throw Error('历史不足两根或日期冲突');
        const receivedAt=clock(saved.received_at),last=daily.at(-1);
        if(last.d>receivedAt.slice(0,10))throw Error('历史日期晚于接收日期');
        symbols.push({code:stock.code,name:stock.name,tag:'通达信历史',type:'stock',dp:2,tick:.01,prevClose:daily.at(-2).c,
          quote:{last:last.c,open:last.o,high:last.h,low:last.l,volume:last.v,amount:last.amount,volRatio:null},day:daily,min:[],depth:{asks:[],bids:[]},
          provenance:{quote:'historical.close',daily:'tdx.local.daily',minute:null,adjust:'none',sourceDate:last.d,sourceTime:null,receivedAt,closureVerified:false,strategyEligible:false,dateReview:saved.date_review}});
      }catch(e){unavailable.push({code:stock.code,reason:e.code==='ENOENT'?'本轮尚无历史缓存':e.message});}
    }
    if(!symbols.length)throw Error('通达信历史尚无可用数据，请先同步');
    return {meta:{schema:'mquant.paper-market.v1',mode:'tdx-history',source:'通达信历史日线（不复权）',builtAt:now().toISOString(),poolVersion:library.version,cachePoolVersion:report.pool_version,reusedUnchangedDailyPool:report.pool_version!==library.version,sourceRevision:null,
      requested:selected.length,available:symbols.length,unavailable,executionAllowed:false,isolation:'观察模式 · 历史日线 · 模拟成交待验证',
      warnings:['独立通达信日线：目标最近250根，每次同步实际条数及日期以报告为准，不代表上市以来完整历史。','最新价为历史收盘；不含实时盘口或分钟，不与前复权行情拼接。'+(report.state==='running'?'当前仍在同步，完成后刷新可继续增加覆盖。':'')]},defaultSymbol:symbols[0].code,watchlist:symbols.map(s=>s.code),ticker:[],symbols};
  }
  function getBase(mode = 'tdx',options={}) {
    if(mode==='a-share-unified')return unifiedHistory.get(options.code,{codes:options.codes});
    if(mode==='a-share-daily')return getAllMarketDaily(options.code);
    if(mode==='a-share-2026')return getAshare2026(options.code);
    if(mode==='sina-daily')return getIndependentDaily();
    if(mode==='tdx-history'){try{return getTdxHistory();}catch(e){if(e.code==='ENOENT')throw notReady(mode,'此服务尚无通达信历史日线。该来源需要运行后端的机器具备通达信客户端；也可切换“新浪独立历史日线”获取数据。');throw e;}}
    if(mode==='sina') {
      const lib=json(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json')),catalog=json(join(projectRoot,'platform/quant-factor-platform/config/source-catalog.json'));
      let network,history,rawHistory;const errors=[];
      try{network=getBase('network');}catch(e){errors.push('报价/分钟读取失败：'+e.message);}
      try{history=getBase('history');}catch(e){errors.push('日线读取失败：'+e.message);}
      try{rawHistory=getIndependentDaily();}catch{}
      return combineSinaFeeds({network,history,rawHistory,stocks:lib.stocks.filter(s=>s.quote||s.daily),poolVersion:lib.version,sourceRevision:catalog.revision,errors,builtAt:now().toISOString()});
    }
    if (!['tdx', 'network', 'history'].includes(mode)) throw new Error('不支持的行情来源');
    const catalog = json(join(projectRoot, 'platform/quant-factor-platform/config/source-catalog.json'));
    const library = json(join(projectRoot, 'platform/quant-factor-platform/config/stock-library.json'));
    const codes = mode === 'tdx' ? catalog.tdx_codes : library.stocks.filter(s => mode === 'network' ? s.quote : s.daily).map(s => s.code);
    if (!Number.isInteger(catalog.revision) || !Number.isInteger(library.version) || !Array.isArray(codes) || !codes.length || codes.length > (mode==='network'?100:50) || new Set(codes).size !== codes.length || codes.some(c => !/^\d{6}$/.test(c) || !library.stocks.some(s => s.code === c))) throw new Error('观察名单无效');
    const warnings = [], unavailable = [], symbols = [];
    let tq;
    if (mode === 'tdx') {
      try{tq = json(join(savedRoot, 'tdx-local/latest.json'));}catch(e){if(e.code==='ENOENT')throw notReady(mode,'尚无通达信本地行情。请选择公网来源，或在运行后端的机器配置通达信客户端。');throw e;}
      if (tq.schema !== 'tdx-observation.v1' || tq.transport !== 'tq_local_http' || tq.source_revision !== catalog.revision || tq.pool_version !== library.version || JSON.stringify(tq.stocks?.map(s => s.code)) !== JSON.stringify(codes)) throw new Error('通达信结果名单或版本已过期，请在数据采集页重新取数');
      warnings.push('通达信仅有行情日期，没有源刷新时刻；不能判定实时延迟。', '分钟接口当前权限不足；日线可能仅返回当天一根。盘口量单位未核实，仅显示报价。');
    } else if (mode === 'network') warnings.push('读取现有新浪报价和原始1分钟K线；分钟闭合尚未验证，仅用于观察。', '不拼接前复权日线，不补造缺失分钟。');
    else warnings.push('历史前复权日线独立展示；最新价为历史收盘，不是实时报价，无盘口或分钟数据。');
    for (const code of codes) {
      try {
        const name = library.stocks.find(s => s.code === code).name;
        const s = { code, name, tag: '观察', type: 'stock', dp: 2, tick: .01, day: [], min: [], depth: { asks: [], bids: [] } };
        if (mode === 'tdx') {
          const q = tq.quotes.find(r => r.code === code);
          if (!q || q.source !== 'tdx.local.quote' || q.adjust !== 'none' || q.volume_unit !== 'lot' || q.amount_unit !== 'ten_thousand_yuan' || q.volume_per_lot !== 100) throw new Error('报价缺失或单位不明');
          s.quote = quote(q, q.volume_raw, number(q.amount_raw, '成交额') * 10000);
          s.prevClose = number(q.previous_close, '昨收', true);
          const sourceDate = day(q.source_date), receivedAt = clock(q.received_at);
          if (sourceDate > receivedAt.slice(0, 10)) throw new Error('行情日期晚于接收日期');
          const daily = tq.daily.find(r => r.code === code);
          if (daily) {
            if (daily.source !== 'tdx.local.daily' || daily.adjust !== 'none' || !Array.isArray(daily.rows) || daily.rows.length > 20000) throw new Error('日线来源不明');
            s.day = sortedUnique(daily.rows.map(r => bar(r, r.date, number(r.volume_shares, '日成交量') / 100, r.amount_yuan)), r => r.d).rows;
            if (s.day.some(r => r.d > sourceDate)) throw new Error('日线日期与报价不符');
          }
          for (const side of ['asks', 'bids']) s.depth[side] = (q[side] || []).slice(0, q.book_depth || 0).filter(r => r.price > 0).map(r => [number(r.price, '盘口价', true), null]);
          s.provenance = { quote: q.source, daily: daily?.source || null, minute: null, adjust: 'none', sourceDate, sourceTime: null, receivedAt, bookVolumeUnit: 'unknown', closureVerified: false };
        } else if (mode === 'network') {
          const env = json(join(savedRoot, `intraday-trial/quote-lane/quote-cache/sina-${code}.json`)), q = env.data;
          if (q.code !== code || q.source !== 'sina.quote' || q.adjust !== 'none') throw new Error('报价代码或来源不符');
          const sourceTime = clock(q.source_time), receivedAt = clock(env.received_at);
          if (Date.parse(sourceTime) > Date.parse(receivedAt) + 5000) throw new Error('报价时刻晚于接收时刻');
          s.quote = quote(q, number(q.volume_shares, '成交量') / 100, q.amount_yuan);
          s.prevClose = number(q.previous_close, '昨收', true);
          for (const side of ['asks', 'bids']) s.depth[side] = (q[side] || []).filter(r => r.price > 0).slice(0, 5).map(r => [number(r.price, '盘口价', true), number(r.shares, '盘口量') / 100]);
          s.provenance = { quote: q.source, daily: null, minute: null, adjust: 'none', sourceDate: sourceTime.slice(0, 10), sourceTime, receivedAt, closureVerified: false };
          try {
            let menv;try{menv=json(join(savedRoot, `intraday-trial/minute-cache/${code}.json`));}catch(e){if(e.code!=='ENOENT')throw e;}
            try{
              const cached=validateIntradayObservation(json(join(savedRoot,'providers/paper-intraday/sina',code+'.json')),{code,provider:'sina',now:now()});
              const prior=menv?.data?.source_time||menv?.data?.rows?.at(-1)?.time;
              if(!menv||!prior||cached.sourceTime>=prior)menv={received_at:cached.receivedAt,data:{code,source:cached.source,source_time:cached.sourceTime,adjust:cached.adjust,rows:cached.rows}};
            }catch{}
            if(!menv)throw Object.assign(Error('无已保存分钟数据'),{code:'ENOENT'});
            const m = menv.data;
            if (m.code !== code || m.source !== 'sina.minute' || m.adjust !== 'none' || !Array.isArray(m.rows) || m.rows.length > 60000) throw new Error('分钟代码或来源不符');
            const minuteReceivedAt = clock(menv.received_at);
            const rows = m.rows.map(r => {
              const t = clock(r.time);
              if (+t.slice(17, 19) !== 0) throw new Error('分钟标签未按分钟对齐');
              if (t.slice(0, 10) !== sourceTime.slice(0, 10) || Date.parse(t) > Date.parse(minuteReceivedAt) + 5000) throw new Error('分钟日期与报价不一致或晚于接收时间');
              const b = bar(r, t.slice(0, 10), number(r.volume_shares, '分钟量') / 100, r.amount_yuan);
              return { t: t.slice(0, 16).replace('T', ' '), o: b.o, h: b.h, l: b.l, c: b.c, p: b.c, v: b.v, amount: b.amount, closureVerified: false };
            });
            const normalized = sortedUnique(rows, r => r.t);
            s.min = normalized.rows;
            s.provenance.minute = m.source; s.provenance.minuteReceivedAt = minuteReceivedAt;
            s.provenance.minuteLastTime = s.min.at(-1)?.t || null;
            let gapCount = 0;
            for (let i = 1; i < s.min.length; i++) {
              const a = s.min[i - 1].t.slice(-5), b = s.min[i].t.slice(-5);
              const minutes = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
              const delta = minutes(b) - minutes(a) - (a <= '11:30' && b >= '13:00' ? 90 : 0);
              if (delta > 1) gapCount++;
            }
            s.provenance.gapCount = gapCount;
            if (gapCount) warnings.push(`${code} 分钟序列有${gapCount}处内部缺口，图表断开显示。`);
          } catch (e) { warnings.push(`${code} 分钟未接入：${e.code === 'ENOENT' ? '无已保存数据' : e.message}`); }
        } else {
          const meta = json(join(savedRoot, `cache/${code}.json`));
          if (meta.adjust !== 'qfq' || meta.source !== 'sina.daily.qfq') throw new Error('历史复权口径或来源不符');
          const rows = parseCsv(read(join(savedRoot, `cache/${code}.csv`)));
          if (!rows.length || rows.length > 20000) throw new Error('历史日线数量无效');
          s.day = sortedUnique(rows.map(r => {
            if (r.code !== code || r.source !== meta.source || r.adjust !== meta.adjust) throw new Error('历史代码或口径不符');
            return bar(Object.fromEntries(['open','high','low','close'].map(k => [k, r[k] === '' ? NaN : Number(r[k])])), r.date, r.volume === '' ? NaN : Number(r.volume), r.amount === '' ? null : Number(r.amount));
          }), r => r.d).rows;
          const last = s.day.at(-1);
          if (last.d !== day(meta.as_of)) throw new Error('历史元信息日期与实际行情不符');
          if (s.day.length < 2) throw new Error('历史模式至少需要两根日线以获得昨收');
          s.prevClose = s.day.at(-2).c;
          s.quote = { last: last.c, open: last.o, high: last.h, low: last.l, volume: last.v, amount: last.amount, volRatio: null };
          s.provenance = { quote: 'historical.close', daily: meta.source, minute: null, adjust: 'qfq', sourceDate: last.d, sourceTime: null, receivedAt: null, closureVerified: false };
        }
        const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now());
        if (s.provenance.sourceDate > today) throw new Error('行情日期在未来');
        s.provenance.ageSeconds = s.provenance.sourceTime ? Math.max(0, Math.round((now() - Date.parse(s.provenance.sourceTime)) / 1000)) : null;
        s.provenance.strategyEligible = false;
        symbols.push(s);
      } catch (e) { unavailable.push({ code, reason: e.code === 'ENOENT' ? '暂无已保存数据' : e.message }); }
    }
    if (!symbols.length) throw notReady(mode,'所选来源没有可用的已保存行情，请点击“获取最新数据”后重试。'+unavailable.slice(0,3).map(s=>s.code+'：'+s.reason).join('；'));
    return { meta: { schema: 'mquant.paper-market.v1', mode, source: { tdx: '通达信本地行情', network: '新浪网络分钟观察', history: '历史前复权日线' }[mode], builtAt: now().toISOString(), sourceRevision: catalog.revision, poolVersion: library.version, requested: codes.length, available: symbols.length, unavailable, warnings, executionAllowed: false, isolation: '观察模式 · 模拟成交待验证 · 行情只读' },
      defaultSymbol: symbols[0].code, watchlist: symbols.map(s => s.code), ticker: [], symbols };
  }
  function get(mode='tdx',options={}) {return overlayAfterHours(getBase(mode,options));}
  return { get,dailyUniverse };
}
