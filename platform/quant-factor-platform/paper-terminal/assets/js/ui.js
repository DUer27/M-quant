/* =========================================================
   7. UI 渲染
   ========================================================= */
const UI_KEY = 'simutrade.ui.v1';

const els = {};
const paperUX = { intent: 'observe', hasReplay: false, acquiring: false };
function isReplayActive() { return typeof replayUI !== 'undefined' && replayUI.active && replayUI.current && CFG?.meta?.mode === 'replay-' + replayUI.current.id; }
function availableTimeframes(s) {
  if (!s) return [];
  const list = [];
  if (s.mins.length) { list.push('分时'); if (s.mins.every(m => m.ohlc)) list.push('1分'); if (new Set(s.mins.map(m => m.day)).size > 1) list.push('5日'); }
  if (s.bars.length) list.push('日', '周', '月', '季', '年');
  return list;
}
function renderWorkspaceMode() {
  const active = !!isReplayActive(), setup = !active && paperUX.intent === 'replay';
  const hide = (id, value) => { const el = document.getElementById(id); if (el) el.hidden = value; };
  const app = document.getElementById('paperApp');
  app.classList.toggle('mode-observe', !active && !setup); app.classList.toggle('mode-setup', setup); app.classList.toggle('mode-replay', active);
  hide('accountSummary', !active); hide('executionDock', !active); hide('replayWorkflow', !active && !setup);
  hide('replayBegin', active); hide('replayStep', !active); hide('replayRestore', active || !paperUX.hasReplay);
  hide('replayLeave',!active);hide('portfolioCancel',!setup);
  document.getElementById('modeObserve').setAttribute?.('aria-pressed', String(!active && !setup));
  document.getElementById('modeReplay').setAttribute?.('aria-pressed', String(active || setup));
  const locked=paperUX.acquiring || (typeof replayUI!=='undefined' && replayUI.busy);
  document.getElementById('modeObserve').disabled=locked;document.getElementById('modeReplay').disabled=locked;
  document.getElementById('replayLeave').disabled=!!replayUI?.busy;document.getElementById('portfolioCancel').disabled=!!replayUI?.busy;
  document.getElementById('modeHint').textContent = active ? '历史模拟 · 固定开户来源 · 下一日开盘模型' : setup ? '选择独立历史来源，准备数据后选股开户；来源间不混用。' : '查看行情与图表，不生成成交。';
  if (active) { document.getElementById('marketSource').disabled = true; document.getElementById('refreshMarket').textContent = '同步回放进度'; }
  else document.getElementById('refreshMarket').textContent = '刷新显示';
  const root = document.getElementById('paperSourceControls');
  const acquire = root?.querySelector('[data-source-control="fetch"]'); if (acquire) acquire.hidden = active;
  const status = root?.querySelector('[data-source-control="status"]'); if (active && status) status.textContent = '';
  if(typeof replayUI!=='undefined')renderPaperOverview();
  const s = market.get(state.code); if (!s) return;
  hide('flowSection', !s.flow); hide('tapeSection', !s.tape.length); hide('bookPanel', !s.bids.length && !s.asks.length);
  document.getElementById('sourceCapability').textContent = [active ? '历史回放收盘' : s.provenance.quote === 'historical.close' ? '历史收盘' : '报价观察', s.provenance.adjust === 'qfq' ? '前复权' : s.provenance.adjust === 'none' ? '不复权' : s.provenance.adjust === 'by_series' ? '分时不复权 / 日线前复权' : '口径待核实', s.bars.length ? s.bars.length + '根日线' : '无日线', s.mins.length ? s.mins.length + '根分钟（闭合未验证）' : '无分钟序列'].join(' · ');
  if(active&&replayUI.current.accountType==='portfolio') {
    const valuation=replayUI.current.valuations.find(i=>i.code===state.code);
    document.getElementById('sourceCapability').textContent+=' · 组合日 '+replayUI.current.date+' · 估值日 '+valuation.date+(valuation.stale?'（旧价，禁止委托）':'');
  }
  const supported = availableTimeframes(s);
  $$('#tf button').forEach(b => { b.hidden = !supported.includes(b.dataset.tf); b.classList.toggle('on', b.dataset.tf === state.tf); });
}

