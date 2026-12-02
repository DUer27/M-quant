// Read saved collection results only. This adapter never fetches data or submits orders.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {matchesHistoricalDailyPool} from './stock-library.mjs';

const number = (v, label, positive = false) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || (positive ? v <= 0 : v < 0)) throw new Error(`${label}数值无效`);
  return v;
};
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
  return { d: day(d), o, h, l, c, v: number(volume, '成交量'), amount: amount == null ? null : number(amount, '成交额') };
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

export function combineSinaFeeds({network,history,stocks,poolVersion,sourceRevision,errors=[],builtAt=new Date().toISOString()}) {
  const symbols=[],unavailable=[],warnings=[...errors,'报价/分钟采用不复权，日周月季年采用新浪前复权日线；切换周期会标示口径，不将两种价格拼成一条序列。','综合展示不授予策略或实时成交资格；分钟闭合和实时撮合仍未验收。'];
  if(network?.meta?.poolVersion!==undefined && network.meta.poolVersion!==poolVersion || history?.meta?.poolVersion!==undefined && history.meta.poolVersion!==poolVersion)throw Error('新浪综合行情的股票池版本不一致');
  for(const stock of stocks) {
    const n=network?.symbols.find(s=>s.code===stock.code),h=history?.symbols.find(s=>s.code===stock.code);
    if(!n&&!h){unavailable.push({code:stock.code,reason:'报价、分钟与日线均无有效缓存'});continue;}
    if(n&&(n.provenance.quote!=='sina.quote'||n.provenance.adjust!=='none'))throw Error('综合行情报价来源或复权口径无效');
    if(h&&(h.provenance.daily!=='sina.daily.qfq'||h.provenance.adjust!=='qfq'))throw Error('综合行情日线来源或复权口径无效');
    const base=n||h;
    symbols.push({...base,name:stock.name,tag:'新浪综合',day:h?.day||[],min:n?.min||[],
      depth:n?.depth||{asks:[],bids:[]},
      provenance:{...base.provenance,daily:h?.provenance.daily||null,minute:n?.provenance.minute||null,
        adjust:n&&h?'by_series':base.provenance.adjust,quoteAdjust:n?'none':'qfq',minuteAdjust:n?.min.length?'none':null,dailyAdjust:h?'qfq':null,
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

export function createPaperMarket({ projectRoot, parseCsv, now = () => new Date() }) {
  const savedRoot = join(projectRoot, 'outputs/live-market-data');
  const read = path => {
    if (statSync(path).size > 12 * 1024 * 1024) throw new Error('数据文件过大');
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  };
  const json = path => JSON.parse(read(path));
  function getIndependentDaily() {
    const library=json(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json')),stocks=library.stocks.filter(s=>s.daily);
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
  function get(mode = 'tdx') {
    if(mode==='sina-daily')return getIndependentDaily();
    if(mode==='tdx-history'){try{return getTdxHistory();}catch(e){if(e.code==='ENOENT')throw notReady(mode,'此服务尚无通达信历史日线。该来源需要运行后端的机器具备通达信客户端；也可切换“新浪独立历史日线”获取数据。');throw e;}}
    if(mode==='sina') {
      const lib=json(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json')),catalog=json(join(projectRoot,'platform/quant-factor-platform/config/source-catalog.json'));
      let network,history;const errors=[];
      try{network=get('network');}catch(e){errors.push('报价/分钟读取失败：'+e.message);}
      try{history=get('history');}catch(e){errors.push('日线读取失败：'+e.message);}
      return combineSinaFeeds({network,history,stocks:lib.stocks.filter(s=>s.quote||s.daily),poolVersion:lib.version,sourceRevision:catalog.revision,errors,builtAt:now().toISOString()});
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
            const menv = json(join(savedRoot, `intraday-trial/minute-cache/${code}.json`)), m = menv.data;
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
  return { get };
}
