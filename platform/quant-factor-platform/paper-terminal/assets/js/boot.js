/* =========================================================
   9. 启动与数据装载
   ---------------------------------------------------------
   · 页面启动时先渲染空壳，数据到位后才初始化交易与图表；
   · 数据来源：window.SIMUTRADE_DATA > ?data=URL > 本地文件；
   · 装载失败只在载入层提示，不会污染账户与页面状态。
   ========================================================= */

const bootState = { started: false };

function updateClock() {
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false }).format(new Date()).split(' ');
  els.clock.textContent = parts[1]; els.clockDate.textContent = parts[0] + ' 北京时间';
  if (bootState.started) renderDataStatus();
}

/* ---------------- 载入层 ---------------- */

function showLoader(msg) {
  const box = document.getElementById('loader');
  if (!box) return;
  box.classList.add('show');
  document.getElementById('ldMsg').textContent = msg || '';
}

function hideLoader() {
  const box = document.getElementById('loader');
  if (box) box.classList.remove('show');
}

function setLoaderError(errors) {
  const el = document.getElementById('ldErr');
  if (!el) return;
  const list = Array.isArray(errors) ? errors : (errors ? [errors] : []);
  el.textContent = list.join('；');
  el.style.display = list.length ? 'block' : 'none';
}

/* ---------------- 数据装载 ---------------- */

function importFile(file) {
  if (!file) return;
  if (!/\.json$/i.test(file.name) && file.type !== 'application/json') {
    setLoaderError(['请选择 .json 文件']);
    return;
  }
  if (file.size > 30 * 1024 * 1024) {
    setLoaderError(['文件超过 30MB，请先在数据平台侧裁剪']);
    return;
  }
  if(typeof replayUI !== 'undefined') { replayUI.active=false;replayUI.error=null;if(bootState.started)loadAcc(); }
  bridge.source = 'import'; bridge.generation++; document.getElementById('marketSource').value = 'import';
  cancelMarketRead();
  syncDailyPicker();
  const generation = bridge.generation;
  setLoaderError([]);
  showLoader('正在解析 ' + file.name + ' …');
  loadFeedFromFile(file).then(res => {
    if (generation !== bridge.generation) return;
    if (!res.ok) { setLoaderError(res.errors); return; }
    start(res.data, '本地文件 ' + file.name);
  });
}

/**
 * 装载数据并启动终端（可重复调用，用于切换数据源）。
 * @param {object} raw 数据包
 * @param {string} label 数据源描述，显示在状态栏
 */
function start(raw, label) {
  const previousMode = CFG?.meta?.mode;
  const priorCandles=state.data?.mode==='candle'?state.data.bars.length:0;
  const followedLast=priorCandles>0&&(state.view.end==null||state.view.end>=priorCandles-1);
  const res = applyFeed(raw);
  if (!res.ok) {
    if (!bootState.started) showLoader();
    setLoaderError(res.errors); reportFeedError(res.errors.join('；')); return false;
  }
  hideLoader(); setLoaderError([]); bootState.error = null;
  document.getElementById('paperDataGuide').hidden = true;
  const firstStart = !bootState.started;
  if (firstStart) {
    bootState.started = true; loadAcc(); buildTimeframes(); bindEvents(); measure();
  }
  buildTicker(); buildWatchlist();
  document.getElementById('sbSource').textContent = '数据源：' + (label || CFG.meta?.source || '导入数据');
  document.getElementById('sbIso').textContent = typeof replayUI !== 'undefined' && replayUI.active ? '历史回放模拟 · 独立账户' : '行情观察 · 实时撮合未开放';
  const current = state.code;
  if (firstStart || !market.has(current)) {
    state.tf = CFG.meta?.defaultTimeframe || (CFG.meta?.mode === 'network' ? '1分' : '日');
    setSymbol(market.has(CFG.defaultSymbol) ? CFG.defaultSymbol : market.keys().next().value);
    setTimeframe(state.tf);
  } else {
    state.hover = null;
    if (previousMode !== CFG.meta?.mode) {
      state.view.end = null;
      if(CFG.meta?.defaultTimeframe)state.tf=CFG.meta.defaultTimeframe;
      buildChartData();
      if (!state.data) state.tf = CFG.meta?.defaultTimeframe || (CFG.meta?.mode === 'network' ? '1分' : '日');
      setTimeframe(state.tf);
    } else {buildChartData();if(String(CFG.meta?.mode).startsWith('replay-')&&followedLast&&state.data?.mode==='candle'&&state.data.bars.length>priorCandles)state.view.end=null;}
  }
  renderAll(); renderRecords(); refreshIntradayDialog(); return true;
}

