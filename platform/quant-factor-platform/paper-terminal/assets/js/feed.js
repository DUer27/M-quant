/* M-quant read-only feed. Missing values remain unknown; invalid packages are atomic rejects. */
let CFG = null, ENGINE = null, DEFS = [], TICKER_CODES = [], WATCH_CODES = [];
const market = new Map();
const paperAuth={required:false};
function paperAuthResponse(response) {
  if(response.status===401){
    paperAuth.required=true;
    const box=document.getElementById('paperLoginNotice');if(box)box.hidden=false;
    const link=document.getElementById('paperLoginLink');if(link)link.href='/login?returnTo='+encodeURIComponent('/paper/?source='+encodeURIComponent(typeof bridge!=='undefined'&&bridge.source!=='replay'?bridge.source:'sina-daily'));
    throw Object.assign(new Error('登录已失效，请重新登录后继续；已保存账户未删除'),{code:'AUTH_REQUIRED'});
  }
  if(response.ok){paperAuth.required=false;const box=document.getElementById('paperLoginNotice');if(box)box.hidden=true;}
}
const DEFAULT_ENGINE = { initialCash: 1000000, commission: .00025, minCommission: 5, stampTax: .0005, transferFee: .00001, lotSize: 100 };
const FEED_LIMIT = { symbols: 200, bars: 20000, minutes: 60000 };
const isText = v => typeof v === 'string' && v.trim().length > 0;
function requiredNumber(v, label, positive = false) {
  if (typeof v !== 'number' || !Number.isFinite(v) || (positive ? v <= 0 : v < 0)) throw new Error(label + '无效');
  return v;
}
function optionalNumber(v, label, positive = false) { return v == null ? null : requiredNumber(v, label, positive); }
function dayKey(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function parseDay(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const a = v.split('-').map(Number), d = new Date(a[0], a[1] - 1, a[2]);
  return dayKey(d) === v ? d : null;
}
function parseMinute(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::00(?:\.0+)?)?(?:\+08:00)?$/.exec(v);
  if (!m || !parseDay(m[1]) || +m[2] > 23 || +m[3] > 59) return null;
  return { date: parseDay(m[1]), day: m[1], hhmm: m[2] + ':' + m[3], key: m[1] + ' ' + m[2] + ':' + m[3] };
}
function validateFeed(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.symbols) || !raw.symbols.length || raw.symbols.length > FEED_LIMIT.symbols) return ['数据包必须有1—200只标的'];
  const seen = new Set(), errors = [];
  for (const s of raw.symbols) {
    if (!s || !isText(s.code) || !/^[0-9A-Za-z._-]{2,16}$/.test(s.code) || seen.has(s.code) || !isText(s.name)) { errors.push('股票代码、名称无效或重复'); continue; }
    seen.add(s.code);
    if (!Array.isArray(s.day) || s.day.length > FEED_LIMIT.bars || (s.min != null && (!Array.isArray(s.min) || s.min.length > FEED_LIMIT.minutes))) errors.push(s.code + '行情行数无效');
    if (s.monthly != null && (!Array.isArray(s.monthly) || s.monthly.length > 120)) errors.push(s.code + '月线索引无效');
  }
  return errors.slice(0, 6);
}
function normalizeOHLC(r) {
  const o = requiredNumber(r.o ?? r.open, '开盘', true), h = requiredNumber(r.h ?? r.high, '最高', true);
  const l = requiredNumber(r.l ?? r.low, '最低', true), c = requiredNumber(r.c ?? r.close, '收盘', true);
  if (h < Math.max(o, c) - 1e-8 || l > Math.min(o, c) + 1e-8 || h < l) throw new Error('OHLC范围冲突');
  return { o, h, l, c };
}
function uniqueSorted(rows, key) {
  const map = new Map();
  rows.forEach(r => { const k = key(r); if (map.has(k) && JSON.stringify(map.get(k)) !== JSON.stringify(r)) throw new Error('重复时间数据冲突'); map.set(k, r); });
  return [...map.values()].sort((a, b) => key(a).localeCompare(key(b)));
}
function normalizeBars(list) {
  return uniqueSorted(list.map(r => {
    const date = parseDay(r.d ?? r.date); if (!date) throw new Error('日线日期无效');
    return { date, ...normalizeOHLC(r), v: requiredNumber(r.v ?? r.volume, '日成交量'), amount: optionalNumber(r.amount, '日成交额'), ...normalizeTradingExtras(r) };
  }), r => dayKey(r.date));
}
function normalizeTradingExtras(r) {
  const signed=(value,label)=>{if(value==null)return null;if(typeof value!=='number'||!Number.isFinite(value))throw Error(label+'无效');return value;};
  const status=r.afterHoursStatus;
  if(status!=null&&!['not_applicable','zero','reported','pending'].includes(status))throw Error('盘后状态无效');
  return {turnoverRate:optionalNumber(r.turnoverRate,'换手率'),afterHoursVolume:optionalNumber(r.afterHoursVolume,'盘后量'),afterHoursAmount:optionalNumber(r.afterHoursAmount,'盘后额'),
    referenceClose:optionalNumber(r.referenceClose,'前收',true),changeAmount:signed(r.changeAmount,'涨跌额'),changePct:signed(r.changePct,'涨跌幅'),amplitudePct:optionalNumber(r.amplitudePct,'振幅'),
    ...(status?{afterHoursStatus:status}:{}),...(r.afterHoursCounts?{afterHoursCounts:r.afterHoursCounts}:{}),...(r.afterHoursReason?{afterHoursReason:String(r.afterHoursReason)}:{})};
}
function aggregateAfterHoursExtras(rows){
  if(!rows.length||!rows.every(r=>r.afterHoursStatus))return {};
  const counts={reported:0,zero:0,notApplicable:0,pending:0,unverified:0,total:rows.length};
  for(const r of rows){counts[r.afterHoursStatus==='not_applicable'?'notApplicable':r.afterHoursStatus]++;if(r.afterHoursStatus==='pending'&&r.afterHoursReason==='实施范围待核实')counts.unverified++;}
  if(counts.notApplicable===counts.total)return {afterHoursStatus:'not_applicable',afterHoursVolume:null,afterHoursAmount:null,afterHoursCounts:counts};
  if(counts.pending)return {afterHoursStatus:'pending',afterHoursReason:counts.unverified===counts.pending?'实施范围待核实':'来源缺失',afterHoursVolume:null,afterHoursAmount:null,afterHoursCounts:counts};
  const eligible=rows.filter(r=>r.afterHoursStatus!=='not_applicable');
  return {afterHoursStatus:counts.reported?'reported':'zero',afterHoursVolume:eligible.reduce((n,r)=>n+Math.round(r.afterHoursVolume*100),0)/100,
    afterHoursAmount:eligible.reduce((n,r)=>n+r.afterHoursAmount,0),afterHoursCounts:counts};
}
function normalizeMinutes(list) {
  const out = uniqueSorted((list || []).map(r => {
    const t = parseMinute(r.t ?? r.time); if (!t) throw new Error('分钟时刻无效');
    const hasOHLC = [r.o ?? r.open, r.h ?? r.high, r.l ?? r.low, r.c ?? r.close].some(v => v != null);
    const ohlc = hasOHLC ? normalizeOHLC(r) : null;
    const p = requiredNumber(r.p ?? r.price ?? ohlc?.c, '分钟价格', true);
    if (ohlc && p !== ohlc.c) throw new Error('分钟收盘与价格冲突');
    return { date: t.date, day: t.day, hhmm: t.hhmm, key: t.key, p, v: requiredNumber(r.v ?? r.volume, '分钟成交量'), amount: optionalNumber(r.amount, '分钟成交额'), ...normalizeTradingExtras(r), ohlc, closureVerified: false };
  }), r => r.key);
  let current, volume = 0, amount = 0, complete = true;
  out.forEach(m => {
    if (current !== m.day) { current = m.day; volume = 0; amount = 0; complete = true; }
    volume += m.v * 100;
    if (m.amount == null) complete = false; else amount += m.amount;
    m.avg = complete && volume > 0 ? amount / volume : null;
  });
  return out;
}
function normalizeDepth(list) {
  if (!Array.isArray(list || [])) throw new Error('盘口格式无效');
  return (list || []).slice(0, 5).map(r => ({ p: requiredNumber(Array.isArray(r) ? r[0] : r.p, '盘口价', true), v: optionalNumber(Array.isArray(r) ? r[1] : r.v, '盘口量') }));
}
function buildSymbol(def) {
  const bars = normalizeBars(def.day), monthlyBars = def.monthly == null ? [] : normalizeBars(def.monthly), mins = normalizeMinutes(def.min), q = def.quote;
  if (!q || typeof q !== 'object') throw new Error(def.code + '缺少明确报价');
  const last = requiredNumber(q.last, '最新价', true), prevClose = requiredNumber(def.prevClose ?? def.pc, '昨收', true);
  const open = optionalNumber(q.open, '今开', true), high = optionalNumber(q.high, '最高', true), low = optionalNumber(q.low, '最低', true);
  if (high != null && low != null && (high < low || high < last - 1e-8 || low > last + 1e-8 || (open != null && (high < open - 1e-8 || low > open + 1e-8)))) throw new Error('报价范围冲突');
  return { code: def.code, name: def.name, tag: def.tag || '观察', dp: 2, tick: .01, isIndex: def.type === 'index', prevClose, last, open, high, low,
    vol: optionalNumber(q.volume, '总成交量'), amount: optionalNumber(q.amount, '总成交额'), volRatio: optionalNumber(q.volRatio, '量比'), bars, monthlyBars, mins,
    asks: normalizeDepth(def.depth?.asks), bids: normalizeDepth(def.depth?.bids), flow: null, tape: [], provenance: def.provenance || {} };
}
function applyFeed(raw) {
  const errors = validateFeed(raw); if (errors.length) return { ok: false, errors };
  try {
    raw.symbols.forEach(buildSymbol); // validate before JSON cloning can coerce nonfinite optional fields
    const next = JSON.parse(JSON.stringify(raw));
    const built = next.symbols.map(buildSymbol);
    // A refresh cannot silently replace a newer quote/minute tail with an older one.
    if (CFG?.meta?.mode === next.meta?.mode && CFG?.meta?.sourceRevision === next.meta?.sourceRevision && CFG?.meta?.poolVersion === next.meta?.poolVersion) {
      built.forEach(s => {
        const old = market.get(s.code); if (!old) return;
        for (const k of ['sourceDate', 'sourceTime', 'receivedAt', 'minuteLastTime', 'minuteReceivedAt', 'dailyAsOf']) {
          if (old.provenance[k] && (!s.provenance[k] || s.provenance[k] < old.provenance[k])) throw new Error(s.code + '行情时间倒退或分钟缺失，保留上次数据');
        }
      });
    }
    const defs = built.map(s => Object.freeze({ code: s.code, name: s.name, tag: s.tag, isIndex: s.isIndex }));
    CFG = next; ENGINE = { ...DEFAULT_ENGINE }; // imported engine parameters never unlock matching
    DEFS = defs;
    const pick = a => Array.isArray(a) ? a.filter(c => built.some(s => s.code === c)) : null;
    TICKER_CODES = pick(next.ticker) || []; WATCH_CODES = pick(next.watchlist) || built.map(s => s.code);
    market.clear(); built.forEach(s => market.set(s.code, s));
    return { ok: true, errors: [] };
  } catch (e) { return { ok: false, errors: [e.message] }; }
}
function clearFeed() { CFG = null; DEFS = []; TICKER_CODES = []; WATCH_CODES = []; market.clear(); }
async function loadFeedFromUrl(url, { controller = new AbortController(), timeoutMs = 45000, label = '行情', clearAuth = true } = {}) {
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const r = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (controller.signal.aborted) throw Error('请求已取消');
    if (r.status === 401) paperAuthResponse(r);
    let json;
    try { json = await r.json(); }
    catch (error) {
      if (error.name !== 'SyntaxError') throw error;
      throw Error(label + '接口返回的内容无法解析（HTTP ' + r.status + '），请重试');
    }
    if (controller.signal.aborted) throw Error('请求已取消');
    if (!r.ok) throw Error(json?.error || json?.message || 'HTTP ' + r.status);
    if (clearAuth) paperAuthResponse(r);
    return { ok: true, data: json };
  } catch (e) {
    const reason = timedOut ? label + '读取超时（' + timeoutMs / 1000 + ' 秒），请重试' : e.message;
    return { ok: false, errors: ['读取失败：' + reason] };
  }
  finally { clearTimeout(timer); }
}
function loadFeedFromFile(file) {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => { try { resolve({ ok: true, data: JSON.parse(String(reader.result)) }); } catch (e) { resolve({ ok: false, errors: ['JSON解析失败'] }); } };
    reader.onerror = () => resolve({ ok: false, errors: ['文件读取失败'] }); reader.readAsText(file, 'utf-8');
  });
}
