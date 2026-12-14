/* =========================================================
   5. Canvas 绘制
   ========================================================= */
/* 图表配色：涨红跌绿，均线按周期固定配色 */
const chartInk=(dark,light)=>document.documentElement?.dataset.theme==='light'?light:dark;
const MA_COLORS = { 5: chartInk('#eef3f9','#476883'), 10: chartInk('#ffd166','#9c7514'), 20: chartInk('#c792ea','#8050a6'), 30: chartInk('#4dd0e1','#0a8191'), 60: chartInk('#7aa2ff','#3e6cbd') };
const UP_COLOR = '#ff4d5e';
const DOWN_COLOR = '#12c98c';

const canvas = $('#chart');
const ctx = canvas.getContext('2d');
let CW = 0, CH = 0, DPR = 1;

function measure() {
  const el = $('#chartBody');
  const r = el.getBoundingClientRect();
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  CW = Math.max(220, Math.floor(r.width));
  CH = Math.max(140, Math.floor(r.height));
  canvas.width = Math.round(CW * DPR);
  canvas.height = Math.round(CH * DPR);
  canvas.style.width = CW + 'px';
  canvas.style.height = CH + 'px';
}

function fontOf(size, mono) {
  return size + 'px ' + (mono === false ? '"Microsoft YaHei",sans-serif' : '"Bahnschrift","Microsoft YaHei",sans-serif');
}

function drawDashed(x1, y1, x2, y2, color) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 4]);
  ctx.beginPath();
  ctx.moveTo(x1, y1 + 0.5);
  ctx.lineTo(x2, y2 + 0.5);
  ctx.stroke();
  ctx.restore();
}

let rafId = 0;
function scheduleDraw() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => { rafId = 0; draw(); });
}

function draw() {
  if(typeof renderNativeTradeCard==='function')renderNativeTradeCard();
  const d = state.data;
  const minute = d?.tf === '1分';
  $('#minuteTools').hidden = !minute;
  $('#minuteChartNote').hidden = !minute;
  if (!CW || !CH) return;
  if (!d || (d.mode === "line" ? !d.points.length : !d.bars.length)) {
    state.geom = null;
    /* 无数据（例如该标的没有分钟序列）时清屏并提示，避免残留上一张图 */
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, CW, CH);
    ctx.fillStyle = '#3a4759';
    ctx.font = fontOf(12, false);
    ctx.textAlign = 'center';
    ctx.fillText('该周期暂无数据', CW / 2, CH / 2);
    ctx.textAlign = 'left';
    return;
  }
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, CW, CH);
  ctx.fillStyle = chartInk('#070b11','#ffffff');
  ctx.fillRect(0, 0, CW, CH);

  const lineMode = d.mode === 'line';
  const padL = lineMode ? 54 : 8;
  const padR = 62;
  const padT = minute ? Math.max(28, ($('#legend').offsetHeight || 0) + 10) : 24;
  const padB = 20;
  const innerW = CW - padL - padR;
  const innerH = CH - padT - padB;
  if (innerW < 90 || innerH < 110) return;

  const gap = 9;
  const usable = innerH - gap * (lineMode ? 1 : 2);
  const priceH = Math.round(usable * (lineMode ? 0.76 : 0.62));
  const volH = Math.round(usable * (lineMode ? 0.24 : 0.15));
  const subH = usable - priceH - volH;

  const plotL = padL, plotR = padL + innerW;
  const priceTop = padT, priceBot = priceTop + priceH;
  const volTop = priceBot + gap, volBot = volTop + volH;
  const subTop = volBot + gap, subBot = subTop + subH;

  ctx.strokeStyle = chartInk('#141c28','#dce4ed');
  ctx.lineWidth = 1;
  [priceBot, volBot].forEach(y => {
    ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(CW, y + 0.5); ctx.stroke();
  });

  if (lineMode) drawLineChart(d, { plotL, plotR, innerW, priceTop, priceBot, volTop, volBot });
  else drawCandleChart(d, { plotL, plotR, innerW, priceTop, priceBot, volTop, volBot, subTop, subBot });
}