// Poll saved results only: does not enable collection, request vendor data or change a ledger.
const bridge = { source: 'sina', pending: null, generation: 0, marketCode: null };
let sourceRefreshControl=null;
const isFullMarketSource = source => ['a-share-daily','a-share-2026','a-share-unified'].includes(source);
function retainUnifiedSymbols(feed){
  if(feed.meta?.mode!=='a-share-unified'||CFG?.meta?.mode!=='a-share-unified'||feed.meta.poolVersion!==CFG.meta.poolVersion||feed.meta.publication?.runId!==CFG.meta.publication?.runId)return feed;
  const stocks=new Map(CFG.symbols.map(s=>[s.code,s]));
  for(const symbol of feed.symbols)stocks.set(symbol.code,symbol);
  // Keep a small working list for portfolio selection, while loading charts on demand.
  while(stocks.size>100){const removable=[...stocks.keys()].find(code=>code!==feed.defaultSymbol&&code!==state.code&&!(typeof replayUI!=='undefined'&&replayUI.portfolioSelection.includes(code)));if(!removable)break;stocks.delete(removable);}
  const symbols=[...stocks.values()];
  return {...feed,meta:{...feed.meta,available:symbols.length},symbols,watchlist:symbols.map(s=>s.code)};
}
function selectedSourceLabel() {
  return document.getElementById('marketSource').selectedOptions?.[0]?.textContent ||
    (bridge.source === 'a-share-unified' ? '全A合并行情' : bridge.source);
}
function previousFeedNotice() {
  if (!bootState.started) return '';
  return '。图表仍显示「' + (CFG?.meta?.source || '上次来源') + '」' + (state.code || '') + ' 的上次成功数据';
}
function reportFeedError(message) {
  message=String(message).replace(/^读取失败：/,'').replace(/[。；]+$/,'');
  bootState.error = message;
  refreshIntradayDialog({error:message});
  const el = document.getElementById('feedStatus');
  el.textContent = '读取失败：' + message + previousFeedNotice() + '。';
  el.classList.add('error');
  const guide = document.getElementById('paperDataGuide');
  guide.hidden = paperAuth.required || ['replay','import'].includes(bridge.source);
  if (!guide.hidden) {
    document.getElementById('paperReadTitle').textContent = selectedSourceLabel() + ' 本次未载入';
    document.getElementById('paperReadHint').textContent = isFullMarketSource(bridge.source)
      ? '可重试读取已保存的历史，或从全A股票库选择其他股票。重试不会启动采集。'
      : '可重试读取已保存的行情，或切换其他来源。';
  }
  if(!bootState.started)hideLoader();
}
function afterHoursCoverageText(coverage){
  if(coverage.notApplicable==null)return coverage.known+'/'+coverage.total+'根';
  return '已取得'+coverage.known+'/'+coverage.applicable+'个适用日 · 不适用'+coverage.notApplicable+'日 · 待补采'+(coverage.pending-(coverage.unverified||0))+'日'+(coverage.unverified?' · 适用性待核实'+coverage.unverified+'日':'');
}
function afterHoursCoverageDetails(coverage){
  return coverage.notApplicable==null?'': '其中非零已取得 '+coverage.reported+' 日，真实0 '+coverage.zero+' 日，不适用 '+coverage.notApplicable+' 日，待补采 '+(coverage.pending-(coverage.unverified||0))+' 日'+(coverage.unverified?'，适用性待核实 '+coverage.unverified+' 日':'')+'。不适用及适用性待核实日期不计入已确认适用日分母；待补采和真实0分别保留。';
}
function renderDataStatus() {
  if(typeof renderStrategyCollectionSource==='function')renderStrategyCollectionSource();
  const el = document.getElementById('feedStatus');
  const pending = bridge.pending;
  if (pending && pending.generation === bridge.generation) {
    el.classList.remove('error');
    el.textContent = '正在读取「' + selectedSourceLabel() + '」' + (pending.code || '') + previousFeedNotice() + '…';
    return;
  }
  if (bootState.error) { reportFeedError(bootState.error); return; }
  const s = market.get(state.code); if (!s) return;
  const m = CFG.meta || {}, p = s.provenance;
  const asOf = p.sourceTime || (p.sourceDate ? p.sourceDate + '（无源刷新时刻）' : '未知');
  const age = p.sourceTime ? Math.max(0, Math.round((Date.now() - Date.parse(p.sourceTime)) / 1000)) : null;
  const historical = !p.sourceTime;
  const ageText = historical ? (p.quote==='historical.replay'?'回放日期 ':'数据日 ') + (p.sourceDate || '未知')+(p.snapshotEnd?' · 账户快照截至 '+p.snapshotEnd:'') : '源时间 ' + new Date(p.sourceTime).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai',hour12:false}) + (age > 90 ? ' · 已滞后' : '');
  el.classList.remove('error');
  const historyText=m.mode==='a-share-unified'?' · 合并日K'+s.bars.length+'根 / 月K'+(p.monthlyBars||0)+'根 · '+(p.historyStart||'未知')+'—'+(p.dailyAsOf||p.sourceDate||'未知')+(p.historyAfterHoursCoverage?' · 全区间盘后 '+afterHoursCoverageText(p.historyAfterHoursCoverage):''):
    m.mode==='a-share-daily'?' · 五年日线'+(p.historyBars||s.bars.length)+'根 · '+(p.historyStart||'未知')+'—'+(p.dailyAsOf||p.sourceDate||'未知')+(p.historyComplete?'':' · 本地缓存未覆盖完整五年'):
    m.mode==='a-share-2026'?' · 2026月K'+(p.monthlyBars||0)+'根 · 完整月'+(p.completedMonthlyBars||0)+'根 · '+(p.historyStart||'未知')+'—'+(p.dailyAsOf||p.sourceDate||'未知')+(p.partialCurrentMonth?' · 当月未收盘':''):'';
  const coverageText=m.mode==='a-share-2026'?' · 股票库'+m.coverage.total+'只 · 已载入'+m.available+'只 · 月K'+(p.monthlyBars||0)+'根':m.coverage&&m.coverage.quotes!=null?' · 可看报价'+m.coverage.quotes+'只 / 分时'+m.coverage.minutes+'只 / 日线'+m.coverage.daily+'只':'';
  const loadedText=m.mode==='a-share-unified'?' · 股票库'+m.requested+'只 · 本页已载入'+m.available+'只，可搜索更多':' · '+(m.available||market.size)+'/'+(m.requested||market.size)+'只';
  const collectionText=m.publication?' · 已发布历史'+(m.publication.totalStocks??m.publication.stocks)+'只 · '+m.publication.target+' 本轮已同步模拟盘'+m.publication.stocks+'只':'';
  const afterHoursText=p.afterHoursCoverage?' · 2026盘后 '+afterHoursCoverageText(p.afterHoursCoverage):'';
  el.textContent = (m.source || '导入观察数据') + loadedText + collectionText + coverageText + historyText + afterHoursText + ' · ' + ageText + ' · ' + (p.adjust === 'qfq' ? '前复权' : p.adjust === 'none' ? '不复权' : p.adjust === 'by_series' ? '分时不复权 / 长周期前复权' : '口径待核实');
  const summary = document.getElementById('feedDetails');
  const rows = [...market.values()].map(v => {
    const p = v.provenance;
    return '<tr><td>' + esc(v.name + ' ' + v.code) + '</td><td>' + esc(p.sourceTime || p.sourceDate || '未知') + '</td><td>' + esc(p.dailyCollection?'日K核验 '+p.dailyCollection.checkedAt:p.receivedAt || '无接收时刻') + '</td><td>' + v.bars.length + '</td><td>' + v.mins.length + '</td><td>' + esc(p.adjust === 'by_series' ? '分钟不复权 / 日线前复权' : p.adjust || '未知') + '</td></tr>';
  }).join('');
  summary.innerHTML = '<p>页面每30秒读取已保存结果；采集开关由数据采集页控制。当前行情仅观察；历史模拟需单独启用。盘口量未知时显示 --，未提供资金流和逐笔数据。日线可能尚未收盘；分钟闭合均未验证。样本均价仅按已提供分钟的成交额/股数累计，缺口不计入，不代表官方全天均价。</p>' +
    '<table><thead><tr><th>股票</th><th>源时间/日期</th><th>接收 / 日K核验时刻</th><th>日线</th><th>分钟</th><th>复权</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '<p>' + esc((s.provenance.componentErrors || []).join('；')) + '</p><p>日线数据截至：' + esc(p.dailyAsOf || (s.bars.length ? dayKey(s.bars.at(-1).date) : '无日线')) + '</p><p>' + esc((m.warnings || []).join(' ')) + '</p>' +
    (m.unavailable?.length ? '<p>未接入：' + esc(m.unavailable.map(v => v.code + ' ' + v.reason).join('；')) + '</p>' : '') +
    (p.historyAfterHoursCoverage?'<p>全区间盘后固定价格交易：'+esc(afterHoursCoverageText(p.historyAfterHoursCoverage))+'。'+esc(afterHoursCoverageDetails(p.historyAfterHoursCoverage))+'</p>':'')+
    (p.afterHoursCoverage?'<p>2026盘后固定价格交易：'+esc(afterHoursCoverageText(p.afterHoursCoverage))+'；来源 '+esc(p.afterHoursSource)+'，补采截至 '+esc(p.afterHoursAsOf)+'。'+esc(afterHoursCoverageDetails(p.afterHoursCoverage))+'不会把盘后量额重复加到日成交总量中。</p>':'')+
    (m.mode==='a-share-unified'?'<p>合并历史缺失字段：成交额 '+p.missingAmount+' 根，换手率 '+p.missingTurnover+' 根。首尾月份可能不完整，当前月只包含已保存日K。搜索并载入的股票会保留在本页列表中，可勾选2—10只建立组合历史模拟。</p>':'')+
    '<p>当前标的：' + esc(p.minuteLastTime ? '分钟末标签 ' + p.minuteLastTime + '；分钟接收 ' + p.minuteReceivedAt + '；内部缺口 ' + p.gapCount + '处（不代表整日完整）' : '该来源没有分钟序列') + '。切换来源会改变图表口径，请核对复权说明。</p>';
}
function cancelMarketRead() {
  bridge.pending?.controller.abort();
  bridge.pending = null;
  document.getElementById('refreshMarket').disabled = paperUX.acquiring;
}

