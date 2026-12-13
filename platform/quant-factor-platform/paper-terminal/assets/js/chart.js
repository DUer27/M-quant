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
  const padT = 24;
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
function drawCandleChart(d, g) {
  const bars = d.bars;
  const total = bars.length;
  let count = clamp(state.view.count, candleMinCount(g.innerW,total), total);
  let end = state.view.end == null ? total - 1 : clamp(state.view.end, count - 1, total - 1);
  let start = Math.max(0, end - count + 1);
  count = end - start + 1;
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
  const span = max - min || max * 0.02;
  min -= span * 0.07;
  max += span * 0.07;

  const yOf = v => g.priceTop + (max - v) / (max - min) * (g.priceBot - g.priceTop);
  const xOf = i => dataL + (i - start + 0.5) * step;

  state.geom = { mode: 'candle', plotL: g.plotL, plotR: g.plotR, dataL,plotW: g.innerW, step, start, end, count, priceTop: g.priceTop, priceBot: g.priceBot, volTop: g.volTop, volBot: g.volBot, yMin: min, yMax: max, yOf, xOf };
  if(typeof updateNativeTradeRange==='function')updateNativeTradeRange(d,state.geom);

  const dp = (market.get(state.code) || { dp: 2 }).dp;
  ctx.font = fontOf(10);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const y = g.priceTop + (g.priceBot - g.priceTop) * i / 4;
    const val = max - (max - min) * i / 4;
    drawDashed(g.plotL, y, g.plotR, y, 'rgba(35,46,63,.55)');
    ctx.fillStyle = '#5b6879';
    ctx.fillText(fmt(val, dp), CW - 8, y);
  }

  /* 蜡烛图：影线两批 + 实体两批，各一次 path，避免逐根绘制 */
  const cw = Math.max(1, Math.min(18, step * 0.72));
  const bw = Math.max(1, Math.round(cw));
  const yTopOf = i => Math.round(yOf(Math.max(bars[i].o, bars[i].c)));
  const yBotOf = i => Math.round(yOf(Math.min(bars[i].o, bars[i].c)));
  ctx.lineWidth = Math.max(1, Math.min(1.5, step * 0.11));
  for (let pass = 0; pass < 2; pass++) {
    const wantUp = pass === 0;
    ctx.strokeStyle = wantUp ? UP_COLOR : DOWN_COLOR;
    ctx.beginPath();
    for (let i = start; i <= end; i++) {
      const b = bars[i];
      if (!b || (b.c >= b.o) !== wantUp) continue;
      const x = Math.round(xOf(i)) + 0.5;
      ctx.moveTo(x, Math.round(yOf(b.h)) + 0.5);
      ctx.lineTo(x, Math.round(yOf(b.l)) + 0.5);
    }
    ctx.stroke();
  }
  for (let pass = 0; pass < 2; pass++) {
    const wantUp = pass === 0;
    const color = wantUp ? UP_COLOR : DOWN_COLOR;
    ctx.beginPath();
    for (let i = start; i <= end; i++) {
      const b = bars[i];
      if (!b || (b.c >= b.o) !== wantUp) continue;
      ctx.rect(Math.round(xOf(i) - bw / 2) + 0.5, yTopOf(i) + 0.5, Math.max(1, bw - 1), Math.max(1, yBotOf(i) - yTopOf(i)));
    }
    if (state.ui.hollow && wantUp) { ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.stroke(); }
    else { ctx.fillStyle = color; ctx.fill(); }
  }

  const lineW = Math.max(1, Math.min(1.4, step * 0.09));
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.plotL, g.priceTop, g.innerW, g.priceBot - g.priceTop);
  ctx.clip();
  for (const k of [5, 10, 20, 30, 60]) {
    if (!state.ui.ma[k]) continue;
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
  ctx.fillText('VOL', g.plotL, g.volTop + 8);
  for (let i = start; i <= end; i++) {
    const b = bars[i];
    const x = xOf(i);
    const h = (b.v / vmax) * (g.volBot - g.volTop - 4);
    ctx.fillStyle = b.c >= b.o ? 'rgba(255,77,94,.55)' : 'rgba(18,201,140,.55)';
    ctx.fillRect(Math.round(x - cw / 2), g.volBot - h, Math.max(1, Math.round(cw)), h);
  }

  /* 副图 */
  drawSub(d, g, { start, end, step, xOf });

  /* 时间轴 */
  const labels = [];
  const nLab = Math.min(6, count);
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
    const zero = (top + bot) / 2;
    const yOf = x => zero - x / mx * (bot - top) * 0.46;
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
    const i = state.hover != null ? state.hover : d.bars.length - 1;
    const txt = 'MACD(12,26,9)  DIF ' + fmt(dif[i] || 0, 2) + '  DEA ' + fmt(dea[i] || 0, 2) + '  MACD ' + fmt(hist[i] || 0, 2);
    ctx.fillStyle = '#6b7889';
    ctx.fillText(txt, g.plotL + 2, top + 8);
    ctx.fillStyle = '#8b98a9';
    ctx.textAlign = 'right';
    ctx.fillText(fmt(mx, 2), CW - 8, top + 8);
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
    const i = state.hover != null ? state.hover : d.bars.length - 1;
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
    const i = state.hover != null ? state.hover : d.bars.length - 1;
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
    const i = state.hover != null ? state.hover : d.bars.length - 1;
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
    const i = state.hover != null ? state.hover : d.bars.length - 1;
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
    const i = state.hover != null ? state.hover : d.bars.length - 1;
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
  drawDashed(x, v.g.priceTop, x, v.g.volBot, 'rgba(200,214,232,.40)');
  drawDashed(v.g.plotL, y, v.g.plotR, y, 'rgba(200,214,232,.40)');
  const s = market.get(state.code);
  drawAxisTag(CW - 6, y, fmt(b.c, s.dp), b.c >= b.o ? '#ff4d5e' : '#12c98c');
  drawTimeTag(x, CH - 9, d.labels[i] || '', v.g);
}