function cacheEls() {
  ['aTotal', 'aCash', 'aMv', 'aFloat', 'aPnl', 'clock', 'clockDate', 'ticker', 'watchlist', 'wlCount',
    'sName', 'sCode', 'sTag', 'sLast', 'sChg', 'sPct', 'hHigh', 'hLow', 'hVol', 'tf', 'chartBody', 'chart',
    'legend', 'tip', 'chartBadge', 'qName', 'qCode', 'qTag', 'qLast', 'qChg', 'qPct', 'qGrid', 'donut',
    'fundMain', 'fundLegend', 'nets', 'tape', 'bookBody', 'bookSym', 'tName', 'tCode', 'tFlag', 'inpPrice',
    'inpQty', 'availLine', 'estLine', 'btnSubmit', 'recTabs', 'tableWrap', 'recHint', 'posCount', 'btnFlat',
    'toast', 'mask', 'mCancel', 'mOk', 'btnPause', 'btnReset', 'btnData', 'dataMask', 'dmClose', 'liveTag', 'btnSet', 'setMask', 'setClose', 'maChips', 'hollowChips', 'crossChips', 'priceChips', 'qtyChips', 'tradeTabs'
  ].forEach(id => { els[id] = document.getElementById(id); });
}

function buildTicker() {
  els.ticker.innerHTML = TICKER_CODES.map(code => {
    const s = market.get(code);
    if (!s) return '';
    return '<div class="ix" data-code="' + esc(s.code) + '">' +
      '<div class="ix-l"><b>' + esc(s.name) + '</b><span>' + esc(s.code) + '</span></div>' +
      '<div class="ix-r"><b class="num">--</b><span class="num">--</span></div>' +
      '</div>';
  }).join('');
  els.ticker.onclick = e => {
    const card = e.target.closest('.ix');
    if (card) showLoadedSymbol(card.dataset.code);
  };
}

function buildWatchlist() {
  const all = WATCH_CODES.map(code => market.get(code)).filter(Boolean);
  const query = (document.getElementById('watchFilter')?.value || '').trim().toLowerCase();
  const list = all.filter(s => (s.code + ' ' + s.name).toLowerCase().includes(query));
  els.wlCount.textContent = CFG?.meta?.mode==='a-share-2026'?
    (query?list.length+'/'+all.length:all.length)+'只载入 · '+(CFG.meta.coverage?.total||'全')+'只全A库':
    (query ? list.length + '/' + all.length : all.length) + ' 只';
  els.watchlist.innerHTML = list.map(s =>
    '<div class="wl-row" data-code="' + esc(s.code) + '">' +
    '<div class="wl-l"><b>' + esc(s.name) + '</b><span>' + esc(s.code) + '</span></div>' +
    '<div class="wl-r"><b class="num p">--</b><span class="num pc">--</span></div>' +
    '</div>'
  ).join('');
  els.watchlist.onclick = e => {
    const row = e.target.closest('.wl-row');
    if (row) showLoadedSymbol(row.dataset.code);
  };
}

function showLoadedSymbol(code) {
  if (bridge.source === 'a-share-unified' && CFG?.meta?.mode === bridge.source && market.has(code)) {
    bridge.generation++;
    cancelMarketRead();
    bridge.marketCode = code;
    bootState.error = null;
    document.getElementById('paperDataGuide').hidden = true;
  }
  setSymbol(code);
}

function buildTimeframes() {
  const list = ['分时', '5日', '日', '周', '月', '季', '年', '1分'];
  els.tf.innerHTML = list.map(t => '<button data-tf="' + t + '">' + t + '</button>').join('');
  els.tf.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (b) setTimeframe(b.dataset.tf);
  });
}

function updateTicker() {
  $$('.ix', els.ticker).forEach(card => {
    const s = market.get(card.dataset.code);
    if (!s) return;
    const chg = s.last - s.prevClose;
    const pct = chg / s.prevClose * 100;
    const p = card.querySelector('.ix-r b');
    const q = card.querySelector('.ix-r span');
    p.textContent = fmt(s.last, s.dp);
    p.className = 'num ' + cls(chg);
    q.textContent = fmtSigned(pct, 2) + '%';
    q.className = 'num ' + cls(chg);
    card.classList.toggle('active', card.dataset.code === state.code);
  });
}

function updateWatchlist() {
  $$('.wl-row', els.watchlist).forEach(row => {
    const s = market.get(row.dataset.code);
    if (!s) return;
    const chg = s.last - s.prevClose;
    const pct = chg / s.prevClose * 100;
    const p = row.querySelector('.p');
    const q = row.querySelector('.pc');
    p.textContent = fmt(s.last, s.dp);
    p.className = 'num p ' + cls(chg);
    q.textContent = fmtSigned(pct, 2) + '%';
    q.className = 'num pc ' + cls(chg);
    row.classList.toggle('active', row.dataset.code === state.code);
  });
}