function syncDailyPicker() {
  const picker = document.getElementById('fullDailyPicker');
  picker.hidden = !isFullMarketSource(bridge.source);
  if (picker.hidden) {
    fullDailyRequest++;
    listController?.abort();
    clearTimeout(fullDailyTimer);
  }
}

// A new run is identified by the response itself. Never drop the code on a new
// publication: an unscoped request would download 100 five-year histories.
async function refreshSaved({ pick = null, background = false, focus = true } = {}) {
  const { generation, source } = bridge;
  if (source === 'replay') return typeof restoreReplay === 'function' ? restoreReplay() : null;
  if (source === 'import' || (background && (bridge.pending || paperUX.acquiring))) return null;
  const daily = isFullMarketSource(source);
  const current = CFG?.meta?.mode === source && market.has(state.code) ? state.code : null;
  const retry = daily && bootState.error && bridge.marketCode;
  const code = daily ? (pick || retry || current || bridge.marketCode || '000001') : null;
  const query = new URLSearchParams({ source });
  if (daily) {
    query.set('code', code);
    bridge.marketCode = code;
  }
  cancelMarketRead();
  const request = { generation, controller: new AbortController(), code };
  bridge.pending = request;
  const refresh = document.getElementById('refreshMarket');
  refresh.disabled = true;
  bootState.error = null;
  document.getElementById('paperDataGuide').hidden = true;
  try {
    renderDataStatus();
    syncDailyPicker();
    if (daily && !pick) loadDailyUniversePage();
    const result = await loadFeedFromUrl('/paper/api/market?' + query, {
      controller: request.controller,
      timeoutMs: daily ? 20000 : 45000,
      label: daily ? '股票 ' + code + ' 的历史行情' : '行情'
    });
    if (bridge.pending !== request || generation !== bridge.generation || source !== bridge.source) return null;
    if (!result.ok) {
      reportFeedError(result.errors.join('；'));
      if (!bootState.started) setLoaderError(result.errors);
      return null;
    }
    const incoming = result.data;
    if (daily && (incoming?.meta?.mode !== source || incoming.symbols?.length !== 1 || incoming.symbols[0]?.code !== code)) {
      reportFeedError('返回的行情与所选来源或股票 ' + code + ' 不符');
      return null;
    }
    const feed = retainUnifiedSymbols(incoming);
    if (!start(feed, feed.meta?.source)) return null;
    if (focus && (pick || retry) && state.code !== code) {
      setSymbol(code);
      setTimeframe(state.tf);
    }
    return feed;
  } catch (error) {
    if (bridge.pending === request && generation === bridge.generation) reportFeedError(error.message);
    return null;
  } finally {
    if (bridge.pending === request) {
      bridge.pending = null;
      refresh.disabled = paperUX.acquiring;
      if (generation === bridge.generation) {
        renderDataStatus();
        if (bootState.error) renderReplayControls();
      }
    }
  }
}