/* ---------- K线 ---------- */
function candleMinCount(width,total) {return Math.min(total,Math.max(8,Math.ceil(width/24)));}
function candleDirection(bar,previousClose){return bar.c===bar.o?(bar.c>previousClose?1:bar.c<previousClose?-1:0):bar.c>bar.o?1:-1;}
function minutePriceScale(low, high, tick = .01, height = 200) {
  // 价格按整档计算。给上下影线留边，窄幅时仍逐分标价。
  const lo = Math.floor(low / tick + 1e-7), hi = Math.ceil(high / tick - 1e-7);
  const span = Math.max(6, hi - lo + Math.max(2, Math.ceil((hi - lo) * .16)));
  const bottom = Math.max(0, (hi + lo - span) / 2), top = bottom + span;
  const intervals = clamp(Math.floor(height / 23), 2, 8);
  const step = Math.max(1, Math.ceil((span - 2) / intervals));
  const price = n => Number((n * tick).toFixed(8));
  const ticks = [];
  for (let n = Math.ceil((bottom + .25) / step) * step; n <= top - .25; n += step) ticks.push(price(n));
  return { min: price(bottom), max: price(top), ticks };
}

function updateMinuteTools(d, start, end) {
  const first = d.labels[start], last = d.labels[end];
  const sameDate = first.slice(0, 10) === last.slice(0, 10);
  const range = first + ' – ' + last.slice(sameDate ? 11 : 0);
  const text = range + '  ·  ' + (end - start + 1) + '/' + d.bars.length + '根';
  const note = $('#minuteChartNote');
  if (note.textContent !== text) note.textContent = text;
  $('#minuteRecent').setAttribute('aria-pressed', String(state.view.minuteRange === 'recent'));
  $('#minuteSession').setAttribute('aria-pressed', String(state.view.minuteRange === 'session'));
  $('#minuteMA').setAttribute('aria-pressed', String(state.ui.minuteMA));
}