function renderHeader() {
  const s = market.get(state.code);
  const chg = s.last - s.prevClose;
  const pct = chg / s.prevClose * 100;
  els.sName.textContent = s.name;
  els.sCode.textContent = s.code;
  els.sTag.textContent = s.tag;
  els.sLast.textContent = fmt(s.last, s.dp);
  els.sLast.className = cls(chg);
  els.sChg.textContent = fmtSigned(chg, s.dp);
  els.sChg.className = cls(chg);
  els.sPct.textContent = fmtSigned(pct, 2) + '%';
  els.sPct.className = cls(chg);
  els.hHigh.textContent = fmt(s.high, s.dp);
  els.hLow.textContent = fmt(s.low, s.dp);
  els.hVol.textContent = fmtMoney(s.amount);
  els.chartBadge.textContent = state.data && state.data.mode === 'line' ? state.tf : state.tf + 'K';
  const basis=document.getElementById('chartBasis');if(basis)basis.textContent=state.data ? (state.data.adjust==='qfq'?'前复权K线':state.data.adjust==='none'?'不复权K线/分时':'行情图表') + (state.data.asOf?' · 截至 '+state.data.asOf:'') : '该周期暂无可用数据';
  if (typeof renderDataStatus === 'function') renderDataStatus();
  renderWorkspaceMode();
}

function renderQuote() {
  const s = market.get(state.code);
  const chg = s.last - s.prevClose;
  const pct = chg / s.prevClose * 100;
  els.qName.textContent = s.name;
  els.qCode.textContent = s.code;
  els.qTag.textContent = s.tag;
  els.qLast.textContent = fmt(s.last, s.dp);
  els.qLast.className = cls(chg);
  els.qChg.textContent = fmtSigned(chg, s.dp);
  els.qChg.className = cls(chg);
  els.qPct.textContent = fmtSigned(pct, 2) + '%';
  els.qPct.className = cls(chg);

  const amp = s.high == null || s.low == null ? null : (s.high - s.low) / s.prevClose * 100;
  const items = [
    ['开盘', fmt(s.open, s.dp), cls(s.open - s.prevClose)],
    ['昨收', fmt(s.prevClose, s.dp), ''],
    ['最高', fmt(s.high, s.dp), cls(s.high - s.prevClose)],
    ['最低', fmt(s.low, s.dp), cls(s.low - s.prevClose)],
    ['成交量', fmtHand(s.vol), ''],
    ['成交额', fmtMoney(s.amount), ''],
    ['振幅', fmt(amp, 2) + '%', ''],
    ['量比', fmt(s.volRatio, 2), cls(s.volRatio - 1)]
  ];
  els.qGrid.innerHTML = items.filter(it => !it[1].includes('--')).map(it =>
    '<div class="q-cell"><span>' + it[0] + '</span><b class="' + it[2] + '">' + it[1] + '</b></div>'
  ).join('');

  const f = s.flow;
  if (!f) {
    /* 数据源没提供资金流向时，只清空该卡片，不伪造数值 */
    els.donut.style.background = 'conic-gradient(#1a2331 0 100%)';
    els.fundMain.textContent = '--';
    els.fundMain.className = 'flat';
    els.fundLegend.innerHTML = '';
    els.nets.innerHTML = '<div style="color:#4b5768;font-size:10.5px;text-align:center;padding:18px 0">数据源未提供资金流向</div>';
    return;
  }
  const colors = ['#ff4d5e', '#ff9f43', '#4f9dff', '#12c98c'];
  const names = ['超大单', '大单', '中单', '小单'];
  let acc2 = 0;
  const stops = f.shares.map((v, i) => {
    const from = acc2;
    acc2 += v;
    return colors[i] + ' ' + from.toFixed(2) + '% ' + acc2.toFixed(2) + '%';
  });
  els.donut.style.background = 'conic-gradient(' + stops.join(',') + ')';
  els.fundMain.textContent = (f.main >= 0 ? '+' : '') + (f.main / 1e8).toFixed(2) + '亿';
  els.fundMain.className = cls(f.main);
  els.fundLegend.innerHTML = names.map((n, i) =>
    '<div class="fl-row"><i class="fl-dot" style="background:' + colors[i] + '"></i><span>' + n + '</span><b style="color:' + colors[i] + '">' + f.shares[i].toFixed(0) + '%</b></div>'
  ).join('');

  const rows = [
    ['净特大单', f.sup], ['净大单', f.big], ['净中单', f.mid], ['净小单', f.small]
  ];
  const maxAbs = Math.max.apply(null, rows.map(r => Math.abs(r[1]))) || 1;
  els.nets.innerHTML = rows.map(r => {
    const w = Math.abs(r[1]) / maxAbs * 50;
    const color = r[1] >= 0 ? '#ff4d5e' : '#12c98c';
    const style = r[1] >= 0
      ? 'left:50%;width:' + w.toFixed(1) + '%;background:' + color
      : 'right:50%;width:' + w.toFixed(1) + '%;background:' + color;
    return '<div class="net-row"><span class="net-label">' + r[0] + '</span>' +
      '<div class="net-track"><i class="net-fill" style="' + style + '"></i></div>' +
      '<span class="net-val ' + cls(r[1]) + '">' + (r[1] >= 0 ? '+' : '-') + Math.abs(r[1] / 1e8).toFixed(2) + '亿</span></div>';
  }).join('');
}