function selectPaperSource(source) {
  paperUX.intent='observe';bridge.source=source;bridge.generation++;bootState.error=null;
  document.getElementById('marketSource').value=source;
  if(typeof replayUI!=='undefined'){replayUI.active=false;replayUI.error=null;if(bootState.started)loadAcc();}
  hideLoader();renderReplayControls();return refreshSaved();
}

let fullDailyQuery='',fullDailyOffset=0,fullDailyLimit=24,fullDailyRequest=0,fullDailyTotal=0,fullDailyTimer=null;
let listController = null;
async function loadDailyUniversePage(){
  if(!isFullMarketSource(bridge.source))return;
  listController?.abort();
  const controller = listController = new AbortController();
  const request=++fullDailyRequest,query=fullDailyQuery,offset=fullDailyOffset;
  const status=document.getElementById('fullDailyStatus'),results=document.getElementById('fullDailyResults');
  try{
    const params=new URLSearchParams({q:query,offset:String(offset),limit:String(fullDailyLimit)});
    const result = await loadFeedFromUrl('/paper/api/daily-universe?' + params, {
      controller, timeoutMs: 15000, label: '股票名单', clearAuth: false
    });
    if(request!==fullDailyRequest||!isFullMarketSource(bridge.source))return;
    if (!result.ok) throw Error(result.errors.join('；'));
    const data = result.data;
    fullDailyTotal=data.total;fullDailyOffset=data.offset;results.replaceChildren();
    for(const stock of data.records){const button=document.createElement('button');button.type='button';button.dataset.code=stock.code;
      const identity=document.createElement('span');identity.textContent=stock.name+' '+stock.code;
      const state=document.createElement('span'),annual=stock.year2026;
      state.textContent=bridge.source==='a-share-2026'?(annual?.months?'2026 '+annual.months+'月K'+(annual.paperReplaySupported?' · 可模拟':' · 仅展示'):'2026暂无缓存'):stock.hasLocalHistory?'读取本地历史':'暂无本地缓存';
      button.title=bridge.source==='a-share-2026'?(annual?.months?'读取'+annual.months+'个有数据月份；'+(annual.paperReplaySupported?'支持单股历史模拟':'当前交易规则暂不支持账户模拟'):'当前本机没有该股2026年日线'):stock.hasLocalHistory?'读取该股全部已缓存日线':'当前本机没有该股日线文件';
      if(bridge.source==='a-share-unified'&&stock.dailyCollection){state.textContent='已同步日K · '+stock.dailyCollection.checkedThrough;button.title='读取已同步模拟盘的 '+stock.dailyCollection.rows+' 根日K；核验截至 '+stock.dailyCollection.checkedThrough;}
      if(annual?.availabilityNote){state.textContent+=' · 末日已核对';button.title+='；'+annual.availabilityNote;}
      button.append(identity,state);results.append(button);}
    const page=Math.floor(fullDailyOffset/fullDailyLimit)+1,pages=Math.max(1,Math.ceil(fullDailyTotal/fullDailyLimit));
    document.getElementById('fullDailyPage').textContent=fullDailyTotal+'只 · '+page+'/'+pages+'页';
    document.getElementById('fullDailyPrev').disabled=fullDailyOffset===0;
    document.getElementById('fullDailyNext').disabled=fullDailyOffset+data.records.length>=fullDailyTotal;
    const cached=data.records.filter(stock=>stock.hasLocalHistory).length;
    const annualCached=data.records.filter(stock=>(stock.year2026?.months||0)>0).length;
    status.textContent=fullDailyTotal?'股票库共'+fullDailyTotal+'只；'+(bridge.source==='a-share-unified'&&data.publication?'本轮已同步模拟盘'+data.publication.stocks+'只；':'')+'本页'+cached+'/'+data.records.length+'只有历史缓存，'+annualCached+'只有2026月K索引，可按代码或名称搜索并载入单股。':'没有匹配股票';
  }catch(error){if(request===fullDailyRequest)status.textContent='股票名单未更新。'+error.message;}
  finally { if (listController === controller) listController = null; }
}
async function loadFullDailyCode(code) {
  if (!isFullMarketSource(bridge.source)) return;
  bridge.generation++;
  return refreshSaved({ pick: code });
}
function bindFullDailyPicker(){
  document.getElementById('fullDailyQuery').addEventListener('input',()=>{fullDailyRequest++;clearTimeout(fullDailyTimer);fullDailyTimer=setTimeout(()=>{fullDailyQuery=document.getElementById('fullDailyQuery').value.trim();fullDailyOffset=0;loadDailyUniversePage();},180);});
  document.getElementById('fullDailyPrev').addEventListener('click',()=>{fullDailyOffset=Math.max(0,fullDailyOffset-fullDailyLimit);loadDailyUniversePage();});
  document.getElementById('fullDailyNext').addEventListener('click',()=>{fullDailyOffset+=fullDailyLimit;loadDailyUniversePage();});
  document.getElementById('fullDailyResults').addEventListener('click',event=>{const button=event.target.closest('button[data-code]');if(button)loadFullDailyCode(button.dataset.code);});
}

