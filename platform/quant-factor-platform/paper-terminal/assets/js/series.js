/* =========================================================
   3. 图表数据组装
   ---------------------------------------------------------
   · 日/周/月/季/年：由日线聚合；
   · 分时/5日：由数据源提供的分钟序列还原，缺数据则该视图为空；
   · 1 分 K：逐条使用行情源提供的分钟开高低收。
   ========================================================= */
/* =========================================================
   4. 图表数据组装
   ========================================================= */
const state = {
  code: null,
  tf: '日',
  ind: 'MACD',
  tab: 'pos',
  side: 'buy',
  view: { count: 110, end: null, minuteRange: 'recent' },
  hover: null,
  geom: null,
  dragging: null,
  dragMoved: false,
  paused: false,
  mkt: false,
  data: null
};

state.ui = { hollow: false, crosshair: true, minuteMA: false, ma: { 5: true, 10: true, 20: true, 30: true, 60: true } };

const COUNTS = { '分时': 0, '5日': 0, '日': 90, '周': 80, '月': 70, '季': 50, '年': 40, '5分': 120, '15分': 90, '30分': 70, '60分': 48 };

function weekKey(d) {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = (t.getDay() + 6) % 7;
  t.setDate(t.getDate() - day);
  return t.getFullYear() + '-' + t.getMonth() + '-' + t.getDate();
}
function aggregate(bars, keyFn) {
  const out = [];
  let cur = null;
  const finish=row=>{const reference=row.referenceClose;if(reference>0){row.changeAmount=row.c-reference;row.changePct=(row.c/reference-1)*100;row.amplitudePct=(row.h-row.l)/reference*100;}Object.assign(row,aggregateAfterHoursExtras(row._afterHoursRows));delete row._afterHoursRows;return row;};
  for (const b of bars) {
    const k = keyFn(b);
    if (!cur || cur.key !== k) {
      if (cur) out.push(finish(cur));
      cur = { key: k, date: b.date, endDate:b.date, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, amount:b.amount,turnoverRate:b.turnoverRate,afterHoursVolume:b.afterHoursVolume,afterHoursAmount:b.afterHoursAmount,referenceClose:b.referenceClose,_afterHoursRows:[b] };
    } else {
      cur._afterHoursRows.push(b);
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
      cur.endDate=b.date;
      for(const field of ['amount','turnoverRate','afterHoursVolume','afterHoursAmount'])cur[field]=cur[field]==null||b[field]==null?null:cur[field]+b[field];
    }
  }
  if (cur) out.push(finish(cur));
  return out;
}