function renderBook() {
  const s = market.get(state.code);
  els.bookSym.textContent = s.code;
  const dp = s.dp;
  if (!s.asks.length && !s.bids.length) {
    /* 无盘口数据：只显示最新价，不生成虚假档位 */
    const chg = s.last - s.prevClose;
    els.bookBody.innerHTML =
      '<div class="b-last"><span>最新</span><b class="' + cls(chg) + '">' + fmt(s.last, dp) + '</b><span>' + fmtSigned(chg / s.prevClose * 100, 2) + '%</span></div>' +
      '<div style="color:#4b5768;font-size:10.5px;text-align:center;padding:30px 0">数据源未提供五档盘口</div>';
    return;
  }
  const maxV = Math.max.apply(null, s.asks.concat(s.bids).map(l => l.v)) || 1;
  const rows = [];
  for (let i = s.asks.length - 1; i >= 0; i--) {
    const l = s.asks[i];
    rows.push({ label: '卖' + (i + 1), p: l.p, v: l.v, side: 'up' });
  }
  rows.push({ last: true });
  for (let i = 0; i < s.bids.length; i++) {
    const l = s.bids[i];
    rows.push({ label: '买' + (i + 1), p: l.p, v: l.v, side: 'down' });
  }
  els.bookBody.innerHTML = rows.map(r => {
    if (r.last) {
      const chg = s.last - s.prevClose;
      return '<div class="b-last"><span>最新</span><b class="' + cls(chg) + '">' + fmt(s.last, dp) + '</b><span>' + fmtSigned(chg / s.prevClose * 100, 2) + '%</span></div>';
    }
    const color = r.side === 'up' ? 'rgba(255,77,94,.14)' : 'rgba(18,201,140,.13)';
    const w = (r.v / maxV * 100).toFixed(1);
    return '<div class="brow" data-p="' + r.p + '">' +
      '<i class="bbar" style="width:' + w + '%;background:' + color + '"></i>' +
      '<span class="bl">' + r.label + '</span>' +
      '<span class="bp ' + (r.p >= s.prevClose ? 'up' : 'down') + '">' + fmt(r.p, dp) + '</span>' +
      '<span class="bv">' + fmtHandShort(r.v) + '</span></div>';
  }).join('');
}

function renderTape() {
  const s = market.get(state.code);
  if (!s.tape.length) {
    els.tape.innerHTML = '<div style="color:#4b5768;font-size:10.5px;text-align:center;padding:30px 0">数据源未提供逐笔成交</div>';
    return;
  }
  els.tape.innerHTML = s.tape.map(t =>
    '<div class="tape-row"><span>' + esc(t.time) + '</span>' +
    '<span class="' + (t.dir > 0 ? 'up' : 'down') + '">' + fmt(t.price, s.dp) + '</span>' +
    '<span>' + t.lot + '</span></div>'
  ).join('');
}

function renderAccount() {
  const a = calcAccount();
  els.aTotal.textContent = fmt(a.total, 2);
  els.aCash.textContent = fmt(acc.cash, 2);
  els.aMv.textContent = fmt(a.mv, 2);
  els.aFloat.textContent = fmtSigned(a.floatPnl, 2);
  els.aFloat.className = cls(a.floatPnl);
  els.aPnl.textContent = fmtSigned(a.pct, 2) + '%';
  els.aPnl.className = cls(a.pnl);
  els.posCount.textContent = Object.keys(acc.positions).length || '';
}

function statusChip(st) {
  const color = st === '已成交' ? 'var(--down)' : st === '待成交' ? 'var(--gold)' : st === '已撤单' ? 'var(--muted)' : 'var(--up)';
  return '<span style="color:' + color + '">' + st + '</span>';
}

