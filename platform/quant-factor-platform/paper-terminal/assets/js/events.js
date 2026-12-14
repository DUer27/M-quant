/* =========================================================
   8. 交互
   ========================================================= */
function resetChartView(minuteRange = 'recent') {
  state.view.count = COUNTS[state.tf] || 100;
  state.view.end = null;
  state.view.minuteRange = minuteRange;
  state.hover = null;
  $('#tip').style.display = 'none';
}

function setSymbol(code) {
  if (!market.has(code)) return;
  state.code = code;
  const supported=availableTimeframes(market.get(code));
  if(supported.length && !supported.includes(state.tf))state.tf=supported.includes('日')?'日':supported.includes('1分')?'1分':supported[0];
  els.inpPrice.value = market.get(code).last.toFixed(market.get(code).dp);
  resetChartView();
  state.mkt = false;
  buildChartData();
  renderHeader();
  renderQuote();
  renderBook();
  renderTape();
  renderTradePanel();
  updateWatchlist();
  updateTicker();
  updateLegend();
  draw();
}

function setTimeframe(tf) {
  state.tf = tf;
  resetChartView();
  $$('#tf button').forEach(b => b.classList.toggle('on', b.dataset.tf === tf));
  buildChartData();
  renderHeader();
  updateLegend();
  draw();
}