function barLabel(b, tf) {
  const d = b.date;
  const yy = String(d.getFullYear()).slice(2);
  if (tf === '年') return String(d.getFullYear());
  if (tf === '季') return yy + '/Q' + (Math.floor(d.getMonth() / 3) + 1);
  if (tf === '月') return yy + '/' + pad2(d.getMonth() + 1);
  if (tf === '周') return yy + '/' + pad2(d.getMonth() + 1);
  return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function decorateCandles(bars, tf) {
  const d = {
    mode: 'candle',
    bars,
    tf,
    ma: { 5: calcMA(bars, 5), 10: calcMA(bars, 10), 20: calcMA(bars, 20), 30: calcMA(bars, 30), 60: calcMA(bars, 60) },
    macd: calcMACD(bars),
    kdj: calcKDJ(bars),
    rsi: { 6: calcRSI(bars, 6), 12: calcRSI(bars, 12), 24: calcRSI(bars, 24) },
    boll: calcBOLL(bars),
    wr: calcWR(bars),
    dmi: calcDMI(bars),
    obv: calcOBV(bars),
    labels: null
  };
  return d;
}

function makeCandleData(s, tf) {
  let bars;
  if (tf === '日') bars = s.bars.slice();
  else if (tf === '周') bars = aggregate(s.bars, b => weekKey(b.date));
  else if (tf === '月') bars = s.monthlyBars?.length ? s.monthlyBars.slice() : aggregate(s.bars, b => b.date.getFullYear() + '-' + b.date.getMonth());
  else if (tf === '季') bars = aggregate(s.bars, b => b.date.getFullYear() + '-Q' + Math.floor(b.date.getMonth() / 3));
  else bars = aggregate(s.bars, b => String(b.date.getFullYear()));
  if (!bars.length) return null;
  const d = decorateCandles(bars, tf);
  d.labels = bars.map(b => barLabel(b, tf));
  return d;
}
/* ---------------- 分钟序列 ---------------- */

const MINUTE_DAYS = 12;

/* 按交易日把分钟点分组 */
function minuteGroups(s) {
  const groups = [];
  let cur = null;
  (s.mins || []).forEach(m => {
    if (!cur || cur.day !== m.day) {
      cur = { day: m.day, date: m.date, pts: [] };
      groups.push(cur);
    }
    cur.pts.push(m);
  });
  return groups;
}

/* 分时图的时间刻度：按实际点位取 5 个 */
function timeLabels(g) {
  const n = g.pts.length;
  const idx = [0, Math.round((n - 1) * 0.25), Math.round((n - 1) * 0.5), Math.round((n - 1) * 0.75), n - 1];
  const out = [];
  idx.forEach((i, k) => {
    if (k && i === idx[k - 1]) return;
    if (g.pts[i]) out.push({ x: i, text: g.pts[i].hhmm });
  });
  return out;
}

/* 午休分隔位：第一个 13:00 之后的点 */
function noonSplit(g) {
  for (let i = 0; i < g.pts.length; i++) {
    if (g.pts[i].hhmm >= '13:00') return i;
  }
  return -1;
}

/* 最近若干交易日的原始分钟 K 线 */
function makeMinuteCandleData(s, tf) {
  // Only source-provided one-minute OHLC is accepted. Price samples never become candles.
  if (tf !== '1分') return null;
  const groups = minuteGroups(s).slice(-MINUTE_DAYS);
  const points = groups.flatMap(g => g.pts);
  if (!points.length || points.some(m => !m.ohlc)) return null;
  const bars = points.map(m => ({ date: m.date, ...m.ohlc, v: m.v, amount:m.amount,...normalizeTradingExtras(m), label: m.day + ' ' + m.hhmm }));
  const d = decorateCandles(bars, tf);
  d.labels = bars.map(b => b.label);
  d.sessionCount = groups.at(-1).pts.length;
  return d;
}

/* 分时 / 5 日线：直接使用数据源提供的分钟序列，不做任何插值 */
function makeLineData(s, days) {
  const groups = minuteGroups(s).slice(-days);
  if (!groups.length) return null;
  const points = [];
  const labels = [];
  const splits = [];
  groups.forEach((g, gi) => {
    if (gi > 0) splits.push(points.length);
    labels.push({ x: points.length, text: g.day.slice(5) });
    g.pts.forEach((m, i) => {
      const prev = g.pts[i - 1];
      if (prev && Date.parse(m.key.replace(' ', 'T') + ':00+08:00') - Date.parse(prev.key.replace(' ', 'T') + ':00+08:00') > 60000) splits.push(points.length);
      points.push({ p: m.p, avg: m.avg, v: m.v, amount:m.amount,...normalizeTradingExtras(m), label: m.day + ' ' + m.hhmm });
    });
  });

  /* 昨收参考线：取首个分钟交易日之前最近一根日线的收盘价 */
  let prevClose = s.prevClose;
  for (let i = s.bars.length - 1; i >= 0; i--) {
    if ((!s.provenance.dailyAdjust || s.provenance.dailyAdjust === (s.provenance.minuteAdjust || s.provenance.adjust)) && s.bars[i].date < groups[0].date) { prevClose = s.bars[i].c; break; }
  }

  const noon = days === 1 ? noonSplit(groups[0]) : -1;
  return {
    mode: 'line',
    points: points,
    prevClose: prevClose,
    labels: days === 1 ? timeLabels(groups[0]) : labels,
    splits: [...new Set(splits.concat(days === 1 && noon > 0 ? [noon] : []))]
  };
}

/* ---------------- 视图数据入口 ---------------- */

function buildChartData() {
  const s = market.get(state.code);
  if (!s) { state.data = null; return; }

  const tf = state.tf;
  let d = null;
  if (tf === '分时') d = makeLineData(s, 1);
  else if (tf === '5日') d = makeLineData(s, 5);
  else if (tf === '日' || tf === '周' || tf === '月' || tf === '季' || tf === '年') d = makeCandleData(s, tf);
  else d = makeMinuteCandleData(s, tf);

  if (d) {
    d.adjust = d.mode === 'line' || !['日','周','月','季','年'].includes(tf) ? s.provenance.minuteAdjust || s.provenance.adjust : s.provenance.dailyAdjust || s.provenance.adjust;
    d.asOf = ['日','周','月','季','年'].includes(tf) ? s.provenance.dailyAsOf || (s.bars.length ? dayKey(s.bars.at(-1).date) : null) : s.provenance.minuteLastTime || null;
  }
  state.data = d || null;
}