function minuteAxisLabels(d, { start, end, step, xOf }, g) {
  const labels = [];
  const interval = [5, 10, 15, 30, 60].find(n => n * step >= 68) || 60;
  const multiDay = d.labels[start].slice(0, 10) !== d.labels[end].slice(0, 10);
  let previous;
  for (let i = start; i <= end; i++) {
    const stamp = d.labels[i], time = stamp.slice(-5), day = stamp.slice(0, 10);
    const newDay = previous && previous.slice(0, 10) !== day;
    const afternoon = previous && previous.slice(-5) < '13:00' && time >= '13:00';
    if (newDay || afternoon) {
      const x = xOf(i) - step / 2;
      drawDashed(x, g.priceTop, x, g.subBot, chartInk('#45536a','#aec2d4'));
    }
    previous = stamp;
    if (i !== start && i !== end && !newDay && !afternoon && Number(time.slice(3)) % interval) continue;
    const text = multiDay ? stamp.slice(5) : time;
    const gap = multiDay ? 100 : 54;
    if (i !== end && xOf(end) - xOf(i) < gap) continue;
    if (labels.length && xOf(i) - labels.at(-1).x < gap) continue;
    labels.push({ x: xOf(i), text });
  }
  return labels;
}
function drawCandleChart(d, g) {
  const bars = d.bars;
  const total = bars.length;
  const minute = d.tf === '1分', symbol = market.get(state.code);
  const range = minute && state.view.minuteRange;
  // 自动视图随布局调整，手动缩放或拖动后保持用户选取的范围。
  const count = range === 'session' ? d.sessionCount
    : clamp(range === 'recent' ? Math.floor(g.innerW / 11) : state.view.count, candleMinCount(g.innerW, total), total);
  const end = state.view.end == null ? total - 1 : clamp(state.view.end, count - 1, total - 1);
  const start = end - count + 1;
  if (minute) updateMinuteTools(d, start, end);
  const step = Math.min(24,g.innerW / count),dataL=g.plotR-step*count;

  let min = Infinity, max = -Infinity;
  for (let i = start; i <= end; i++) {
    const b = bars[i];
    if (!b) continue;
    if (b.l < min) min = b.l;
    if (b.h > max) max = b.h;
  }
  if (state.ind === 'BOLL' && d.boll) {
    for (let i = start; i <= end; i++) {
      const u = d.boll.up[i], l = d.boll.low[i];
      if (u != null) max = Math.max(max, u);
      if (l != null) min = Math.min(min, l);
    }
  }
  if(typeof nativeTradePrices==='function')for(const price of nativeTradePrices(bars,start,end)){min=Math.min(min,price);max=Math.max(max,price);}
  const scale = minute ? minutePriceScale(min, max, symbol?.tick, g.priceBot - g.priceTop) : null;
  if (scale) {
    min = scale.min;
    max = scale.max;
  } else {
    const span = max - min || max * 0.02;
    min -= span * 0.07;
    max += span * 0.07;
  }

  const yOf = v => g.priceTop + (max - v) / (max - min) * (g.priceBot - g.priceTop);
  const xOf = i => dataL + (i - start + 0.5) * step;

  state.geom = { mode: 'candle', plotL: g.plotL, plotR: g.plotR, dataL,plotW: g.innerW, step, start, end, count, priceTop: g.priceTop, priceBot: g.priceBot, volTop: g.volTop, volBot: g.volBot, yMin: min, yMax: max, yOf, xOf };
  if(typeof updateNativeTradeRange==='function')updateNativeTradeRange(d,state.geom);

  const dp = symbol?.dp ?? 2;
  ctx.font = fontOf(minute ? 11 : 10);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const priceTicks=scale?scale.ticks:Array.from({length:5},(_,i)=>max-(max-min)*i/4);
  const marker = minute ? bars[clamp(state.hover ?? end, start, end)].c : null;
  for (const val of priceTicks) {
    const y = yOf(val);
    drawDashed(g.plotL, y, g.plotR, y, minute ? chartInk('#2b3c51','#cfdae6') : 'rgba(35,46,63,.55)');
    ctx.fillStyle = '#5b6879';
    if (!minute || Math.abs(y - yOf(marker)) >= 14) ctx.fillText(fmt(val, dp), CW - 8, y);
  }

  // 在设备像素上对齐实体、上下影线和十字星。空心阳线内部保持空白。
  const px = value => Math.round(value * DPR) / DPR;
  const cw = Math.max(1 / DPR, px(Math.min(18, step * (minute ? .7 : .72))));
  const wick = Math.max(1 / DPR, px(Math.min(1.2, step * .22)));
  const direction = i => candleDirection(bars[i], bars[i-1]?.c ?? symbol?.prevClose ?? bars[i].o);
  const candleColors = minute
    ? { 1: '#e84555', '-1': '#0aa47d', 0: chartInk('#a3adbd','#64788d') }
    : { 1: UP_COLOR, '-1': DOWN_COLOR, 0: chartInk('#a3adbd','#65778a') };
  for (const trend of [1, -1, 0]) {
    ctx.fillStyle = candleColors[trend];
    ctx.beginPath();
    for (let i = start; i <= end; i++) {
      if (direction(i) !== trend) continue;
      const b = bars[i], x = xOf(i);
      const left = px(x - cw / 2), stem = px(x - wick / 2);
      const high = px(yOf(b.h)), low = px(yOf(b.l));
      const top = px(yOf(Math.max(b.o, b.c))), bottom = px(yOf(Math.min(b.o, b.c)));
      if (high < top) ctx.rect(stem, high, wick, top - high);
      if (low > bottom) ctx.rect(stem, bottom, wick, low - bottom);
      if (b.o === b.c) {
        const thickness = px(minute ? 2 : 1.5);
        ctx.rect(left, px(top - thickness / 2), cw, thickness);
      } else if (state.ui.hollow && trend === 1 && cw > 2 * wick && bottom - top > 2 * wick) {
        ctx.rect(left, top, cw, wick);
        ctx.rect(left, bottom - wick, cw, wick);
        ctx.rect(left, top + wick, wick, bottom - top - 2 * wick);
        ctx.rect(left + cw - wick, top + wick, wick, bottom - top - 2 * wick);
      } else {
        ctx.rect(left, top, cw, Math.max(1 / DPR, bottom - top));
      }
    }
    ctx.fill();
  }

  if (minute) drawAxisTag(CW - 5, yOf(marker), fmt(marker, dp), '#395c7d');
  const lineW = Math.max(1, Math.min(1.4, step * 0.09));
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.plotL, g.priceTop, g.innerW, g.priceBot - g.priceTop);
  ctx.clip();
  for (const k of [5, 10, 20, 30, 60]) {
    if (!state.ui.ma[k] || (minute && !state.ui.minuteMA)) continue;
    const arr = d.ma[k];
    ctx.strokeStyle = MA_COLORS[k];
    ctx.lineWidth = lineW;
    ctx.beginPath();
    let started = false;
    for (let i = start; i <= end; i++) {
      const v = arr[i];
      if (v == null) { started = false; continue; }
      const x = xOf(i), y = yOf(v);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  if (state.ind === 'BOLL' && d.boll) {
    [['up', '#ff9f43'], ['mid', chartInk('#e3b25c','#99711d')], ['low', '#4f9dff']].forEach(([key, color]) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      let started = false;
      for (let i = start; i <= end; i++) {
        const v = d.boll[key][i];
        if (v == null) { started = false; continue; }
        const x = xOf(i), y = yOf(v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });
  }

  ctx.restore();

  /* 成交量 */
  let vmax = 0;
  for (let i = start; i <= end; i++) vmax = Math.max(vmax, bars[i].v);
  vmax = vmax || 1;
  ctx.textAlign = 'left';
  ctx.fillStyle = '#4b5768';
  ctx.font = fontOf(9.5);
  const volumeIndex = clamp(state.hover ?? end, start, end);
  ctx.fillText(minute ? 'VOL  ' + fmtHand(bars[volumeIndex].v) : 'VOL', g.plotL, g.volTop + 8);
  for (let i = start; i <= end; i++) {
    const b = bars[i];
    const x = xOf(i);
    const h = (b.v / vmax) * Math.max(1, g.volBot - g.volTop - (minute ? 16 : 4));
    ctx.fillStyle = minute ? candleColors[direction(i)] + 'a6'
      : b.c >= b.o ? 'rgba(255,77,94,.55)' : 'rgba(18,201,140,.55)';
    ctx.fillRect(px(x - cw / 2), g.volBot - h, cw, h);
  }

  /* 副图 */
  drawSub(d, g, { start, end, step, xOf });

  /* 时间轴 */
  const labels = minute ? minuteAxisLabels(d, state.geom, g) : [];
  const nLab = minute ? 0 : Math.min(6, count);
  for (let k = 0; k < nLab; k++) {
    const idx = Math.round(start + (count - 1) * k / Math.max(1, nLab - 1));
    labels.push({ x: xOf(idx), text: d.labels[idx] || '' });
  }
  drawAxisLabels(labels, CH - 9, g);

  if(typeof drawNativeTradePoints==='function')drawNativeTradePoints(d,state.geom);
  /* 十字光标 */
  drawCrosshairCandle(d, { start, end, step, xOf, yOf, g });
}

function drawSub(d, g, v) {
  const { start, end, step, xOf } = v;
  const top = g.subTop, bot = g.subBot;
  const selected = clamp(state.hover ?? end, start, end);
  if (bot - top < 20) return;

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = fontOf(9.5);

  if (state.ind === 'MACD') {
    const { dif, dea, hist } = d.macd;
    let mx = 0.0001;
    for (let i = start; i <= end; i++) {
      mx = Math.max(mx, Math.abs(dif[i]), Math.abs(dea[i]), Math.abs(hist[i]));
    }
    const histTop = d.tf === '1分' && bot - top >= 46 ? top + 15 : top;
    const zero = (histTop + bot) / 2;
    const yOf = x => zero - x / mx * (bot - histTop) * 0.46;
    drawDashed(g.plotL, zero, g.plotR, zero, 'rgba(35,46,63,.6)');
    const bw = Math.max(1, Math.min(8, step * 0.6));
    for (let i = start; i <= end; i++) {
      const val = hist[i];
      const x = xOf(i);
      const y = yOf(val);
      ctx.fillStyle = val >= 0 ? 'rgba(255,77,94,.85)' : 'rgba(18,201,140,.85)';
      ctx.fillRect(x - bw / 2, Math.min(y, zero), bw, Math.max(1, Math.abs(zero - y)));
    }
    [['dif', chartInk('#eef3f9','#476883')], ['dea', chartInk('#ffd166','#9c7514')]].forEach(([k, color]) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = start; i <= end; i++) {
        const x = xOf(i), y = yOf(d.macd[k][i]);
        if (i === start) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });
    const i = selected;
    const precision = d.tf === '1分' && mx < .1 ? 4 : 2;
    const txt = 'MACD(12,26,9)  DIF ' + fmt(dif[i] || 0, precision) + '  DEA ' + fmt(dea[i] || 0, precision) + '  MACD ' + fmt(hist[i] || 0, precision);
    ctx.fillStyle = '#6b7889';
    ctx.fillText(txt, g.plotL + 2, top + 8);
    ctx.fillStyle = '#8b98a9';
    ctx.textAlign = 'right';
    ctx.fillText(fmt(mx, precision), CW - 8, top + 8);
    return;
  }

  if (state.ind === 'KDJ') {
    let mn = Infinity, mx = -Infinity;
    for (let i = start; i <= end; i++) {
      mn = Math.min(mn, d.kdj.K[i], d.kdj.D[i], d.kdj.J[i]);
      mx = Math.max(mx, d.kdj.K[i], d.kdj.D[i], d.kdj.J[i]);
    }
    mn = Math.min(mn, 0); mx = Math.max(mx, 100);
    const yOf = x => bot - (x - mn) / (mx - mn) * (bot - top);
    [20, 50, 80].forEach(lv => {
      if (lv < mn || lv > mx) return;
      drawDashed(g.plotL, yOf(lv), g.plotR, yOf(lv), lv === 50 ? 'rgba(35,46,63,.5)' : 'rgba(35,46,63,.32)');
      ctx.fillStyle = '#4c5869';
      ctx.textAlign = 'right';
      ctx.fillText(String(lv), CW - 8, yOf(lv));
    });
    [['K', chartInk('#eef3f9','#476883')], ['D', chartInk('#ffd166','#9c7514')], ['J', chartInk('#c792ea','#8050a6')]].forEach(([k, color]) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = start; i <= end; i++) {
        const x = xOf(i), y = yOf(d.kdj[k][i]);
        if (i === start) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });
    const i = selected;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#6b7889';
    ctx.fillText('KDJ(9,3,3)  K ' + fmt(d.kdj.K[i] || 0, 2) + '  D ' + fmt(d.kdj.D[i] || 0, 2) + '  J ' + fmt(d.kdj.J[i] || 0, 2), g.plotL + 2, top + 8);
    return;
  }

  if (state.ind === 'RSI') {
    const yOf = x => bot - clamp(x, 0, 100) / 100 * (bot - top);
    [30, 50, 70].forEach(lv => {
      drawDashed(g.plotL, yOf(lv), g.plotR, yOf(lv), lv === 50 ? 'rgba(35,46,63,.5)' : 'rgba(35,46,63,.32)');
      ctx.fillStyle = '#4c5869';
      ctx.textAlign = 'right';
      ctx.fillText(String(lv), CW - 8, yOf(lv));
    });
    [['6', chartInk('#eef3f9','#476883')], ['12', chartInk('#ffd166','#9c7514')], ['24', chartInk('#c792ea','#8050a6')]].forEach(([k, color]) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      let st = false;
      for (let i = start; i <= end; i++) {
        const val = d.rsi[k][i];
        if (val == null) { st = false; continue; }
        const x = xOf(i), y = yOf(val);
        if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });
    const i = selected;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#6b7889';
    ctx.fillText('RSI(' + '6,12,24' + ')  ' + fmt(d.rsi['6'][i] || 0, 2) + ' / ' + fmt(d.rsi['12'][i] || 0, 2) + ' / ' + fmt(d.rsi['24'][i] || 0, 2), g.plotL + 2, top + 8);
    return;
  }

  if (state.ind === 'WR') {
    const yOf = x => bot - clamp(x, 0, 100) / 100 * (bot - top);
    [20, 50, 80].forEach(lv => {
      drawDashed(g.plotL, yOf(lv), g.plotR, yOf(lv), lv === 50 ? 'rgba(35,46,63,.5)' : 'rgba(35,46,63,.3)');
      ctx.fillStyle = '#4c5869';
      ctx.textAlign = 'right';
      ctx.fillText(String(lv), CW - 8, yOf(lv));
    });
    ctx.strokeStyle = chartInk('#ffd166','#9c7514');
    ctx.lineWidth = 1;
    ctx.beginPath();
    let st = false;
    for (let i = start; i <= end; i++) {
      const val = d.wr[i];
      if (val == null) { st = false; continue; }
      const x = xOf(i), y = yOf(val);
      if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
    const i = selected;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#6b7889';
    ctx.fillText('WR(14)  ' + fmt(d.wr[i] || 0, 2), g.plotL + 2, top + 8);
    return;
  }

  if (state.ind === 'DMI') {
    let mx = 1;
    for (let i = start; i <= end; i++) {
      for (const k of ['pdi', 'mdi', 'adx', 'adxr']) {
        const val = d.dmi[k][i];
        if (val != null && val > mx) mx = val;
      }
    }
    const yOf = x => bot - clamp(x, 0, mx) / mx * (bot - top);
    [['pdi', '#ff4d5e'], ['mdi', '#12c98c'], ['adx', chartInk('#ffd166','#9c7514')], ['adxr', chartInk('#7aa2ff','#3e6cbd')]].forEach(([k, color]) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      let st2 = false;
      for (let i = start; i <= end; i++) {
        const val = d.dmi[k][i];
        if (val == null) { st2 = false; continue; }
        const x = xOf(i), y = yOf(val);
        if (!st2) { ctx.moveTo(x, y); st2 = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });
    const i = selected;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#6b7889';
    ctx.fillText('DMI(14,6)  PDI ' + fmt(d.dmi.pdi[i] || 0, 2) + '  MDI ' + fmt(d.dmi.mdi[i] || 0, 2) + '  ADX ' + fmt(d.dmi.adx[i] || 0, 2), g.plotL + 2, top + 8);
    return;
  }

  if (state.ind === 'OBV') {
    let mn = Infinity, mx = -Infinity;
    for (let i = start; i <= end; i++) {
      const val = d.obv[i];
      if (val == null) continue;
      if (val < mn) mn = val;
      if (val > mx) mx = val;
    }
    if (!isFinite(mn)) { mn = 0; mx = 1; }
    const padv = (mx - mn) * 0.14 || Math.max(1, Math.abs(mx) * 0.1);
    mn -= padv; mx += padv;
    const yOf = x => bot - (x - mn) / (mx - mn) * (bot - top);
    if (mn < 0 && mx > 0) drawDashed(g.plotL, yOf(0), g.plotR, yOf(0), 'rgba(35,46,63,.55)');
    const grad = ctx.createLinearGradient(0, top, 0, bot);
    grad.addColorStop(0, 'rgba(79,157,255,.34)');
    grad.addColorStop(1, 'rgba(79,157,255,0)');
    ctx.beginPath();
    ctx.moveTo(xOf(start), bot);
    for (let i = start; i <= end; i++) ctx.lineTo(xOf(i), yOf(d.obv[i]));
    ctx.lineTo(xOf(end), bot);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = '#4f9dff';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let i = start; i <= end; i++) {
      const x = xOf(i), y = yOf(d.obv[i]);
      if (i === start) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    const i = selected;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#6b7889';
    ctx.fillText('OBV  ' + fmtHandShort(d.obv[i] || 0) + ' 手', g.plotL + 2, top + 8);
  }
}

/* ---------- 分时 / 5日 ---------- */
function drawLineChart(d, g) {
  ctx.save();
  const pts = d.points;
  const n = pts.length;
  const pc = d.prevClose;
  let dev = pc * 0.004;
  for (let i = 0; i < n; i++) {
    dev = Math.max(dev, Math.abs(pts[i].p - pc), (pts[i].avg == null ? 0 : Math.abs(pts[i].avg - pc)));
  }
  dev *= 1.14;
  const min = pc - dev, max = pc + dev;
  const yOf = v => g.priceTop + (max - v) / (max - min) * (g.priceBot - g.priceTop);
  const xOf = i => g.plotL + (i / Math.max(1, n - 1)) * g.innerW;
  const s = market.get(state.code);

  state.geom = { mode: 'line', plotL: g.plotL, plotR: g.plotR, plotW: g.innerW, start: 0, end: n - 1, count: n, priceTop: g.priceTop, priceBot: g.priceBot, volTop: g.volTop, volBot: g.volBot, yMin: min, yMax: max, yOf, xOf };

  /* 网格 + 坐标 */
  ctx.font = fontOf(10);
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const y = g.priceTop + (g.priceBot - g.priceTop) * i / 4;
    const val = max - (max - min) * i / 4;
    const pct = (val / pc - 1) * 100;
    const color = pct > 0.005 ? 'rgba(255,77,94,.75)' : pct < -0.005 ? 'rgba(18,201,140,.75)' : '#6b7889';
    drawDashed(g.plotL, y, g.plotR, y, 'rgba(35,46,63,.5)');
    ctx.textAlign = 'right';
    ctx.fillStyle = color;
    ctx.fillText(fmtSigned(pct, 2) + '%', CW - 8, y);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#576476';
    ctx.fillText(fmt(val, s.dp), 8, y);
  }

  /* 分界线 */
  ctx.fillStyle = '#4a5668';
  ctx.font = fontOf(9.5);
  (d.splits || []).forEach(i => {
    if (i > 0 && i < n) drawDashed(xOf(i), g.priceTop, xOf(i), g.volBot, 'rgba(60,74,92,.6)');
  });

  /* 填充 */
  const last = pts[n - 1];
  const isUp = last.p >= pc;
  const grad = ctx.createLinearGradient(0, g.priceTop, 0, g.priceBot);
  grad.addColorStop(0, isUp ? 'rgba(255,77,94,.20)' : 'rgba(18,201,140,.20)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  const cuts = [0, ...(d.splits || []).filter(i => i > 0 && i < n), n].sort((a,b) => a-b);
  ctx.beginPath();
  for (let j = 1; j < cuts.length; j++) {
    const start = cuts[j-1], end = cuts[j]-1;
    ctx.moveTo(xOf(start), g.priceBot);
    for (let i = start; i <= end; i++) ctx.lineTo(xOf(i), yOf(pts[i].p));
    ctx.lineTo(xOf(end), g.priceBot); ctx.closePath();
  }
  ctx.fillStyle = grad;
  ctx.fill();

  /* 昨收线 */
  drawDashed(g.plotL, yOf(pc), g.plotR, yOf(pc), 'rgba(120,134,152,.55)');

  /* 价格线 */
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = xOf(i), y = yOf(pts[i].p);
    if (i === 0 || (d.splits || []).includes(i)) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = chartInk('#e6eefb','#244b6b');
  ctx.lineWidth = 1.4;
  ctx.shadowColor = 'rgba(230,238,251,.35)';
  ctx.shadowBlur = 4;
  ctx.stroke();
  ctx.shadowBlur = 0;

  /* 均价线 */
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    if (pts[i].avg == null) continue;
    const x = xOf(i), y = yOf(pts[i].avg);
    if (i === 0 || pts[i-1].avg == null || (d.splits || []).includes(i)) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = chartInk('#e3b25c','#99711d');
  ctx.lineWidth = 1;
  ctx.stroke();

  /* 最新点 */
  const lx = xOf(n - 1), ly = yOf(last.p);
  ctx.beginPath();
  ctx.arc(lx, ly, 2.6, 0, Math.PI * 2);
  ctx.fillStyle = isUp ? '#ff4d5e' : '#12c98c';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(lx, ly, 5.5, 0, Math.PI * 2);
  ctx.fillStyle = isUp ? 'rgba(255,77,94,.18)' : 'rgba(18,201,140,.18)';
  ctx.fill();

  ctx.restore();

  /* 成交量 */
  let vmax = 0;
  for (let i = 0; i < n; i++) vmax = Math.max(vmax, pts[i].v);
  vmax = vmax || 1;
  ctx.textAlign = 'left';
  ctx.fillStyle = '#4b5768';
  ctx.font = fontOf(9.5);
  ctx.fillText('VOL', g.plotL, g.volTop + 8);
  const bw = Math.max(0.8, g.innerW / n * 0.7);
  for (let i = 0; i < n; i++) {
    const x = xOf(i);
    const h = pts[i].v / vmax * (g.volBot - g.volTop - 4);
    const ref = i === 0 ? pc : pts[i - 1].p;
    ctx.fillStyle = pts[i].p >= ref ? 'rgba(255,77,94,.5)' : 'rgba(18,201,140,.5)';
    ctx.fillRect(Math.round(x), g.volBot - h, Math.max(1, Math.round(bw)), h);
  }

  /* 底部时间 */
  drawAxisLabels(d.labels.map(l => ({ x: xOf(l.x), text: l.text })), CH - 9, g);

  /* 十字光标 */
  if (state.hover != null) {
    const i = clamp(state.hover, 0, n - 1);
    const x = xOf(i), y = yOf(pts[i].p);
    drawDashed(x, g.priceTop, x, g.volBot, 'rgba(200,214,232,.42)');
    drawDashed(g.plotL, y, g.plotR, y, 'rgba(200,214,232,.42)');
    drawAxisTag(CW - 6, y, fmt(pts[i].p, s.dp), pts[i].p >= pc ? '#ff4d5e' : '#12c98c');
    drawTimeTag(x, CH - 9, pts[i].label, g);
  }
}

function drawAxisLabels(labels, y, g) {
  ctx.font = fontOf(9.5);
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#5a6678';
  labels.forEach(l => {
    let x = l.x, align = 'center';
    if (x < g.plotL + 16) { x = g.plotL; align = 'left'; }
    else if (x > g.plotR - 16) { x = g.plotR; align = 'right'; }
    ctx.textAlign = align;
    ctx.fillText(l.text, x, y);
  });
}

function drawAxisTag(x, y, text, color) {
  ctx.font = fontOf(10);
  const w = ctx.measureText(text).width + 10;
  ctx.fillStyle = color;
  ctx.fillRect(x - w, y - 8, w, 16);
  ctx.fillStyle = chartInk('#0a0f16','#edf4fa');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x - w / 2, y);
}

function drawTimeTag(x, y, text, g) {
  ctx.font = fontOf(9.5);
  const w = ctx.measureText(text).width + 10;
  let tx = x - w / 2;
  tx = clamp(tx, 2, CW - w - 2);
  ctx.fillStyle = chartInk('#232e3f','#d4e1ec');
  ctx.fillRect(tx, y - 8, w, 16);
  ctx.fillStyle = chartInk('#cfd9e6','#304d65');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, tx + w / 2, y);
}

function drawCrosshairCandle(d, v) {
  if (!state.ui.crosshair || state.hover == null) return;
  const i = clamp(state.hover, v.start, v.end);
  const b = d.bars[i];
  if (!b) return;
  const x = v.xOf(i);
  const y = v.yOf(b.c);
  const minute = d.tf === '1分';
  const ink = minute ? chartInk('#8296ae','#7794af') : 'rgba(200,214,232,.40)';
  drawDashed(x, v.g.priceTop, x, minute ? v.g.subBot : v.g.volBot, ink);
  drawDashed(v.g.plotL, y, v.g.plotR, y, ink);
  if (!minute) drawAxisTag(CW - 6, y, fmt(b.c, market.get(state.code).dp), b.c >= b.o ? '#ff4d5e' : '#12c98c');
  drawTimeTag(x, CH - 9, d.labels[i] || '', v.g);
}