function emptyBox(main, sub) {
  return '<div class="empty"><b>' + esc(main) + '</b><span>' + esc(sub) + '</span></div>';
}

function renderRecords() {
  const tab = state.tab;
  const prevScroll = els.tableWrap.scrollTop;
  const orderControls=document.getElementById('orderManagement');
  orderControls.hidden=tab!=='ord'||!isReplayActive();
  document.getElementById('orderNew').disabled=!isReplayActive()||replayUI.busy;
  document.getElementById('orderShowRemoved').checked=!!replayUI.showArchivedOrders;
  renderOrderBatchControls();

  if (tab === 'pos') {
    const list = Object.keys(acc.positions).map(k => acc.positions[k]);
    if (!list.length) {
      els.tableWrap.innerHTML = emptyBox('—', '暂无持仓：观察模式不成交，历史回放可提交模拟委托');
      els.recHint.textContent = '';
      return;
    }
    let html = '<table class="tb"><thead><tr><th>标的</th><th>持仓</th><th>成本价</th><th>现价</th><th>市值</th><th>浮动盈亏</th><th>盈亏率</th><th>操作</th></tr></thead><tbody>';
    list.forEach(p => {
      const s = market.get(p.code);
      if (!s) return;
      const mv = s.last * p.qty;
      const pl = (s.last - p.cost) * p.qty;
      const plp = (s.last / p.cost - 1) * 100;
      html += '<tr>' +
        '<td><div class="t-name">' + esc(p.name) + '</div><div class="t-code">' + esc(p.code) + '</div></td>' +
        '<td class="num">' + fmt(p.qty, 0) + '</td>' +
        '<td class="num">' + fmt(p.cost, s.dp) + '</td>' +
        '<td class="num ' + cls(s.last - s.prevClose) + '">' + fmt(s.last, s.dp) + '</td>' +
        '<td class="num">' + fmt(mv, 2) + '</td>' +
        '<td class="num ' + cls(pl) + '">' + fmtSigned(pl, 2) + '</td>' +
        '<td class="num ' + cls(plp) + '">' + fmtSigned(plp, 2) + '%</td>' +
        '<td><button class="mini" data-act="sell" data-id="' + esc(p.code) + '">卖出</button></td>' +
        '</tr>';
    });
    html += '</tbody></table>';
    els.tableWrap.innerHTML = html;
    const a = calcAccount();
    els.recHint.textContent = '持仓 ' + list.length + ' 只 · 市值 ' + fmt(a.mv, 2);
  }

  if (tab === 'ord') {
    const orders=visibleReplayOrders(),archived=acc.orders.filter(o=>o.archived).length;
    if (!orders.length) {
      const filterError=orderFilterError(replayUI.orderFilter),filtered=Object.entries(replayUI.orderFilter).some(([key,value])=>value!==defaultOrderFilter()[key]&&value);
      els.tableWrap.innerHTML = emptyBox('—', acc.orders.length&&filtered?'当前筛选无匹配委托，可重置筛选':archived?'没有可见委托；勾选“显示已删除记录”可恢复查看':'暂无委托记录，点击“新建挂单”填写买卖意图');
      if(filterError)els.tableWrap.innerHTML=emptyBox('日期范围无效',filterError);
      els.recHint.textContent = archived?'已删除 '+archived+' 笔（记录保留）':'';
      return;
    }
    let html = '<table class="tb"><thead><tr><th>选择</th><th>时间</th><th>标的</th><th>方向</th><th>委托价</th><th>数量</th><th>成交价</th><th>状态</th><th>操作</th></tr></thead><tbody>';
    orders.forEach(o => {
      const s = market.get(o.code);
      const dp = s ? s.dp : 2;
      html += '<tr>' +
        '<td><input type="checkbox" data-order-select="'+esc(o.id)+'" aria-label="选择委托 '+esc(o.code)+' '+esc(o.id.slice(-8))+'"'+(replayUI.selectedOrderIds.includes(o.id)?' checked':'')+(replayUI.busy?' disabled':'')+'></td>' +
        '<td class="num">' + esc(o.time) + '</td>' +
        '<td><div class="t-name">' + esc(o.name) + '</div><div class="t-code">' + esc(o.code) + ' · '+esc({manual:'手工',strategy:'内置策略',external:'外部指令'}[replayOrderSource(o)])+'</div></td>' +
        '<td class="' + (o.side === 'buy' ? 'up' : 'down') + '">' + (o.side === 'buy' ? '买入' : '卖出') + '</td>' +
        '<td class="num">' + fmt(o.price, dp) + '</td>' +
        '<td class="num">' + fmt(o.qty, 0) + '</td>' +
        '<td class="num">' + (o.fillPrice ? fmt(o.fillPrice, dp) : '--') + '</td>' +
        '<td>' + statusChip(o.status) +(o.archived?'<small class="order-history-note">已删除 · 可恢复显示</small>':'')+(o.replacementOrderId?'<small class="order-history-note">已改单，原价量保留</small>':'')+(o.replacesOrderId?'<small class="order-history-note">由改单新建</small>':'')+ '</td>' +
        '<td><div class="order-row-actions"><button class="mini" data-act="view-order" data-id="'+esc(o.id)+'">详情</button>' + (o.archived?'<button class="mini" data-act="restore-order" data-id="'+esc(o.id)+'">恢复记录</button>':
          (o.status==='待成交'?(!o.strategyId&&!o.instructionId?'<button class="mini" data-act="amend-order" data-id="'+esc(o.id)+'">修改</button>':'')+'<button class="mini" data-act="cancel" data-id="'+esc(o.id)+'">撤单</button>':'')+
          '<button class="mini" data-act="archive-order" data-id="'+esc(o.id)+'" title="'+(o.status==='待成交'?'撤单并释放预留，再隐藏记录':'隐藏历史记录，保留账本，可恢复')+'">删除'+(o.status==='待成交'?'挂单':'记录')+'</button>')+
          '<button class="mini" data-act="copy-order" data-id="'+esc(o.id)+'">以此新建</button></div></td>' +
        '</tr>';
    });
    html += '</tbody></table>';
    els.tableWrap.innerHTML = html;
    els.recHint.textContent = '显示 '+orders.length+' / '+acc.orders.length+' 笔 · 已删除 '+archived+' 笔';
  }

  if (tab === 'trade') {
    if (!acc.trades.length) {
      els.tableWrap.innerHTML = emptyBox('—', '暂无成交记录');
      els.recHint.textContent = '';
      return;
    }
    let html = '<table class="tb"><thead><tr><th>时间</th><th>标的</th><th>方向</th><th>成交价</th><th>数量</th><th>成交额</th><th>费用</th></tr></thead><tbody>';
    acc.trades.forEach(t => {
      const s = market.get(t.code);
      const dp = s ? s.dp : 2;
      html += '<tr data-trade-id="'+esc(t.id)+'">' +
        '<td class="num">' + esc(t.time) + '</td>' +
        '<td><button class="tp-link" data-act="locate-trade" data-id="'+esc(t.id)+'" title="定位日K成交点">' + esc(t.name) + '</button><div class="t-code">' + esc(t.code) + '</div></td>' +
        '<td class="' + (t.side === 'buy' ? 'up' : 'down') + '">' + (t.side === 'buy' ? '买入' : '卖出') + '</td>' +
        '<td class="num">' + fmt(t.price, dp) + '</td>' +
        '<td class="num">' + fmt(t.qty, 0) + '</td>' +
        '<td class="num">' + fmt(t.amount, 2) + '</td>' +
        '<td class="num">' + fmt(t.fee, 2) + '</td>' +
        '</tr>';
    });
    html += '</tbody></table>';
    els.tableWrap.innerHTML = html;
    els.recHint.textContent = '共 ' + acc.trades.length + ' 笔成交';
  }

  if (tab === 'flow') {
    if (!acc.flows.length) {
      els.tableWrap.innerHTML = emptyBox('—', '暂无资金流水');
      els.recHint.textContent = '';
      return;
    }
    let html = '<table class="tb"><thead><tr><th>时间</th><th>类型</th><th>发生金额</th><th>资金余额</th><th>备注</th></tr></thead><tbody>';
    acc.flows.forEach(f => {
      html += '<tr>' +
        '<td class="num">' + esc(f.time) + '</td>' +
        '<td class="left">' + esc(f.type) + '</td>' +
        '<td class="num ' + cls(f.amount) + '">' + fmtSigned(f.amount, 2) + '</td>' +
        '<td class="num">' + fmt(f.balance, 2) + '</td>' +
        '<td class="left" style="font-size:10px;color:#7d8a9c">' + esc(f.note) + '</td>' +
        '</tr>';
    });
    html += '</tbody></table>';
    els.tableWrap.innerHTML = html;
    els.recHint.textContent = '现金余额（含预留） ' + fmt(acc.cash, 2);
  }

  if (tab === 'asset') {
    const a = calcAccount();
    const posList = Object.keys(acc.positions).map(k => acc.positions[k]);
    const total = a.total || 1;
    let bar = '<i style="width:' + (acc.cash / total * 100).toFixed(2) + '%;background:#4f9dff"></i>';
    let legend = '<span><i style="background:#4f9dff"></i>现金 ' + fmt(acc.cash / total * 100, 1) + '%</span>';
    const palette = ['#ff4d5e', '#e3b25c', '#12c98c', '#b48bff', '#4dd0e1', '#ff9f43'];
    posList.forEach((p, i) => {
      const s = market.get(p.code);
      if (!s) return;
      const w = s.last * p.qty / total * 100;
      bar += '<i style="width:' + w.toFixed(2) + '%;background:' + palette[i % palette.length] + '"></i>';
      legend += '<span><i style="background:' + palette[i % palette.length] + '"></i>' + esc(p.name) + ' ' + fmt(w, 1) + '%</span>';
    });
    els.tableWrap.innerHTML =
      '<div class="asset">' +
        '<div class="asset-cards">' +
          '<div class="ac"><label>总资产</label><b>¥' + fmt(a.total, 2) + '</b><span>初始 ¥' + fmt(acc.init, 2) + '</span></div>' +
          '<div class="ac"><label>现金余额（含预留）</label><b>¥' + fmt(acc.cash, 2) + '</b><span>占比 ' + fmt(acc.cash / total * 100, 1) + '%</span></div>' +
          '<div class="ac"><label>持仓市值</label><b>¥' + fmt(a.mv, 2) + '</b><span>占比 ' + fmt(a.mv / total * 100, 1) + '%</span></div>' +
          '<div class="ac"><label>累计收益</label><b class="' + cls(a.pnl) + '">' + fmtSigned(a.pct, 2) + '%</b><span class="' + cls(a.pnl) + '">' + fmtSigned(a.pnl, 2) + '</span></div>' +
        '</div>' +
        '<div class="alloc"><div class="alloc-h"><span>资产构成</span><span>共 ' + posList.length + ' 只持仓</span></div>' +
          '<div class="alloc-bar">' + bar + '</div>' +
          '<div class="alloc-legend">' + legend + '</div></div>' +
      '</div>';
    els.recHint.textContent = '浮盈 ' + fmtSigned(a.floatPnl, 2) + ' · 今日 ' + fmtSigned(a.dayPnl, 2);
  }

  els.tableWrap.scrollTop = prevScroll;
}

