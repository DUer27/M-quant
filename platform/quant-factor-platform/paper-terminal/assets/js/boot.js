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
  setLoaderError([]);
  showLoader('正在解析 ' + file.name + ' …');
  loadFeedFromFile(file).then(res => {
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
const bridge = { source: 'sina', busy: false, generation: 0 };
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
function reportFeedError(message) {
  message=String(message).replace(/^读取失败：/,'').replace(/[。；]+$/,'');
  bootState.error = message;
  refreshIntradayDialog({error:message});
  const el = document.getElementById('feedStatus');
  el.textContent = '读取失败：' + message + (bootState.started ? '；当前仍显示「'+(CFG?.meta?.source||'上次来源')+'」的上次成功数据，所选来源未加载成功。' : '；可切换其他来源重试。');
  el.classList.add('error');
  const guide=document.getElementById('paperDataGuide');if(guide)guide.hidden=paperAuth.required;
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
  const loadedText=m.mode==='a-share-unified'?' · '+(m.publication?'已同步模拟盘'+m.publication.stocks+'只 · ':'')+'股票库'+m.requested+'只 · 本页已载入'+m.available+'只':' · '+(m.available||market.size)+'/'+(m.requested||market.size)+'只';
  const collectionText=m.publication?' · 已合并采集记录 '+m.publication.stocks+'只 · 截至 '+m.publication.target:'';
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
async function refreshSaved() {
  if (bridge.source === 'replay') { if(typeof restoreReplay === 'function') return restoreReplay(); return; }
  if (bridge.source === 'import' || bridge.busy) return;
  const generation = bridge.generation, source = bridge.source;
  bridge.busy = true; document.getElementById('refreshMarket').disabled = true;
  try {
    let publicationChanged=false;
    if(source==='a-share-unified'){
      try{const response=await fetch('/market-data-api/source-refresh?source=a-share-unified',{cache:'no-store'});paperAuthResponse(response);if(response.ok){const saved=await response.json();publicationChanged=!!saved.paper_publication&&saved.paper_publication.run_id!==CFG?.meta?.publication?.runId;}}catch(error){if(error.code==='AUTH_REQUIRED')throw error;}
    }
    const query=new URLSearchParams({source,...(isFullMarketSource(source)&&!publicationChanged?{code:bridge.marketCode||'000001'}:{})});
    const result = await loadFeedFromUrl('/paper/api/market?' + query.toString());
    if (generation !== bridge.generation) return;
    if (!result.ok) { reportFeedError(result.errors.join('；')); if (!bootState.started) setLoaderError(result.errors); return; }
    if(start(retainUnifiedSymbols(result.data), result.data.meta?.source)){
      document.getElementById('paperDataGuide').hidden=true;
      if(isFullMarketSource(source))loadDailyUniversePage();
    }
  } finally {
    bridge.busy = false; document.getElementById('refreshMarket').disabled = false;
    if (generation !== bridge.generation && bridge.source !== 'import') refreshSaved();
  }
}

function selectPaperSource(source) {
  paperUX.intent='observe';bridge.source=source;bridge.generation++;bootState.error=null;
  if(isFullMarketSource(source))bridge.marketCode=bridge.marketCode||'000001';
  document.getElementById('marketSource').value=source;
  document.getElementById('fullDailyPicker').hidden=!isFullMarketSource(source);
  if(isFullMarketSource(source))loadDailyUniversePage();
  if(typeof replayUI!=='undefined'){replayUI.active=false;replayUI.error=null;if(bootState.started)loadAcc();}
  hideLoader();renderReplayControls();return refreshSaved();
}

let fullDailyQuery='',fullDailyOffset=0,fullDailyLimit=24,fullDailyRequest=0,fullDailyTotal=0,fullDailyTimer=null;
async function loadDailyUniversePage(){
  if(!isFullMarketSource(bridge.source))return;
  const request=++fullDailyRequest,query=fullDailyQuery,offset=fullDailyOffset;
  const status=document.getElementById('fullDailyStatus'),results=document.getElementById('fullDailyResults');
  try{
    const params=new URLSearchParams({q:query,offset:String(offset),limit:String(fullDailyLimit)});
    const response=await fetch('/paper/api/daily-universe?'+params.toString(),{cache:'no-store'});paperAuthResponse(response);
    const body=await response.text();let data;
    try{data=JSON.parse(body);}catch{throw Error(response.ok?'股票名单接口返回了非JSON内容':('股票名单接口未就绪（HTTP '+response.status+'）：'+body.slice(0,100)));}
    if(!response.ok)throw Error(data.error||'读取全A股票名单失败（HTTP '+response.status+'）');
    if(request!==fullDailyRequest||!isFullMarketSource(bridge.source))return;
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
  }catch(error){if(request===fullDailyRequest)status.textContent=error.message;}
}
async function loadFullDailyCode(code){
  if(bridge.busy||!isFullMarketSource(bridge.source))return;
  bridge.marketCode=code;bridge.generation++;bootState.error=null;bridge.busy=true;
  document.getElementById('fullDailyStatus').textContent=bridge.source==='a-share-2026'?'正在读取'+code+'的2026历史行情与月K…':'正在读取'+code+'五年范围内的本地日线…';
  try{const query=new URLSearchParams({source:bridge.source,code});const result=await loadFeedFromUrl('/paper/api/market?'+query.toString());
    if(!result.ok)throw Error(result.errors.join('；'));
    if(start(retainUnifiedSymbols(result.data),result.data.meta?.source)){
      if(bridge.source==='a-share-unified'){state.view.end=null;setSymbol(code);setTimeframe(state.tf);}
      document.getElementById('paperDataGuide').hidden=true;
      const coverage=result.data.meta.coverage?.history;
      document.getElementById('fullDailyStatus').textContent=bridge.source==='a-share-2026'?
        code+' 已载入'+coverage.bars+'根日线、'+coverage.monthlyBars+'根2026月K（其中完整月'+coverage.completedMonthlyBars+'根），日期 '+coverage.firstDate+'—'+coverage.lastDate+(coverage.partialCurrentMonth?'；当前月未收盘':'')+'；仅作历史行情观察，不产生实时成交。':
        coverage?code+' 已载入'+coverage.bars+'根：'+coverage.firstDate+'—'+coverage.lastDate+'；'+(coverage.complete?'五年起始边界覆盖到位':'本地缓存起始较晚')+'，区间缺口未核验；缩放图表可浏览全部已载入K线。':
        code+' 已载入 '+result.data.symbols[0].day.length+' 根日线';
    }
  }catch(error){reportFeedError(error.message);document.getElementById('fullDailyStatus').textContent=error.message;}
  finally{bridge.busy=false;}
}
function bindFullDailyPicker(){
  const picker=document.getElementById('fullDailyPicker');
  const sync=()=>{picker.hidden=!isFullMarketSource(bridge.source);if(!picker.hidden)loadDailyUniversePage();};
  document.getElementById('fullDailyQuery').addEventListener('input',()=>{fullDailyRequest++;clearTimeout(fullDailyTimer);fullDailyTimer=setTimeout(()=>{fullDailyQuery=document.getElementById('fullDailyQuery').value.trim();fullDailyOffset=0;loadDailyUniversePage();},180);});
  document.getElementById('fullDailyPrev').addEventListener('click',()=>{fullDailyOffset=Math.max(0,fullDailyOffset-fullDailyLimit);loadDailyUniversePage();});
  document.getElementById('fullDailyNext').addEventListener('click',()=>{fullDailyOffset+=fullDailyLimit;loadDailyUniversePage();});
  document.getElementById('fullDailyResults').addEventListener('click',event=>{const button=event.target.closest('button[data-code]');if(button)loadFullDailyCode(button.dataset.code);});
  document.getElementById('marketSource').addEventListener('change',sync);sync();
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
  import('/assets/source-refresh.js').then(({mountSourceRefresh})=>{sourceRefreshControl=mountSourceRefresh({root:document.getElementById('paperSourceControls'),select:document.getElementById('marketSource'),onAuthRequired:()=>{try{paperAuthResponse({status:401});}finally{renderReplayControls();}},onCache:()=>refreshSaved(),onBusy:busy=>{paperUX.acquiring=busy;renderReplayControls();},onData:data=>{if(bridge.source!=='replay'&&bridge.source!=='import'){const ok=start(retainUnifiedSymbols(data),data.meta.source);if(ok)document.getElementById('paperDataGuide').hidden=true;return ok;}return false;}});}).catch(e=>{document.querySelector('[data-source-control="status"]').textContent='取数控件载入失败：'+e.message;});
  document.getElementById('paperPrepareHistory').addEventListener('click',()=>selectPaperSource('a-share-unified'));
  document.getElementById('ldClose').addEventListener('click', hideLoader);
  document.getElementById('marketSource').addEventListener('change', e => {
    if(e.target.value==='replay'){restoreReplay();return;}
    if(e.target.value==='import'){bridge.source='import';showLoader('请选择观察数据包');return;}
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
    document.getElementById('fullDailyPicker').hidden=!isFullMarketSource(bridge.source);
    if(isFullMarketSource(bridge.source))loadDailyUniversePage();
    hideLoader();document.getElementById('feedStatus').textContent='正在核对所选来源的已保存行情…';refreshSaved();
  }
  setInterval(() => { if (!document.hidden) refreshSaved(); }, 30000);
  if(typeof bindStrategyCollection==='function')bindStrategyCollection();
}
document.addEventListener('DOMContentLoaded', boot);