function setTab(tab) {
  state.tab = tab;
  $$('#recTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  renderRecords();
}

function bindEvents() {
  bindIntradayDialog();
  /* 周期 */
  $$('#tf button').forEach(b => b.classList.toggle('on', b.dataset.tf === state.tf));

  /* 买卖切换 */
  $$('#tradeTabs button').forEach(b => b.addEventListener('click', () => setSide(b.dataset.side)));

  /* 价格步进 */
  $$('[data-step]').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = market.get(state.code);
      const dir = +btn.dataset.dir;
      if (btn.dataset.step === 'price') {
        const base = state.mkt ? s.last : (parseFloat(els.inpPrice.value) || s.last);
        const next = Math.max(s.tick, +(base + dir * 0.01).toFixed(s.dp));
        els.inpPrice.value = next.toFixed(s.dp);
        state.mkt = false;
        $$('#priceChips button').forEach(b => b.classList.remove('on'));
      } else {
        const v = (parseInt(els.inpQty.value, 10) || 0) + dir * 100;
        els.inpQty.value = Math.max(100, v);
      }
      updateEstimate();
    });
  });

  /* 价格快捷 */
  els.priceChips.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    const s = market.get(state.code);
    $$('#priceChips button').forEach(x => x.classList.remove('on'));
    b.classList.add('on');
    if (b.dataset.p === 'market') {
      state.mkt = true;
      els.inpPrice.value = s.last.toFixed(s.dp);
    } else if (b.dataset.p === 'last') {
      state.mkt = false;
      els.inpPrice.value = s.last.toFixed(s.dp);
    } else if (b.dataset.p === 'ask') {
      state.mkt = false;
      els.inpPrice.value = (s.asks[0] ? s.asks[0].p : s.last).toFixed(s.dp);
    } else {
      state.mkt = false;
      els.inpPrice.value = (s.bids[0] ? s.bids[0].p : s.last).toFixed(s.dp);
    }
    updateEstimate();
  });

  /* 数量快捷 */
  els.qtyChips.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    const s = market.get(state.code);
    const ratio = parseFloat(b.dataset.q);
    const price = state.mkt ? s.last : (parseFloat(els.inpPrice.value) || s.last);
    let raw;
    if (state.side === 'buy') {
      const budget=(isReplayActive()?replayUI.current.availableCash:acc.cash)*ratio;
      raw=budget/(price*100);
      if(isReplayActive())while(raw>=1&&Math.floor(raw)*100*price+calcFee('buy',Math.floor(raw)*100*price)>budget)raw=Math.floor(raw)-1;
    }else raw = (isReplayActive()?replayPosition(replayUI.current,s.code).nextDayOrderable:((acc.positions[s.code] || {}).qty || 0))*ratio/100;
    let qty = Math.floor(raw) * 100;
    if (qty < 100) qty = 100;
    els.inpQty.value = qty;
    updateEstimate();
  });

  els.inpPrice.addEventListener('input', () => { state.mkt = false; updateEstimate(); });
  els.inpQty.addEventListener('input', updateEstimate);
  els.inpPrice.addEventListener('keydown', e => { if (e.key === 'Enter') submitOrder(); });
  els.inpQty.addEventListener('keydown', e => { if (e.key === 'Enter') submitOrder(); });

  /* 下单 */
  els.btnSubmit.addEventListener('click', submitOrder);
  document.getElementById('latestChart').addEventListener('click',()=>{
    state.view.end = null;
    state.hover = null;
    updateLegend();
    draw();
  });
  for (const [id, range] of [['minuteRecent','recent'], ['minuteSession','session']]) {
    document.getElementById(id).addEventListener('click', () => {
      resetChartView(range);
      updateLegend();
      draw();
    });
  }
  $('#minuteMA').addEventListener('click', () => {
    if (!Object.values(state.ui.ma).some(Boolean)) {
      toast('请先在图表设置中选择均线周期');
      return;
    }
    state.ui.minuteMA = !state.ui.minuteMA;
    saveUI();
    updateLegend();
    draw();
  });

  /* 记录 tabs */
  els.recTabs.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (b) setTab(b.dataset.tab);
  });

  /* 表格操作 */
  els.tableWrap.addEventListener('click', e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'cancel') cancelOrder(b.dataset.id);
    if (b.dataset.act === 'locate-trade') locateNativeTradeById(b.dataset.id);
    if (b.dataset.act === 'sell') quickSell(b.dataset.id);
    if (b.dataset.act === 'amend-order') editReplayOrder(b.dataset.id);
    if (b.dataset.act === 'copy-order') newReplayOrderDraft(b.dataset.id);
    if (b.dataset.act === 'view-order') viewReplayOrderDetail(b.dataset.id);
    if (b.dataset.act === 'archive-order'||b.dataset.act === 'restore-order') manageReplayOrderRecord(b.dataset.act,b.dataset.id);
  });

  /* 盘口点击带价 */
  els.bookBody.addEventListener('click', e => {
    const row = e.target.closest('.brow');
    if (!row) return;
    const s = market.get(state.code);
    els.inpPrice.value = parseFloat(row.dataset.p).toFixed(s.dp);
    state.mkt = false;
    $$('#priceChips button').forEach(x => x.classList.remove('on'));
    updateEstimate();
  });

  /* 指标切换 */
  $$('.ind-tab').forEach(el => {
    if (el.classList.contains('off')) return;
    el.addEventListener('click', () => {
      const ind = el.dataset.ind;
      if (state.data && state.data.mode === 'line') { toast('分时视图下不支持该指标'); return; }
      if (ind === 'BOLL') {
        const on = state.ind === 'BOLL';
        state.ind = on ? 'MACD' : 'BOLL';
        $$('.ind-tab').forEach(x => x.classList.toggle('on', x.dataset.ind === state.ind || (state.ind === 'BOLL' && x.dataset.ind === 'BOLL')));
      } else {
        state.ind = ind;
        $$('.ind-tab').forEach(x => x.classList.toggle('on', x.dataset.ind === ind));
      }
      updateLegend();
      draw();
    });
  });

  /* 重新载入数据（数据与代码分离，换数据源不需要改代码） */
  els.btnPause.addEventListener('click', () => showLoader(''));
  els.btnSet.addEventListener('click', () => { renderSetUI(); els.setMask.classList.add('show'); });
  els.setClose.addEventListener('click', () => els.setMask.classList.remove('show'));
  els.setMask.addEventListener('click', e => { if (e.target === els.setMask) els.setMask.classList.remove('show'); });
  els.maChips.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    state.ui.ma[b.dataset.ma] = !state.ui.ma[b.dataset.ma];
    if (state.tf === '1分' || !Object.values(state.ui.ma).some(Boolean)) {
      state.ui.minuteMA = Object.values(state.ui.ma).some(Boolean);
    }
    renderSetUI(); saveUI(); updateLegend(); draw();
  });
  els.hollowChips.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    state.ui.hollow = b.dataset.hollow === '1';
    renderSetUI(); saveUI(); draw();
  });
  els.crossChips.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    state.ui.crosshair = b.dataset.cross === '1';
    state.hover = null;
    renderSetUI(); saveUI(); updateLegend(); draw();
  });
  els.btnData.addEventListener('click', () => els.dataMask.classList.add('show'));
  els.dmClose.addEventListener('click', () => els.dataMask.classList.remove('show'));
  els.dataMask.addEventListener('click', e => { if (e.target === els.dataMask) els.dataMask.classList.remove('show'); });
  els.btnReset.addEventListener('click', () => { if(typeof replayUI !== 'undefined' && replayUI.active){toast('新建历史回放可使用新账户，旧记录保留');return;}els.mask.classList.add('show'); });
  els.mCancel.addEventListener('click', () => els.mask.classList.remove('show'));
  els.mOk.addEventListener('click', () => {
    if(typeof replayUI !== 'undefined' && replayUI.active){els.mask.classList.remove('show');toast('历史回放请用新建账户');return;}
    els.mask.classList.remove('show');
    acc.cash = acc.init;
    acc.positions = {};
    acc.orders = [];
    acc.trades = [];
    acc.flows = [];
    state.tab = 'pos';
    $$('#recTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === 'pos'));
    saveAcc();
    renderAll();
    renderRecords();
    toast('独立观察账户已重置');
  });

  /* 一键平仓 */
  els.btnFlat.addEventListener('click', flatAll);

  /* 图表鼠标 */
  canvas.addEventListener('click', onChartIntradayClick);
  canvas.addEventListener('mousemove', onChartMove);
  canvas.addEventListener('mouseleave', () => {
    state.hover = null;
    $('#tip').style.display = 'none';
    updateLegend();
    draw();
  });
  canvas.addEventListener('mousedown', e => {
    if (!state.geom || state.data.mode !== 'candle') return;
    state.dragging = { x: e.clientX, end: state.geom.end };
    state.dragMoved = false;
    canvas.classList.add('dragging');
  });
  window.addEventListener('mousemove', e => {
    if (!state.dragging || !state.geom) return;
    const dx = e.clientX - state.dragging.x;
    if (Math.abs(dx) > 2) state.dragMoved = true;
    const shift = Math.round(-dx / state.geom.step);
    const total = state.data.bars.length;
    const count = state.geom.count;
    let end = state.dragging.end + shift;
    end = clamp(end, count - 1, total - 1);
    if (end !== state.geom.end) {
      if (state.tf === '1分') {
        state.view.minuteRange = null;
        state.view.count = count;
        state.hover = null;
      }
      state.view.end = end === total - 1 ? null : end;
      updateLegend();
      draw();
    }
  });
  window.addEventListener('mouseup', () => {
    state.dragging = null;
    canvas.classList.remove('dragging');
  });
  canvas.addEventListener('dblclick', () => {
    resetChartView();
    updateLegend();
    draw();
  });
  canvas.addEventListener('wheel', e => {
    if (!state.data || state.data.mode !== 'candle'||!state.geom||!Number.isFinite(e.deltaY)||e.deltaY===0) return;
    const g=state.geom,r=canvas.getBoundingClientRect(),mx=e.clientX-r.left,my=e.clientY-r.top;
    if(mx<g.dataL||mx>g.plotR||my<g.priceTop||my>CH)return;
    e.preventDefault();
    const dir = e.deltaY > 0 ? 1 : -1;
    const total = state.data.bars.length;
    const cur = state.geom ? state.geom.count : state.view.count;
    let next = Math.round(cur * (dir > 0 ? 1.12 : 0.89));
    next = clamp(next, candleMinCount(g.plotW,total), total);
    if(next===cur)return;
    // Preserve the fractional time position under the cursor; only dataset edges clamp it.
    const anchor=g.start+(mx-g.dataL)/g.step-.5,step=Math.min(24,g.plotW/next),left=g.plotR-step*next;
    const start=clamp(Math.round(anchor+.5-(mx-left)/step),0,total-next);
    state.view.count = next;
    if (state.tf === '1分') state.view.minuteRange = null;
    state.view.end = start+next === total ? null : start+next-1;
    state.hover=clamp(Math.round(anchor),start,start+next-1);
    draw();
    updateLegend();
    showTip(e,state.hover,my);
  }, { passive: false });

  /* 自适应 */
  if (window.ResizeObserver) {
    new ResizeObserver(() => { measure(); draw(); }).observe($('#chartBody'));
  } else {
    window.addEventListener('resize', () => { measure(); draw(); });
  }
}