function updateEstimate() {
  const s = market.get(state.code);
  if (!s) return;
  const price = state.mkt ? s.last : (parseFloat($('#inpPrice').value) || s.last);
  const qty = parseInt($('#inpQty').value, 10) || 0;
  const amount = price * qty;
  const fee = calcFee(state.side, amount);
  els.estLine.innerHTML = '预估 <b>¥' + fmt(amount, 2) + '</b> · 费用 <b>¥' + fmt(fee, 2) + '</b>';
  const pos = acc.positions[s.code];
  if(isReplayActive()) {
    const view=replayUI.current,p=replayPosition(view,s.code);
    els.availLine.textContent=state.side==='buy'?'账户可用 ¥'+fmt(view.availableCash)+' · 已预留 ¥'+fmt(view.reservedCash):'该股次日可委托 '+p.nextDayOrderable+'股 · 当日可卖 '+p.availableToday+'股';
    return;
  }
  if (state.side === 'buy') {
    els.availLine.innerHTML = '可买 <b>' + fmt(Math.floor(acc.cash / (price * 100)) * 100, 0) + '</b> 股 · 可用 <b>¥' + fmt(acc.cash, 2) + '</b>';
  } else {
    els.availLine.innerHTML = '可卖 <b>' + fmt(pos ? pos.qty : 0, 0) + '</b> 股 · 持仓 <b>' + fmt(pos ? pos.qty : 0, 0) + '</b>';
  }
}