/* ---------------- 空壳事件 ---------------- */

function bindShellEvents() {
  const file = document.getElementById('ldFile');
  if (file) {
    file.addEventListener('change', () => {
      if (file.files && file.files[0]) importFile(file.files[0]);
      file.value = '';
    });
  }

  const schemaBtn = document.getElementById('ldSchema');
  if (schemaBtn) {
    schemaBtn.addEventListener('click', () => {
      const mask = document.getElementById('dataMask');
      if (mask) { hideLoader(); mask.classList.add('show'); }
    });
  }

  /* 拖拽载入 */
  window.addEventListener('dragover', e => { e.preventDefault(); });
  window.addEventListener('drop', e => {
    e.preventDefault();
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) importFile(f);
  });

  /* 说明弹窗关闭（bindEvents 里还有一份，重复绑定无副作用） */
  const dmClose = document.getElementById('dmClose');
  const dm = document.getElementById('dataMask');
  if (dmClose) dmClose.addEventListener('click', () => dm.classList.remove('show'));
  if (dm) dm.addEventListener('click', e => { if (e.target === dm) dm.classList.remove('show'); });
}

/* ---------------- 启动 ---------------- */

function boot() {
  cacheEls(); loadUI(); bindShellEvents(); updateClock(); setInterval(updateClock, 1000);
  bindFullDailyPicker();
  if(typeof bindReplayUI === 'function')bindReplayUI();
  import('/assets/source-refresh.js?v=20261214-single').then(({ mountSourceRefresh }) => {
    sourceRefreshControl = mountSourceRefresh({
      root: document.getElementById('paperSourceControls'),
      select: document.getElementById('marketSource'),
      onAuthRequired: () => { try { paperAuthResponse({status:401}); } finally { renderReplayControls(); } },
      onCache: () => refreshSaved(),
      onBusy: busy => { paperUX.acquiring = busy; renderReplayControls(); }
    });
  }).catch(e => { document.querySelector('[data-source-control="status"]').textContent = '取数控件载入失败：' + e.message; });
  document.getElementById('paperPrepareHistory').addEventListener('click', () => refreshSaved());
  document.getElementById('ldClose').addEventListener('click', hideLoader);
  document.getElementById('marketSource').addEventListener('change', e => {
    if(e.target.value==='replay'){restoreReplay();return;}
    if(e.target.value==='import'){bridge.source='import';bridge.generation++;cancelMarketRead();syncDailyPicker();showLoader('请选择观察数据包');return;}
    selectPaperSource(e.target.value);
  });
  if (window.SIMUTRADE_DATA && typeof window.SIMUTRADE_DATA === 'object') {
    bridge.source = 'import'; document.getElementById('marketSource').value = 'import'; start(window.SIMUTRADE_DATA, '导入观察数据');
  } else {
    const rawSource = new URLSearchParams(location.search).get('source');
    const requested = ['network','history'].includes(rawSource) ? 'sina' : ['sina-daily','a-share-daily','a-share-2026'].includes(rawSource)?'a-share-unified':rawSource;
    const defaultSource='a-share-unified';
    bridge.source = ['strategy-collection','tdx-history','tdx','sina','sina-daily','a-share-daily','a-share-2026','a-share-unified'].includes(requested) ? requested : defaultSource;
    document.getElementById('marketSource').value = bridge.source;
    hideLoader();document.getElementById('feedStatus').textContent='正在核对所选来源的已保存行情…';refreshSaved();
  }
  setInterval(() => { if (!document.hidden) refreshSaved({ background: true }); }, 30000);
  if(typeof bindStrategyCollection==='function')bindStrategyCollection();
}
document.addEventListener('DOMContentLoaded', boot);