function onChartMove(e) {
  const d = state.data;
  const g = state.geom;
  if (!d || !g) return;
  const r = canvas.getBoundingClientRect();
  const mx = e.clientX - r.left;
  const my = e.clientY - r.top;

  if (state.dragging) {
    $('#tip').style.display = 'none';
    return;
  }

  let idx;
  if (d.mode === 'line') {
    const n = d.points.length;
    idx = clamp(Math.round((mx - g.plotL) / g.plotW * (n - 1)), 0, n - 1);
  } else {
    if (mx < g.dataL || mx > g.plotR) {
      state.hover = null;
      $('#tip').style.display = 'none';
      updateLegend();
      draw();
      return;
    }
    idx = clamp(g.start + Math.floor((mx - g.dataL) / g.step), g.start, g.end);
  }

  state.hover = idx;
  draw();
  updateLegend();
  showTip(e, idx, my);
}

function showTip(e, idx, my) {
  const d = state.data;
  const s = market.get(state.code);
  const tip = $('#tip');
  const body = $('#chartBody').getBoundingClientRect();
  let html = '';

  if (d.mode === 'line') {
    const p = d.points[idx];
    const pct = (p.p / d.prevClose - 1) * 100;
    const time = esc(dateWithWeekday(p.label));
    html = '<div class="th">' + time + '</div>' +
      '<div class="tr"><span>价格</span><b class="' + cls(p.p - d.prevClose) + '">' + fmt(p.p, s.dp) + '</b></div>' +
      '<div class="tr"><span>涨幅</span><b class="' + cls(pct) + '">' + fmtSigned(pct, 2) + '%</b></div>' +
      '<div class="tr"><span>样本均价</span><b>' + fmt(p.avg, s.dp) + '</b></div>' +
      '<div class="tr"><span>分钟成交量</span><b>' + fmtHand(p.v) + '</b></div>'+tradingExtraTip(p,{minute:true});
  } else {
    const b = d.bars[idx];
    const prev = d.bars[idx - 1];
    const reference=b.referenceClose??prev?.c;
    const chg = b.changeAmount??(reference>0?b.c-reference:null);
    const pct = b.changePct??(reference>0?chg/reference*100:null);
    const amplitude=b.amplitudePct??(reference>0?(b.h-b.l)/reference*100:null);
    const label = b.label?dateWithWeekday(b.label):dateWithWeekday(dayKey(b.date))+(b.endDate&&dayKey(b.endDate)!==dayKey(b.date)?' — '+dateWithWeekday(dayKey(b.endDate)):'');
    html = '<div class="th">' + esc(label) + '　' + esc(state.tf) + 'K</div>' +
      '<div class="tr"><span>开盘</span><b class="' + cls(prev?b.o - prev.c:0) + '">' + fmt(b.o, s.dp) + '</b></div>' +
      '<div class="tr"><span>最高</span><b class="up">' + fmt(b.h, s.dp) + '</b></div>' +
      '<div class="tr"><span>最低</span><b class="down">' + fmt(b.l, s.dp) + '</b></div>' +
      '<div class="tr"><span>收盘</span><b class="' + cls(chg) + '">' + fmt(b.c, s.dp) + '</b></div>' +
      '<div class="tr"><span>涨跌</span><b class="' + cls(chg) + '">' + (chg!=null&&pct!=null?fmtSigned(chg, s.dp) + ' / ' + fmtSigned(pct, 2) + '%':'--（缺前收）') + '</b></div>' +
      '<div class="tr"><span>振幅</span><b>'+(amplitude!=null?fmt(amplitude,2)+'%':'--（缺前收）')+'</b></div>'+
      '<div class="tr"><span>成交量</span><b>' + fmtHand(b.v) + '</b></div>'+tradingExtraTip(b,{aggregate:!['日','1分'].includes(state.tf),minute:state.tf==='1分'});
  }

  tip.innerHTML = html;
  tip.style.display = 'block';
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let x = e.clientX - body.left + 16;
  let y = e.clientY - body.top + 14;
  if (x + tw > body.width - 8) x = e.clientX - body.left - tw - 14;
  if (y + th > body.height - 8) y = Math.max(6, body.height - th - 8);
  tip.style.left = Math.max(6,x) + 'px';
  tip.style.top = y + 'px';
}
function tradingExtraTip(row,{aggregate=false,minute=false}={}) {
  const item=(label,value)=>'<div class="tr"><span>'+label+'</span><b>'+value+'</b></div>';
  const status=row.afterHoursStatus,unverified=row.afterHoursReason==='实施范围待核实',unavailable=status==='not_applicable'?'不适用':status==='pending'?(unverified?'未提供（适用性待核实）':'未提供（待补采）'):'未提供';
  const labels={not_applicable:'不适用',zero:'真实0',reported:'已取得',pending:unverified?'适用性待核实':'待补采'};
  return item(minute?'分钟成交额':'成交额',row.amount==null?'未提供':fmtMoney(row.amount)+'元')+
    item(aggregate?'累计换手率':'换手率',row.turnoverRate==null?'未提供':fmt(row.turnoverRate,2)+'%')+
    item('盘后量',row.afterHoursVolume==null?unavailable:fmt(row.afterHoursVolume,Number.isInteger(row.afterHoursVolume)?0:2)+'手')+
    item('盘后额',row.afterHoursAmount==null?unavailable:fmtMoney(row.afterHoursAmount)+'元')+
    (status?item('盘后状态',labels[status]+(row.afterHoursCounts?.pending>(row.afterHoursCounts?.unverified||0)?' · 缺'+(row.afterHoursCounts.pending-(row.afterHoursCounts.unverified||0))+'个交易日':'')+(row.afterHoursReason?' · '+esc(row.afterHoursReason):'')):'')+
    '<div class="tip-note">量额对应所选'+(minute?'分钟':aggregate?'区间':'交易日')+'；未提供不等于0'+(aggregate?'，换手率为逐日累加':'')+'。'+(!minute&&CFG?.meta?.mode==='a-share-unified'?'涨跌与振幅按不复权前收计算。':'')+(!minute&&row.afterHoursAmount!=null?'盘后为固定价格交易的独立统计，不重复计入日成交总量。':'')+'</div>';
}