function renderTradePanel() {
  const s = market.get(state.code);
  els.tName.textContent = s.name;
  els.tCode.textContent = s.code;
  els.tFlag.textContent = '观察模式';
  els.tFlag.className = 'tag' + (s.isIndex ? ' no' : '');
  els.btnSubmit.disabled = true;
  els.btnFlat.disabled = true;
  els.btnSubmit.className = 'submit ' + state.side;
  els.btnSubmit.textContent = '历史回放可模拟成交';
  els.inpPrice.step = s.tick;
  if (!els.inpPrice.value || Number(els.inpPrice.value) <= 0) {
    els.inpPrice.value = s.last.toFixed(s.dp);
  }
  updateEstimate();
  if(typeof renderReplayControls === 'function')renderReplayControls();
}

function setSide(side) {
  state.side = side;
  $$('#tradeTabs button').forEach(b => b.classList.toggle('on', b.dataset.side === side));
  const s = market.get(state.code);
  els.btnSubmit.className = 'submit ' + side;
  els.btnSubmit.textContent = '历史回放可模拟成交';
  els.btnSubmit.disabled = true;
  updateEstimate();
  if(typeof renderReplayControls === 'function')renderReplayControls();
}

function updateLegend() {
  const d = state.data;
  if (!d) { els.legend.textContent = '该来源未提供此周期数据'; return; }
  if (d.mode === 'line') {
    const pts = d.points;
    const i = state.hover != null ? clamp(state.hover, 0, pts.length - 1) : pts.length - 1;
    const s = market.get(state.code);
    const pct = (pts[i].p / d.prevClose - 1) * 100;
    els.legend.innerHTML =
      '<span style="color:#244b6b">最新 ' + fmt(pts[i].p, s.dp) + '</span>' +
      '<span style="color:#99711d">样本均价 ' + fmt(pts[i].avg, s.dp) + '</span>' +
      '<span class="' + cls(pct) + '">' + fmtSigned(pct, 2) + '%</span>' +
      '<span style="color:#4b5768">' + (state.tf === '5日' ? '5日分时' : '分时') + '</span>';
    return;
  }
  const minute = d.tf === '1分';
  const i = clamp(state.hover ?? (minute ? state.view.end : null) ?? d.bars.length - 1, 0, d.bars.length - 1);
  if (minute && !state.ui.minuteMA) {
    const bar = d.bars[i], dp = market.get(state.code).dp;
    els.legend.innerHTML = '<span>' + esc(bar.label.slice(-5)) + '</span>' +
      [['开','o'], ['高','h'], ['低','l'], ['收','c']].map(([name, key]) =>
        '<span>' + name + ' <b>' + fmt(bar[key], dp) + '</b></span>').join('');
    return;
  }
  let html = [5, 10, 20, 30, 60].filter(n => state.ui.ma[n]).map(n => {
    const v = d.ma[n][i];
    return '<span style="color:' + MA_COLORS[n] + '">MA' + n + ' ' + (v == null ? '--' : fmt(v, minute ? 3 : 2)) + '</span>';
  }).join('');
  if (state.ind === 'BOLL') {
    html += '<span style="color:#ff9f43">UP ' + fmt(d.boll.up[i], 2) + '</span>';
  }
  els.legend.innerHTML = html;
}

