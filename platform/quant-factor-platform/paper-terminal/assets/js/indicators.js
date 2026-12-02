/* =========================================================
   2. 指标计算
   ---------------------------------------------------------
   · 输入均为 K 线数组 [{date,o,h,l,c,v}]，输出与输入等长的数组；
   · 数据不足的位置返回 null，绘图时跳过。
   ========================================================= */
/* =========================================================
   3. 指标计算
   ========================================================= */
function calcMA(bars, n) {
  const out = new Array(bars.length).fill(null);
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += bars[i].c;
    if (i >= n) sum -= bars[i - n].c;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}
function ema(values, n) {
  const k = 2 / (n + 1);
  const out = new Array(values.length).fill(0);
  let prev = values[0];
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[0] : values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}
function calcMACD(bars) {
  const closes = bars.map(b => b.c);
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const dif = closes.map((_, i) => e12[i] - e26[i]);
  const dea = ema(dif, 9);
  const hist = dif.map((d, i) => (d - dea[i]) * 2);
  return { dif, dea, hist };
}
function calcKDJ(bars, n = 9) {
  const K = new Array(bars.length).fill(0);
  const D = new Array(bars.length).fill(0);
  const J = new Array(bars.length).fill(0);
  let k = 50, d = 50;
  for (let i = 0; i < bars.length; i++) {
    const s = Math.max(0, i - n + 1);
    let hh = -Infinity, ll = Infinity;
    for (let j = s; j <= i; j++) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); }
    const rsv = hh === ll ? 50 : (bars[i].c - ll) / (hh - ll) * 100;
    k = k * 2 / 3 + rsv / 3;
    d = d * 2 / 3 + k / 3;
    K[i] = k; D[i] = d; J[i] = 3 * k - 2 * d;
  }
  return { K, D, J };
}
function calcRSI(bars, n) {
  const out = new Array(bars.length).fill(null);
  let up = 0, dn = 0;
  for (let i = 1; i < bars.length; i++) {
    const ch = bars[i].c - bars[i - 1].c;
    const u = Math.max(ch, 0), d2 = Math.max(-ch, 0);
    if (i <= n) { up += u; dn += d2; if (i === n) out[i] = dn === 0 ? 100 : 100 - 100 / (1 + up / dn); }
    else {
      up = (up * (n - 1) + u) / n;
      dn = (dn * (n - 1) + d2) / n;
      out[i] = dn === 0 ? 100 : 100 - 100 / (1 + up / dn);
    }
  }
  return out;
}
function calcBOLL(bars, n = 20, p = 2) {
  const mid = calcMA(bars, n);
  const up = new Array(bars.length).fill(null);
  const low = new Array(bars.length).fill(null);
  for (let i = n - 1; i < bars.length; i++) {
    let sum = 0;
    for (let j = i - n + 1; j <= i; j++) sum += Math.pow(bars[j].c - mid[i], 2);
    const sd = Math.sqrt(sum / n);
    up[i] = mid[i] + p * sd;
    low[i] = mid[i] - p * sd;
  }
  return { mid, up, low };
}

/* W&R：威廉指标 */
function calcWR(bars, n = 14) {
  const out = new Array(bars.length).fill(null);
  for (let i = n - 1; i < bars.length; i++) {
    let hh = -Infinity, ll = Infinity;
    for (let j = i - n + 1; j <= i; j++) { if (bars[j].h > hh) hh = bars[j].h; if (bars[j].l < ll) ll = bars[j].l; }
    const r = hh - ll;
    out[i] = r > 0 ? (hh - bars[i].c) / r * 100 : 50;
  }
  return out;
}

/* DMI：趋向指标 */
function calcDMI(bars, n = 14, m = 6) {
  const len = bars.length;
  const pdi = new Array(len).fill(null), mdi = new Array(len).fill(null);
  const adx = new Array(len).fill(null), adxr = new Array(len).fill(null);
  const tr = new Array(len).fill(0), pdm = new Array(len).fill(0), mdm = new Array(len).fill(0);
  for (let i = 1; i < len; i++) {
    const b = bars[i], p = bars[i - 1];
    tr[i] = Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c));
    const up = b.h - p.h, dn = p.l - b.l;
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }
  let sTR = 0, sP = 0, sM = 0;
  const dx = new Array(len).fill(null);
  for (let i = 1; i < len; i++) {
    if (i <= n) { sTR += tr[i]; sP += pdm[i]; sM += mdm[i]; if (i < n) continue; }
    else { sTR = sTR - sTR / n + tr[i]; sP = sP - sP / n + pdm[i]; sM = sM - sM / n + mdm[i]; }
    pdi[i] = sTR > 0 ? sP / sTR * 100 : 0;
    mdi[i] = sTR > 0 ? sM / sTR * 100 : 0;
    const sum = pdi[i] + mdi[i];
    dx[i] = sum > 0 ? Math.abs(pdi[i] - mdi[i]) / sum * 100 : 0;
  }
  let sADX = 0, cnt = 0;
  for (let i = 1; i < len; i++) {
    if (dx[i] == null) continue;
    cnt++;
    if (cnt <= m) sADX += dx[i];
    else sADX = (sADX * (m - 1) + dx[i]) / m;
    if (cnt >= m) adx[i] = sADX / (cnt <= m ? cnt : m);
  }
  for (let i = m; i < len; i++) {
    const prev = adx[i - m];
    if (adx[i] != null && prev != null) adxr[i] = (adx[i] + prev) / 2;
  }
  return { pdi, mdi, adx, adxr };
}

/* OBV：能量潮 */
function calcOBV(bars) {
  const out = new Array(bars.length).fill(0);
  let acc = 0;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i].c > bars[i - 1].c) acc += bars[i].v;
    else if (bars[i].c < bars[i - 1].c) acc -= bars[i].v;
    out[i] = acc;
  }
  return out;
}