/* 图表偏好：独立存储，与行情数据、账户账本互不影响 */
function loadUI() {
  try {
    const raw = localStorage.getItem(UI_KEY);
    if (!raw) return;
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object') return;
    if (typeof o.hollow === 'boolean') state.ui.hollow = o.hollow;
    if (typeof o.crosshair === 'boolean') state.ui.crosshair = o.crosshair;
    if (typeof o.minuteMA === 'boolean') state.ui.minuteMA = o.minuteMA;
    if (o.ma && typeof o.ma === 'object') {
      [5, 10, 20, 30, 60].forEach(n => { if (typeof o.ma[n] === 'boolean') state.ui.ma[n] = o.ma[n]; });
    }
  } catch (e) { /* 本地偏好损坏时用默认值 */ }
}
function saveUI() {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({ hollow: state.ui.hollow, crosshair: state.ui.crosshair, ma: state.ui.ma, minuteMA: state.ui.minuteMA }));
  } catch (e) { /* 隐私模式下忽略 */ }
}
function renderSetUI() {
  if (!els.maChips) return;
  $$('#maChips button').forEach(b => b.classList.toggle('on', !!state.ui.ma[b.dataset.ma]));
  $$('#hollowChips button').forEach(b => b.classList.toggle('on', (b.dataset.hollow === '1') === state.ui.hollow));
  $$('#crossChips button').forEach(b => b.classList.toggle('on', (b.dataset.cross === '1') === state.ui.crosshair));
}

function renderAll() {  updateTicker();
  updateWatchlist();
  renderHeader();
  renderQuote();
  renderBook();
  renderTape();
  renderAccount();
  renderTradePanel();
  if (state.tab === 'pos' || state.tab === 'asset' || state.tab === 'ord') renderRecords();
  updateLegend();
  scheduleDraw();
}
