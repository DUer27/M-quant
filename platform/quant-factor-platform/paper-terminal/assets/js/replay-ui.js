// Server-backed historical simulation; the old T+0 matcher remains disabled.
const replayUI={active:false,busy:false,current:null,error:null,instructionPreview:null,accountIndex:null,saved:null,overviewError:null,overviewLoading:false,overviewEpoch:0,overviewReadAt:null,portfolioSelection:[],portfolioPickerKey:null,orderEditor:null,showArchivedOrders:false,orderFilter:defaultOrderFilter(),selectedOrderIds:[],batchPreview:null,orderDetailId:null};
const replaySourceIds=['sina-daily','tdx-history','a-share-2026','a-share-unified'];
function selectedReplaySourceReady(){return replaySourceIds.includes(bridge.source)&&CFG?.meta?.mode===bridge.source&&!bootState.error;}
function preferredReplaySource(){return bridge.source==='replay'?(replayUI.current?.sourceId||'a-share-unified'):replaySourceIds.includes(bridge.source)?bridge.source:bridge.source==='tdx'?'tdx-history':'a-share-unified';}
function availableReplayCodes(){
  if(!selectedReplaySourceReady())return [];
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
  return [...market.values()].filter(s=>/^(00|30|60)\d{4}$/.test(s.code)&&!/ST|退/i.test(s.name)&&s.bars.filter(b=>dayKey(b.date)<today).length>=25).map(s=>s.code);
}
async function exitReplayView(){
  if(replayUI.busy)return false;
  const active=isReplayActive(),source=bridge.source==='replay'?preferredReplaySource():bridge.source;
  paperUX.intent='observe';replayUI.active=false;replayUI.error=null;replayUI.instructionPreview=null;replayUI.orderEditor=null;replayUI.selectedOrderIds=[];replayUI.batchPreview=null;
  replayUI.portfolioSelection=[];replayUI.portfolioPickerKey=null;
  document.getElementById('portfolioStockFilter').value='';document.getElementById('portfolioSetup').open=false;
  bridge.source=source;bridge.generation++;document.getElementById('marketSource').value=source;document.getElementById('marketSource').disabled=false;
  loadAcc();els.liveTag.textContent='行情观察 · 实时撮合未开放';renderReplayControls();
  toast(active?'已退出账户；账户、持仓与挂单已保留，可稍后继续':'已取消新建账户，已清空本次选择');
  await refreshSaved();return true;
}
function replayPosition(view,code=state.code) {return view.positions?.[code]||view.position;}
async function replayRequest(path,body,{timeoutMs=0}={}) {
  const controller=timeoutMs?new AbortController():null,timer=controller?setTimeout(()=>controller.abort(),timeoutMs):null;
  try {
    const options=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'};
    if(controller)options.signal=controller.signal;
    const r=await fetch('/paper/api/replay/'+path,options);
    paperAuthResponse(r);
    const value=await r.json();if(!r.ok)throw Error(value.error||value.message||'历史模拟请求失败');return value;
  }catch(e){if(e.name==='AbortError')throw Error('账户读取超时，请刷新重试');throw e;}
  finally{if(timer!==null)clearTimeout(timer);}
}
function applyReplay(view) {
  if(!view.available)throw Error('还没有已保存的历史模拟账户，请先新建');
  const entering=!replayUI.active||replayUI.current?.id!==view.id||bridge.source!=='replay';
  const previous=replayUI.current;
  if(entering||previous?.revision!==view.revision){replayUI.selectedOrderIds=[];replayUI.batchPreview=null;}
  if(entering){replayUI.orderEditor=null;replayUI.orderFilter=defaultOrderFilter();replayUI.orderDetailId=null;}
  // Only server state can activate the UI; arbitrary imported feeds cannot unlock the old matcher.
  paperUX.intent='replay';paperUX.hasReplay=true;
  replayUI.active=true;replayUI.current=view;replayUI.error=null;bridge.source='replay';bridge.generation++;
  cancelMarketRead();syncDailyPicker();
  replayUI.saved=view;replayUI.overviewError=null;replayUI.overviewEpoch++;replayUI.overviewReadAt=new Date();
  document.getElementById('marketSource').value='replay';
  if(entering){els.inpPrice.value=String(view.feed.symbols[0].quote.last);state.mkt=false;}
  if(!start(view.feed,view.feed.meta.source)){replayUI.active=false;throw Error('回放行情校验失败，已暂停提交');}
  acc.init=view.initialCash;acc.cash=view.cash;
  acc.positions=view.positions?Object.fromEntries(Object.entries(view.positions).filter(([,p])=>p.qty>0).map(([code,p])=>[code,{code,name:p.name,qty:p.qty,cost:p.cost}])):view.position.qty?{[view.code]:{code:view.code,name:view.name,qty:view.position.qty,cost:view.position.cost}}:{};
  if(entering)els.inpPrice.value=String(market.get(state.code).last);
  acc.orders=view.orders.map(o=>({...o,time:o.submittedDate,fillTime:o.fillDate,type:'limit'}));
  acc.trades=view.trades.map(t=>({...t,time:t.date}));
  acc.flows=view.flows.map(f=>({...f,time:f.date,note:'独立历史模拟账户'}));
  renderAll();renderRecords();renderReplayControls();
}
function renderReplayControls() {
  const active=replayUI.active&&replayUI.current&&CFG?.meta?.mode==='replay-'+replayUI.current.id;
  document.getElementById('marketSource').disabled=replayUI.busy||paperUX.acquiring;
  const v=replayUI.current,status=document.getElementById('replayStatus');
  document.getElementById('replayBegin').disabled=paperAuth.required||replayUI.busy||paperUX.acquiring||!availableReplayCodes().includes(state.code);
  document.getElementById('replayRestore').disabled=replayUI.busy;
  document.getElementById('replayStep').disabled=paperAuth.required||!active||replayUI.busy||!v.remaining;
  renderWorkspaceMode();
  renderStrategyControls(active);
  renderAccountControls(active);
  renderPortfolioControls(active);
  renderOrderOperationLog(active);
  renderReplayOrderDetail(active);
  renderOrderBatchControls();
  if(!active){status.textContent=replayUI.error||'使用所选股票的新账户和固定历史快照；已有回放记录保留。';return;}
  const position=replayPosition(v),stock=v.valuations?.find(i=>i.code===state.code);
  status.textContent=(replayUI.error?'操作未确认：'+replayUI.error+'；请恢复已保存回放核对。':'')+`回放日期 ${v.date} · 剩余${v.remaining}个数据日。${v.lastAction}。资金预留¥${fmt(v.reservedCash)}；所选${state.code}当日可卖${position.availableToday}股，次日可委托${position.nextDayOrderable}股。`;
  status.textContent+=' 账户采用固定历史快照；退出账户可查看补采后的行情。';
  status.title=v.warning;
  els.tFlag.textContent='历史模拟 · 下一日开盘';els.btnSubmit.disabled=replayUI.busy||!v.remaining;
  els.btnSubmit.textContent='提交次日模拟'+(state.side==='buy'?'买入':'卖出');els.btnFlat.disabled=true;
  if(v.integrity?.ok===false||paperAuth.required)els.btnSubmit.disabled=true;
  if(stock&&!stock.canOrder){els.btnSubmit.disabled=true;els.tFlag.textContent='缺少当日行情 · 禁止委托';}
  els.aCash.textContent=fmt(v.availableCash);els.aCash.title='实际现金 '+fmt(v.cash)+'；待成交预留 '+fmt(v.reservedCash);
  els.availLine.textContent=state.side==='buy'?'账户可用 ¥'+fmt(v.availableCash)+' · 已预留 ¥'+fmt(v.reservedCash):'该股次日可委托 '+position.nextDayOrderable+'股 · 当日可卖 '+position.availableToday+'股';
  els.liveTag.textContent='历史回放模拟 · 非实时成交';
  document.getElementById('sbIso').textContent='历史回放模拟 · 固定快照 · 独立账户';
  renderOrderEditor();
}
async function restoreReplay() {
  if(replayUI.busy)return;
  replayUI.busy=true;document.getElementById('marketSource').disabled=true;
  try{applyReplay(await replayRequest('state'));}
  catch(e){replayUI.error=e.message;replayUI.overviewError=e.message;document.getElementById('replayStatus').textContent=e.message;toast(e.message);}
  finally{replayUI.busy=false;document.getElementById('marketSource').disabled=false;if(replayUI.active)renderReplayControls();else renderPaperOverview();}
}
async function replayAction(action,{expectedRevision}={}) {
  if(!replayUI.active||replayUI.busy||!replayUI.current)return false;
  replayUI.busy=true;document.getElementById('marketSource').disabled=true;renderReplayControls();
  try{
    const v=replayUI.current;
    applyReplay(await replayRequest('action',{...action,id:v.id,expected_revision:expectedRevision??v.revision}));return true;
  }catch(e){replayUI.error=e.message;toast(e.message);document.getElementById('replayStatus').textContent=e.message+'；未确认新成交，读取回放可核对账户。';return false;}
  finally{replayUI.busy=false;document.getElementById('marketSource').disabled=false;renderReplayControls();}
}
async function submitReplayOrder() {
  if(!isReplayActive()||replayUI.busy)return false;
  if(state.mkt){toast('历史模拟仅支持限价；请选择最新价或手动输入，不支持市价承诺');return false;}
  const price=readNumber(els.inpPrice,{min:.01,max:1000000}),qty=readNumber(els.inpQty,{min:100,max:10000000});
  if(!Number.isFinite(price)||!Number.isInteger(qty)){toast('请填写有效限价与100股整数倍数量');return false;}
  const editor=replayUI.orderEditor;
  if(editor) {
    if(editor.accountId!==replayUI.current.id||editor.revision!==replayUI.current.revision||editor.code!==state.code||editor.side!==state.side){toast('改单内容或账户已变化，请退出改单后重新选择；更改股票或方向请新建挂单');return false;}
    const ok=await replayAction({action:'amend-order',order_id:editor.orderId,price,qty},{expectedRevision:editor.revision});
    if(ok){replayUI.orderEditor=null;renderReplayControls();document.getElementById('orderManagementStatus').textContent='改单完成，原委托已撤销，新委托重新排队；尚未成交。';}
    return ok;
  }
  const ok=await replayAction({action:'order',code:state.code,side:state.side,price,qty});
  if(ok)document.getElementById('orderManagementStatus').textContent='已新建挂单并预留资金或股票；推进下一数据日后尝试撮合。';return ok;
}
function bindReplayUI() {
  document.getElementById('replayBegin').addEventListener('click',async()=>{
    if(paperAuth.required||replayUI.busy||paperUX.acquiring||!availableReplayCodes().includes(state.code))return;
    replayUI.busy=true;document.getElementById('marketSource').disabled=true;renderReplayControls();
    try{
      // Existing sessions are kept as separate files; stale tabs cannot silently replace a newer session.
      const old=await replayRequest('state');
      applyReplay(await replayRequest('begin',{source:bridge.source,code:state.code,expected_id:old.id,expected_revision:old.revision}));
    }catch(e){replayUI.error=e.message;toast(e.message);document.getElementById('replayStatus').textContent=e.message;}
    finally{replayUI.busy=false;document.getElementById('marketSource').disabled=false;renderReplayControls();}
  });
  document.getElementById('replayRestore').addEventListener('click',restoreReplay);
  document.getElementById('portfolioDefaults').addEventListener('click',async()=>{
    if(replayUI.busy||paperUX.acquiring)return;
    const defaults=['000001','600519','600036'];
    // Fetch missing examples only on explicit selection, never on first paint.
    if(bridge.source==='a-share-unified' && defaults.some(code=>!market.has(code))){
      const generation=bridge.generation;
      replayUI.busy=true;
      renderReplayControls();
      try {
        for(const code of defaults) {
          if(market.has(code))continue;
          const feed=await refreshSaved({pick:code,focus:false});
          if(!feed || generation!==bridge.generation)return;
        }
      } finally { replayUI.busy=false;renderReplayControls(); }
    }
    const available=availableReplayCodes(),preferred=defaults.filter(c=>available.includes(c));
    replayUI.portfolioSelection=preferred.length>=2?preferred:available.slice(0,3);renderPortfolioControls(false);
  });
  document.getElementById('portfolioClearSelection').addEventListener('click',()=>{if(replayUI.busy||paperUX.acquiring)return;replayUI.portfolioSelection=[];renderPortfolioControls(false);});
  document.getElementById('portfolioStockFilter').addEventListener('input',()=>renderPortfolioControls(false));
  document.getElementById('portfolioStockPicker').addEventListener('change',event=>{
    const code=event.target?.dataset?.portfolioCode;if(!code||replayUI.busy||paperUX.acquiring||!availableReplayCodes().includes(code))return;
    if(event.target.checked&&!replayUI.portfolioSelection.includes(code)&&replayUI.portfolioSelection.length>=10){event.target.checked=false;toast('一个组合最多选择10只股票，可先清空或取消部分选择');return;}
    replayUI.portfolioSelection=replayUI.portfolioSelection.filter(c=>c!==code);if(event.target.checked)replayUI.portfolioSelection.push(code);
    renderPortfolioControls(false);
  });
  document.getElementById('portfolioBegin').addEventListener('click',beginPortfolioReplay);
  document.getElementById('portfolioPositions').addEventListener('click',event=>{const button=event.target.closest('[data-portfolio-select]');if(button&&!replayUI.busy)setSymbol(button.dataset.portfolioSelect);});
  document.getElementById('replayStep').addEventListener('click',()=>replayAction({action:'step'}));
  document.getElementById('strategyToggle').addEventListener('click',()=>replayAction({action:'strategy-config',strategy_id:document.getElementById('replayStrategySelect').value,enabled:!replayUI.current?.strategy?.enabled}));
  document.getElementById('strategyEvaluate').addEventListener('click',()=>replayAction({action:'strategy-evaluate'}));
  document.getElementById('replayLeave').addEventListener('click',exitReplayView);
  document.getElementById('portfolioCancel').addEventListener('click',exitReplayView);
  document.getElementById('modeObserve').addEventListener('click',exitReplayView);
  document.getElementById('modeReplay').addEventListener('click',()=>{
    if(replayUI.busy||paperUX.acquiring)return;
    paperUX.intent='replay';
    if(!isReplayActive() && !replaySourceIds.includes(bridge.source)){
      bridge.source=preferredReplaySource();bridge.generation++;document.getElementById('marketSource').value=bridge.source;refreshSaved();
    }
    renderReplayControls();
  });
  document.getElementById('watchFilter').addEventListener('input',()=>{buildWatchlist();updateWatchlist();});
  document.getElementById('instructionToggle').addEventListener('click',()=>replayAction({action:'instruction-config',enabled:!replayUI.current?.instructions?.enabled}));
  document.getElementById('instructionTemplate').addEventListener('click',fillInstructionTemplate);
  document.getElementById('instructionSymbol').addEventListener('change',event=>{if(!replayUI.busy&&isReplayActive()){setSymbol(event.target.value);replayUI.instructionPreview=null;renderAccountControls(true);document.getElementById('instructionStatus').textContent='已切换所选股票；原JSON草稿保留，可重新填入当前股票示例并预检。';}});
  document.getElementById('instructionInput').addEventListener('input',()=>{replayUI.instructionPreview=null;renderAccountControls(isReplayActive());});
  document.getElementById('instructionPreview').addEventListener('click',()=>sendExternalInstruction(true));
  document.getElementById('instructionSubmit').addEventListener('click',()=>sendExternalInstruction(false));
  document.getElementById('accountList').addEventListener('click',loadAccountList);
  document.getElementById('accountSelect').addEventListener('change',()=>{document.getElementById('accountRestore').disabled=replayUI.busy||!document.getElementById('accountSelect').value;});
  document.getElementById('accountRestore').addEventListener('click',restoreSelectedAccount);
  document.getElementById('overviewRefresh').addEventListener('click',refreshPaperOverview);
  document.getElementById('overviewNewPortfolio').addEventListener('click',preparePortfolioReplay);
  document.getElementById('overviewContinue').addEventListener('click',()=>openPaperFeature('account'));
  document.getElementById('overviewViewOrders').addEventListener('click',()=>openPaperFeature('orders'));
  document.getElementById('overviewViewInstructions').addEventListener('click',()=>openPaperFeature('instructions'));
  document.getElementById('overviewViewAccounts').addEventListener('click',()=>openPaperFeature('management'));
  document.getElementById('orderNew').addEventListener('click',()=>newReplayOrderDraft());
  document.getElementById('orderEditCancel').addEventListener('click',()=>newReplayOrderDraft());
  document.getElementById('orderShowRemoved').addEventListener('change',event=>{replayUI.showArchivedOrders=!!event.target.checked;clearOrderSelection();});
  for(const [id,key] of [['orderFilterStatus','status'],['orderFilterSymbol','symbol'],['orderFilterSide','side'],['orderFilterSource','source'],['orderFilterFrom','from'],['orderFilterTo','to']])document.getElementById(id).addEventListener('change',event=>{if(replayUI.busy)return;replayUI.orderFilter[key]=event.target.value;clearOrderSelection();});
  document.getElementById('orderFilterQuery').addEventListener('input',event=>{if(replayUI.busy)return;replayUI.orderFilter.query=event.target.value.slice(0,96);clearOrderSelection();});
  document.getElementById('orderFilterReset').addEventListener('click',()=>{if(replayUI.busy)return;replayUI.orderFilter=defaultOrderFilter();replayUI.showArchivedOrders=false;clearOrderSelection();});
  document.getElementById('orderExportJson').addEventListener('click',()=>downloadReplayOrderReport('json'));
  document.getElementById('orderExportCsv').addEventListener('click',()=>downloadReplayOrderReport('csv'));
  document.getElementById('orderSelectVisible').addEventListener('change',event=>{if(replayUI.busy)return;replayUI.selectedOrderIds=event.target.checked?visibleReplayOrders().slice(0,100).map(o=>o.id):[];replayUI.batchPreview=null;renderRecords();});
  document.getElementById('orderSelectionClear').addEventListener('click',clearOrderSelection);
  document.getElementById('orderBatchCancel').addEventListener('click',()=>previewOrderBatch('cancel'));
  document.getElementById('orderBatchArchive').addEventListener('click',()=>previewOrderBatch('archive'));
  document.getElementById('orderBatchRestore').addEventListener('click',()=>previewOrderBatch('restore'));
  document.getElementById('orderBatchExecute').addEventListener('click',submitOrderBatch);
  document.getElementById('orderBatchDismiss').addEventListener('click',()=>{replayUI.batchPreview=null;renderOrderBatchControls();});
  els.tableWrap.addEventListener('change',event=>{
    const id=event.target?.dataset?.orderSelect;if(!id||replayUI.busy)return;
    replayUI.selectedOrderIds=replayUI.selectedOrderIds.filter(i=>i!==id);
    if(event.target.checked&&replayUI.selectedOrderIds.length<100&&visibleReplayOrders().some(o=>o.id===id))replayUI.selectedOrderIds.push(id);
    replayUI.batchPreview=null;
    renderRecords();
  });
  refreshPaperOverview();
  renderWorkspaceMode();
  // Rendering the old records UI only uses server-returned rows and never saves them to browser ledger keys.
}

function renderPaperOverview() {
  const active=!!isReplayActive(),v=active?replayUI.current:replayUI.saved,available=!!v?.available;
  const unknown=!v&&!replayUI.overviewReadAt;
  const loading=replayUI.overviewLoading,failed=!!replayUI.overviewError,locked=paperAuth.required||replayUI.busy||paperUX.acquiring||loading;
  const text=(id,value)=>{document.getElementById(id).textContent=value;};
  const tone=(id,value)=>{document.getElementById(id).dataset.tone=value;};
  const count=(v?.orders||[]).filter(o=>o.status==='待成交').length,receipts=v?.instructions?.receipts||[];
  const asOf=replayUI.overviewReadAt?replayUI.overviewReadAt.toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'';
  text('overviewScope',paperAuth.required?'登录已失效，请重新登录后读取账户；不会删除已保存记录。':failed?(available?'账户读取失败；以下保留上次读取结果，请刷新核实。':'尚未成功读取账户；请检查连接后重试。'):available?(active?'当前已进入历史回放':'当前为行情观察，下列为已保存历史账户')+' · '+(asOf?'账户读取于 '+asOf+'（北京时间）；':'')+'不代表当前市场行情。':loading||unknown?'正在读取当前服务保存的账户；不会生成委托或成交。':'尚无已保存账户；准备所选来源的历史数据后即可新建。');
  text('overviewAccount',available?v.name+(v.accountType==='portfolio'?' · 共用资金':' · '+v.code):failed?'账户暂不可读':loading||unknown?'正在读取':'尚未创建');
  text('overviewAccountDetail',available?'回放日 '+v.date+' · 账户 '+v.id.slice(0,8):'单股或2—10股组合；账户保存在当前服务端');
  text('overviewOrders',available?count+' 笔待处理':'—');
  text('overviewOrdersDetail',available?'累计成交 '+v.trades.length+' 笔 · 预留资金 ¥'+fmt(v.reservedCash):'进入回放后可查看、逐笔撤单或推进撮合');
  text('overviewInstructions',available?(v.instructions?.enabled?'接收已开启':'接收已关闭'):'待账户就绪');
  text('overviewInstructionsDetail',available?(v.accountType==='portfolio'?'组合逐股指令 · ':'')+receipts.length+' 条回执 · '+receipts.filter(r=>r.accepted).length+' 条接收 / '+receipts.filter(r=>!r.accepted).length+' 条拒绝':'预检 → 提交 → 模拟委托 → 成交回执');
  const integrity=v?.integrity;
  text('overviewIntegrity',paperAuth.required?'请先登录':failed?'状态待刷新':available?(integrity?.ok===true?'核对通过':integrity?.ok===false?'发现账本异常':'待完成核对'):'待账户就绪');
  text('overviewIntegrityDetail',failed?'读取失败时不沿用正常标记':available&&integrity?.ok===false?integrity.errors.join('；'):'余额、持仓、流水及快照 · 可恢复历史账户与导出');
  tone('overviewAccountCard',failed?'warn':'neutral');tone('overviewOrderCard',count?'warn':'neutral');
  tone('overviewInstructionCard',v?.instructions?.enabled?'ok':'neutral');tone('overviewIntegrityCard',failed?'warn':integrity?.ok===true?'ok':integrity?.ok===false?'error':'neutral');
  document.getElementById('overviewRefresh').disabled=replayUI.busy||paperUX.acquiring||loading;
  document.getElementById('overviewNewPortfolio').disabled=locked;
  document.getElementById('overviewContinue').disabled=locked||!available||failed;
  document.getElementById('overviewContinue').textContent=active?'当前账户已打开':'继续该账户回放';
  document.getElementById('overviewViewOrders').disabled=locked||!available||failed;
  document.getElementById('overviewViewInstructions').disabled=locked||!available||failed;
  document.getElementById('overviewViewAccounts').disabled=locked;
  const notice=failed?replayUI.overviewError:available&&v.recovery?'当前为编号修复副本，原账户完整保留。现有 '+count+' 笔未成交挂单，请在委托区核对后再决定是否推进。':available&&integrity?.ok===false?'账本异常已阻止继续委托与推进；可查看历史账户或导出记录核查。':'';
  text('overviewNotice',notice);document.getElementById('overviewNotice').hidden=!notice;
}
async function refreshPaperOverview() {
  if(replayUI.busy||replayUI.overviewLoading||paperUX.acquiring)return false;
  replayUI.overviewLoading=true;const epoch=replayUI.overviewEpoch;renderPaperOverview();
  try {
    const v=await replayRequest('state',null,{timeoutMs:8000});if(epoch!==replayUI.overviewEpoch)return false;
    replayUI.saved=v;replayUI.overviewReadAt=new Date();replayUI.overviewError=null;paperUX.hasReplay=!!v.available;
    if(isReplayActive()&&v.available)applyReplay(v);
    renderWorkspaceMode();return true;
  }catch(e){if(epoch===replayUI.overviewEpoch)replayUI.overviewError=e.message;return false;}
  finally{replayUI.overviewLoading=false;renderPaperOverview();}
}
async function openPaperFeature(feature) {
  if(replayUI.busy||paperUX.acquiring||replayUI.overviewLoading)return;
  if(feature==='management') {
    paperUX.intent='replay';renderReplayControls();document.getElementById('accountManagement').open=true;
    await loadAccountList();document.getElementById('accountManagement').scrollIntoView?.({behavior:'smooth',block:'center'});return;
  }
  if(!isReplayActive())await restoreReplay();
  if(!isReplayActive())return;
  if(feature==='instructions'){document.getElementById('externalInstructions').open=true;document.getElementById('externalInstructions').scrollIntoView?.({behavior:'smooth',block:'center'});}
  else if(feature==='orders'){setTab('ord');document.getElementById('executionDock').scrollIntoView?.({behavior:'smooth',block:'center'});}
  else document.getElementById('replayWorkflow').scrollIntoView?.({behavior:'smooth',block:'center'});
}

function renderAccountControls(active) {
  const v=replayUI.current,healthy=v?.integrity?.ok!==false;
  document.getElementById('externalInstructions').hidden=!active;
  document.getElementById('accountIntegrity').textContent=active?(healthy?'账本核对通过：现金、持仓、成交、流水及固定快照一致。':'账本核对异常，已阻止委托与推进：'+v.integrity.errors.join('；')):'进入回放后显示账本核对结果。';
  document.getElementById('accountExport').hidden=!active;
  document.getElementById('accountList').disabled=replayUI.busy;
  document.getElementById('accountRestore').disabled=replayUI.busy||!document.getElementById('accountSelect').value;
  if(!active)return;
  if(!healthy)for(const id of ['replayStep','strategyToggle','strategyEvaluate'])document.getElementById(id).disabled=true;
  const channel=v.instructions||{enabled:false,receipts:[]};
  const eligible=!replayUI.busy&&healthy;
  const symbolSelect=document.getElementById('instructionSymbol'),codes=v.codes||[v.code],symbolKey=JSON.stringify([v.id,codes,v.valuations?.map(p=>[p.code,p.stale])]);
  if(symbolSelect.dataset.key!==symbolKey){symbolSelect.innerHTML=codes.map(code=>'<option value="'+esc(code)+'">'+esc(v.feed.symbols.find(s=>s.code===code)?.name||code)+' '+esc(code)+(v.valuations?.find(p=>p.code===code)?.stale?'（当日缺数据）':'')+'</option>').join('');symbolSelect.dataset.key=symbolKey;}
  symbolSelect.value=state.code;symbolSelect.disabled=!eligible;
  document.getElementById('instructionRiskSummary').textContent=(v.accountType==='portfolio'?'组合账户：逐股接收，每股已有挂单时不叠加；其他股票共用资金。':'单股账户：已有挂单时不叠加。')+'可用 ¥'+fmt(v.availableCash)+'，已预留 ¥'+fmt(v.reservedCash)+'。单次买入含费预算≤当前权益20%；默认关闭，不会主动拉取策略或推进日期。';
  document.getElementById('instructionToggle').textContent=channel.enabled?'关闭接收并撤销外部挂单':'开启外部指令接收';
  document.getElementById('instructionToggle').disabled=!eligible;
  document.getElementById('instructionTemplate').disabled=!eligible||!!v.valuations?.find(p=>p.code===state.code)?.stale;
  document.getElementById('instructionInput').disabled=!eligible;
  document.getElementById('instructionPreview').disabled=!eligible;
  const p=replayUI.instructionPreview;
  document.getElementById('instructionSubmit').disabled=!eligible||!channel.enabled||!p?.accepted||p.account!==v.id||p.revision!==v.revision||p.selectedCode!==state.code||p.text!==document.getElementById('instructionInput').value;
  const rows=[...channel.receipts].reverse();
  document.getElementById('instructionReceipts').innerHTML=rows.length?'<table><thead><tr><th>指令 / 策略</th><th>股票 / 意图</th><th>信号日</th><th>接收结果</th><th>委托 / 成交</th></tr></thead><tbody>'+rows.map(r=>'<tr><td>'+esc(r.id)+'<small>'+esc(r.instruction.strategy_id)+' / '+esc(r.instruction.strategy_version)+'</small></td><td>'+esc(r.instruction.code)+'<small>'+esc(r.instruction.side==='buy'?'买入':'卖出')+' '+r.instruction.quantity+'股 @'+fmt(r.instruction.limit_price)+'</small></td><td>'+esc(r.instruction.signal_date)+'</td><td>'+esc(r.accepted?'已接收':'已拒绝')+'<small>'+esc(r.reason)+'</small>'+(r.risk?'<small>当时可用 ¥'+fmt(r.risk.availableCash)+'；单次上限 ¥'+fmt(r.risk.maxEntryBudget)+'</small>':'')+'</td><td>'+esc(r.orderStatus||'未生成委托')+(r.fillDate?'<small>'+esc(r.fillDate)+' @'+fmt(r.fillPrice)+'</small>':'')+(r.orderNote?'<small>'+esc(r.orderNote)+'</small>':'')+'</td></tr>').join('')+'</tbody></table>':'<p>尚无外部指令回执。接收状态：'+(channel.enabled?'已开启':'关闭')+'。</p>';
}
function fillInstructionTemplate() {
  if(!isReplayActive()||replayUI.busy)return;
  const v=replayUI.current;
  document.getElementById('instructionInput').value=JSON.stringify({schema:'paper.order.v1',instruction_id:'demo-'+state.code+'-'+Date.now(),strategy_id:'external-demo',strategy_version:'v1',signal_id:'signal-'+state.code+'-'+v.date,mode:'historical',code:state.code,signal_date:v.date,data_hash:v.dataHash,side:'buy',order_type:'limit',limit_price:v.feed.symbols.find(s=>s.code===state.code).quote.last,quantity:100},null,2);
  replayUI.instructionPreview=null;renderAccountControls(true);
  document.getElementById('instructionStatus').textContent='已填入示例，尚未提交；请检查数量、价格和策略标识，再预检。';
}
async function sendExternalInstruction(preview) {
  if(!isReplayActive()||replayUI.busy)return false;
  const v=replayUI.current,text=document.getElementById('instructionInput').value,p=replayUI.instructionPreview;
  if(!preview&&(!p?.accepted||p.account!==v.id||p.revision!==v.revision||p.selectedCode!==state.code||p.text!==text)){document.getElementById('instructionStatus').textContent='内容、所选股票或账户已变化，请重新预检。';return false;}
  replayUI.busy=true;renderReplayControls();
  try {
    const result=await replayRequest(preview?'instruction-preview':'instruction-submit',{account_id:v.id,expected_revision:v.revision,instruction:JSON.parse(text)});
    if(preview)replayUI.instructionPreview={account:v.id,revision:result.revision,text,selectedCode:state.code,accepted:result.instructionReceipt.accepted};
    else {replayUI.instructionPreview=null;applyReplay(result);}
    const receipt=result.instructionReceipt;
    document.getElementById('instructionStatus').textContent=(preview?'预检（未下单）：':result.duplicate?'重复提交，返回原回执：':'提交回执：')+receipt.instruction.code+' · '+receipt.reason+(receipt.risk?'；当时可用 ¥'+fmt(receipt.risk.availableCash)+'，单次含费入场上限 ¥'+fmt(receipt.risk.maxEntryBudget):'');
    return result.instructionReceipt.accepted;
  }catch(e){replayUI.instructionPreview=null;document.getElementById('instructionStatus').textContent=e.message+'；可继续上次回放核对账户。';return false;}
  finally{replayUI.busy=false;renderReplayControls();}
}
async function loadAccountList() {
  if(replayUI.busy)return;
  replayUI.busy=true;renderReplayControls();
  try {
    const data=await replayRequest('accounts');replayUI.accountIndex=data;
    document.getElementById('accountSelect').innerHTML='<option value="">选择已保存账户</option>'+data.accounts.map(a=>'<option value="'+esc(a.id)+'"'+(a.integrity.ok?'':' disabled')+'>'+esc(a.code||'异常账户')+' '+esc(a.name||'')+' · '+esc(a.date||'')+' · '+esc(a.id.slice(0,8))+(a.id===data.activeId?'（当前）':'')+(a.integrity.ok?'':'（核对异常）')+'</option>').join('');
    document.getElementById('accountSelect').value='';
    document.getElementById('accountManageStatus').textContent='已找到 '+data.accounts.length+' 个历史账户；异常账户不可恢复。恢复会暂停自动通道，手工挂单保留。';
  }catch(e){document.getElementById('accountManageStatus').textContent=e.message;}
  finally{replayUI.busy=false;renderReplayControls();}
}
async function restoreSelectedAccount() {
  const id=document.getElementById('accountSelect').value;
  if(!id||replayUI.busy)return;
  replayUI.busy=true;renderReplayControls();
  try {
    const index=replayUI.accountIndex;if(!index)throw Error('请先加载历史账户');
    applyReplay(await replayRequest('restore',{account_id:id,expected_id:index.activeId,expected_revision:index.activeRevision}));
    replayUI.accountIndex.activeId=id;replayUI.accountIndex.activeRevision=replayUI.current.revision;replayUI.instructionPreview=null;
    document.getElementById('accountManageStatus').textContent='已恢复所选历史账户；内置策略和外部接收均已暂停。';
  }catch(e){document.getElementById('accountManageStatus').textContent=e.message;}
  finally{replayUI.busy=false;renderReplayControls();}
}

function renderStrategyControls(active) {
  const section=document.getElementById('replayStrategy');section.hidden=!active||replayUI.current?.accountType==='portfolio';
  if(!active||replayUI.current?.accountType==='portfolio')return;
  const strategy=replayUI.current.strategy||{enabled:false,logs:[]};
  document.getElementById('replayStrategySelect').value=strategy.id||'ma5-20.v1';
  document.getElementById('replayStrategySelect').disabled=replayUI.busy;
  document.getElementById('strategyToggle').disabled=replayUI.busy;
  document.getElementById('strategyToggle').textContent=strategy.enabled?'暂停策略并撤销策略挂单':'启用示例策略';
  document.getElementById('strategyEvaluate').disabled=replayUI.busy||!strategy.enabled||!replayUI.current.remaining;
  document.getElementById('strategyState').textContent=(strategy.enabled?'已启用 · 仅回放':'未启用 / 已暂停')+(strategy.lastDate?' · 已评估至 '+strategy.lastDate:'');
  const logs=[...(strategy.logs||[])].reverse();
  document.getElementById('strategyLogs').innerHTML=logs.length?'<table><thead><tr><th>信号日</th><th>信号</th><th>MA5 / MA20</th><th>风控与原因</th><th>委托 / 成交</th></tr></thead><tbody>'+logs.map(log=>
    '<tr><td>'+esc(log.date)+'</td><td>'+esc({BUY:'买入',SELL:'卖出',HOLD:'保持'}[log.signal]||log.signal)+'</td><td>'+fmt(log.fast)+' / '+fmt(log.slow)+'</td><td>'+esc(({queued:'已通过并排队',blocked:'风控阻止',hold:'无需委托'})[log.status]||log.status)+' · '+esc(log.reason)+'<small>输入'+esc(log.visibleBars)+'根；可用¥'+fmt(log.risk.availableCash)+'，入场上限¥'+fmt(log.risk.maxEntryBudget)+'</small></td><td>'+esc(log.orderStatus||'—')+(log.qty?' · '+esc(log.qty)+'股 @'+fmt(log.limitPrice):'')+(log.fillDate?'<small>'+esc(log.fillDate)+' 开盘模型 @'+fmt(log.fillPrice)+'</small>':'')+(log.orderNote?'<small>'+esc(log.orderNote)+'</small>':'')+'</td></tr>'
  ).join('')+'</tbody></table>':'<p>尚无策略评估记录。启用后可先评估当前日，再推进撮合。</p>';
}

function renderPortfolioControls(active) {
  const v=replayUI.current,multi=active&&v.accountType==='portfolio';
  document.getElementById('portfolioSetup').hidden=active;
  document.getElementById('portfolioAccount').hidden=!multi;
  document.getElementById('replayStep').textContent=multi?'推进组合下一日并撮合':'推进下一日并撮合';
  if(!active) {
    const supported=selectedReplaySourceReady()&&!paperAuth.required;
    const codes=supported?availableReplayCodes():[],selected=replayUI.portfolioSelection.filter(c=>codes.includes(c));replayUI.portfolioSelection=selected;
    const query=document.getElementById('portfolioStockFilter').value.trim().toLowerCase(),visible=codes.filter(c=>(c+' '+market.get(c).name).toLowerCase().includes(query));
    const key=JSON.stringify([codes,selected,query,replayUI.busy,paperUX.acquiring]);
    if(replayUI.portfolioPickerKey!==key){
      document.getElementById('portfolioStockPicker').innerHTML=supported?(visible.length?visible.map(code=>'<label><input type="checkbox" data-portfolio-code="'+esc(code)+'"'+(selected.includes(code)?' checked':'')+(replayUI.busy||paperUX.acquiring?' disabled':'')+'><span>'+esc(market.get(code).name)+'<small>'+esc(code)+'</small></span></label>').join(''):'<p>没有符合搜索条件且历史足够的股票。清除搜索或从全A股票库载入更多股票后重试。</p>'):'<p>请选择全A合并历史或独立历史日线，准备数据后再选择组合股票。</p>';
      replayUI.portfolioPickerKey=key;
    }
    document.getElementById('portfolioSelectionStatus').textContent='已选 '+selected.length+' / 10 只 · 共用100万元模拟资金';
    document.getElementById('portfolioPoolStatus').textContent=supported?'当前来源：'+codes.length+'只可开户 / '+(CFG.meta.requested||market.size)+'只配置股票；已读到'+market.size+'只历史。单个组合可选2—10只；“选用常见股票”只是快捷选择。':'准备所选来源的历史日线后，这里会显示可选股票数量；来源中至少25根过去日线的普通A股才可开户。';
    document.getElementById('portfolioStockFilter').disabled=!supported||replayUI.busy||paperUX.acquiring;
    document.getElementById('portfolioClearSelection').disabled=!selected.length||replayUI.busy||paperUX.acquiring;
    document.getElementById('portfolioDefaults').disabled=!supported||replayUI.busy||paperUX.acquiring;
    document.getElementById('portfolioBegin').disabled=!supported||replayUI.busy||paperUX.acquiring||selected.length<2||selected.length>10;
    document.getElementById('replaySourceHint').textContent='开户来源：'+(CFG?.meta?.mode===bridge.source?CFG.meta.source:bridge.source==='tdx-history'?'通达信历史日线':'新浪独立历史日线')+'；同一账户只使用该来源的不复权固定快照。选择2—10只共用100万元模拟资金，已有账户保留。';
  }
  if(!multi)return;
  document.getElementById('portfolioAccountSummary').textContent=v.codes.length+'只 · 统一回放日 '+v.date+' · 可用 ¥'+fmt(v.availableCash)+' · 预留 ¥'+fmt(v.reservedCash);
  document.getElementById('portfolioPositions').innerHTML='<table><thead><tr><th>股票 / 看图</th><th>持仓</th><th>当日可卖 / 次日可委托</th><th>持仓市值</th><th>估值日期 / 委托状态</th></tr></thead><tbody>'+v.valuations.map(stock=>{
    const p=v.positions[stock.code];return '<tr><td><button type="button" data-portfolio-select="'+esc(stock.code)+'" aria-pressed="'+String(stock.code===state.code)+'">'+esc(stock.name)+' '+esc(stock.code)+'</button></td><td>'+p.qty+'股</td><td>'+p.availableToday+' / '+p.nextDayOrderable+'股</td><td>¥'+fmt(p.marketValue)+'</td><td>'+esc(p.valuationDate)+(p.stale?' · 旧价估值 / 禁止委托':' · 当日数据')+'</td></tr>';
  }).join('')+'</tbody></table>';
  document.getElementById('portfolioAccountHint').textContent='当前账户固定为'+v.codes.length+'只股票；需要更换或增加股票时，可点上方“退出当前账户”后重新选股开户。原账户、持仓与挂单保留。'+(v.valuations.some(i=>i.stale)?'当前存在行情缺口，相关股票禁止委托；持仓按标注日期估值，有持仓旧价时阻止新增策略买入。':'当前各股均有该组合日行情。');
}
async function beginPortfolioReplay() {
  if(paperAuth.required||replayUI.busy||paperUX.acquiring||!selectedReplaySourceReady()||replayUI.portfolioSelection.length<2||replayUI.portfolioSelection.length>10)return false;
  replayUI.busy=true;renderReplayControls();
  try {
    const old=await replayRequest('state');
    applyReplay(await replayRequest('begin',{source:bridge.source,codes:[...replayUI.portfolioSelection],expected_id:old.id,expected_revision:old.revision}));
    document.getElementById('portfolioSetup').open=false;return true;
  }catch(e){replayUI.error=e.message;document.getElementById('replayStatus').textContent=e.message;return false;}
  finally{replayUI.busy=false;renderReplayControls();}
}
async function preparePortfolioReplay() {
  if(paperAuth.required||replayUI.busy||paperUX.acquiring||replayUI.overviewLoading)return;
  if(isReplayActive()){replayUI.active=false;loadAcc();}
  paperUX.intent='replay';replayUI.error=null;
  const ready=selectedReplaySourceReady();
  if(!replaySourceIds.includes(bridge.source)){bridge.source=preferredReplaySource();bridge.generation++;}
  document.getElementById('marketSource').value=bridge.source;
  document.getElementById('portfolioSetup').open=true;renderReplayControls();
  if(!ready)await refreshSaved();
  document.getElementById('portfolioSetup').scrollIntoView?.({behavior:'smooth',block:'center'});
}

function renderOrderEditor() {
  const editor=replayUI.orderEditor,v=replayUI.current;
  const stale=editor&&(editor.accountId!==v.id||editor.revision!==v.revision||editor.code!==state.code||editor.side!==state.side);
  document.getElementById('orderEditCancel').hidden=!editor;
  document.getElementById('orderEditCancel').disabled=replayUI.busy;
  document.getElementById('orderNew').disabled=replayUI.busy;
  document.getElementById('orderShowRemoved').disabled=replayUI.busy;
  renderOrderBatchControls();
  document.getElementById('orderEditor').dataset.mode=editor?'amend':'new';
  document.getElementById('orderEditorStatus').textContent=editor?(stale?'账户版本、股票或方向已变化，请退出改单后重新选择。':'修改挂单 '+editor.code+'：仅改价格和数量，保存后撤旧建新、重新排队；原单保留。'):'新建挂单：提交后预留资金或股票，等待下一数据日撮合。';
  if(editor){els.btnSubmit.textContent='保存修改（撤旧建新）';if(stale)els.btnSubmit.disabled=true;}
}

function visibleReplayOrders() {
  return filterReplayOrderRows(acc.orders,replayUI.orderFilter,replayUI.showArchivedOrders);
}
function clearOrderSelection() {if(replayUI.busy)return;replayUI.selectedOrderIds=[];replayUI.batchPreview=null;renderRecords();}
function renderOrderBatchControls() {
  const active=!!isReplayActive(),visible=visibleReplayOrders(),available=new Set(visible.map(o=>o.id));
  replayUI.selectedOrderIds=replayUI.selectedOrderIds.filter(id=>available.has(id));
  const selected=visible.filter(o=>replayUI.selectedOrderIds.includes(o.id)),locked=!active||replayUI.busy;
  document.getElementById('orderBatchControls').hidden=!active||state.tab!=='ord';
  document.getElementById('orderSelectedCount').textContent='已选'+selected.length+'笔 / 当前'+visible.length+'笔（每次最多100笔）';
  const all=document.getElementById('orderSelectVisible');all.checked=visible.length>0&&selected.length===visible.length;all.indeterminate=selected.length>0&&selected.length<visible.length;all.disabled=locked||!visible.length;
  document.getElementById('orderSelectionClear').disabled=locked||!selected.length;
  document.getElementById('orderBatchCancel').disabled=locked||!selected.length||selected.some(o=>o.archived||o.status!=='待成交');
  document.getElementById('orderBatchArchive').disabled=locked||!selected.length||selected.some(o=>o.archived);
  document.getElementById('orderBatchRestore').disabled=locked||!selected.length||selected.some(o=>!o.archived);
  for(const id of ['orderFilterStatus','orderFilterSymbol','orderFilterSide','orderFilterSource','orderFilterFrom','orderFilterTo','orderFilterQuery','orderFilterReset','orderShowRemoved'])document.getElementById(id).disabled=locked;
  document.getElementById('orderShowRemoved').disabled=locked||replayUI.orderFilter.status==='archived';
  document.getElementById('orderShowRemoved').checked=replayUI.showArchivedOrders||replayUI.orderFilter.status==='archived';
  for(const [id,key] of [['orderFilterStatus','status'],['orderFilterSide','side'],['orderFilterSource','source'],['orderFilterFrom','from'],['orderFilterTo','to'],['orderFilterQuery','query']])document.getElementById(id).value=replayUI.orderFilter[key]??(key==='from'||key==='to'||key==='query'?'':'all');
  const invalid=!!orderFilterError(replayUI.orderFilter);
  document.getElementById('orderExportJson').disabled=locked||invalid;
  document.getElementById('orderExportCsv').disabled=locked||invalid;
  const symbol=document.getElementById('orderFilterSymbol'),codes=active?(replayUI.current.codes||[replayUI.current.code]):[];
  const key=JSON.stringify(codes);if(symbol.dataset.codes!==key){symbol.innerHTML='<option value="all">全部股票</option>'+codes.map(code=>'<option value="'+esc(code)+'">'+esc(market.get(code)?.name||code)+' '+esc(code)+'</option>').join('');symbol.dataset.codes=key;}
  symbol.value=replayUI.orderFilter.symbol;
  const preview=replayUI.batchPreview;
  const valid=!!(active&&preview&&preview.accountId===replayUI.current.id&&preview.revision===replayUI.current.revision&&JSON.stringify(preview.orderIds)===JSON.stringify(replayUI.selectedOrderIds));
  document.getElementById('orderBatchReview').hidden=!valid;
  document.getElementById('orderBatchExecute').disabled=locked||!valid;
  document.getElementById('orderBatchDismiss').disabled=replayUI.busy;
  if(valid) {
    const label={cancel:'撤单',archive:'删除',restore:'恢复记录'}[preview.operation];
    document.getElementById('orderBatchReviewTitle').textContent='本批'+label+' · '+preview.count+'笔 · 回放日 '+preview.date;
    const shares=Object.entries(preview.releasedShares).map(([code,qty])=>code+' '+qty+'股').join('；');
    document.getElementById('orderBatchImpact').textContent='待成交 '+preview.pendingCount+'笔 / 已结束 '+preview.endedCount+'笔；预计释放资金 ¥'+fmt(preview.releasedCash)+'；操作后可用资金 ¥'+fmt(preview.afterAvailableCash)+(shares?'；释放股票预留：'+shares:'')+'。'+preview.note;
    document.getElementById('orderBatchPreviewRows').innerHTML='<table><thead><tr><th>股票</th><th>方向</th><th>限价 / 数量</th><th>原状态 → 操作后</th></tr></thead><tbody>'+preview.rows.map(row=>'<tr><td>'+esc(row.name)+' '+esc(row.code)+'</td><td>'+esc(row.side==='buy'?'买入':'卖出')+'</td><td>'+fmt(row.price)+' / '+row.qty+'股</td><td>'+esc(row.beforeStatus)+' → '+esc(row.afterStatus)+(row.afterArchived?'（隐藏记录）':'')+'</td></tr>').join('')+'</tbody></table>';
    document.getElementById('orderBatchExecute').textContent='执行本批'+label+'（'+preview.count+'笔）';
  }
}
async function previewOrderBatch(operation) {
  if(!isReplayActive()||replayUI.busy)return false;
  const ids=[...replayUI.selectedOrderIds];if(!ids.length)return false;
  const v=replayUI.current;replayUI.busy=true;replayUI.batchPreview=null;renderReplayControls();
  try {
    const response=await replayRequest('action',{action:'preview-batch-orders',operation,order_ids:ids,id:v.id,expected_revision:v.revision});
    if(replayUI.current.id!==v.id||replayUI.current.revision!==v.revision)throw Error('账户已变化，请重新选择并预览');
    replayUI.batchPreview=response.batchPreview;
    document.getElementById('orderManagementStatus').textContent='预览已生成，尚未修改任何挂单或资金。';return true;
  }catch(e){document.getElementById('orderManagementStatus').textContent=e.message;return false;}
  finally{replayUI.busy=false;renderReplayControls();if(replayUI.batchPreview)document.getElementById('orderBatchReview').scrollIntoView?.({behavior:'smooth',block:'center'});}
}
async function submitOrderBatch() {
  if(!isReplayActive()||replayUI.busy)return false;
  const p=replayUI.batchPreview,v=replayUI.current;
  if(!p||p.accountId!==v.id||p.revision!==v.revision||JSON.stringify(p.orderIds)!==JSON.stringify(replayUI.selectedOrderIds)){document.getElementById('orderManagementStatus').textContent='选择或账户已变化，请重新预览。';return false;}
  const ok=await replayAction({action:'batch-orders',operation:p.operation,order_ids:p.orderIds},{expectedRevision:p.revision});
  replayUI.batchPreview=null;
  if(ok){replayUI.orderEditor=null;clearOrderSelection();document.getElementById('orderManagementStatus').textContent=replayUI.current.lastAction;}
  renderReplayControls();return ok;
}
function renderOrderOperationLog(active) {
  const panel=document.getElementById('orderOperationsPanel');panel.hidden=!active;
  if(!active)return;
  const rows=replayUI.current.orderOperations||[],labels={new:'新建',amend:'改单',cancel:'撤单',archive:'删除记录',restore:'恢复显示'};
  document.getElementById('orderOperationsSummary').textContent='委托操作记录 · '+rows.length+'条（展示最近30条）';
  document.getElementById('orderOperationsLog').innerHTML=rows.length?'<table><thead><tr><th>记录时间 / 回放日</th><th>操作</th><th>范围</th><th>预留资金变化</th><th>记录版本</th></tr></thead><tbody>'+rows.slice(-30).reverse().map(row=>'<tr><td>'+esc(new Date(row.at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}))+'<small>回放日 '+esc(row.date)+'</small></td><td>'+esc(labels[row.operation]||row.operation)+'</td><td>'+row.count+'笔 · '+esc([...new Set(row.rows.map(r=>r.code))].join(' / '))+'<small>'+esc(row.orderIds.map(id=>id.slice(-8)).join(' / '))+'</small></td><td>'+fmtSigned(row.releasedCash)+'<small>操作后可用 ¥'+fmt(row.afterAvailableCash)+'</small></td><td>v'+row.resultRevision+'</td></tr>').join('')+'</tbody></table>':'<p>本版本尚无委托管理操作。旧历史不补造，后续操作记录会保存在账户中并随账本导出。</p>';
}

function viewReplayOrderDetail(id) {
  if(!isReplayActive()||replayUI.busy)return false;
  if(!replayUI.current.orders.some(o=>o.id===id))return false;
  replayUI.orderDetailId=id;renderReplayOrderDetail(true);document.getElementById('orderDetailsPanel').open=true;
  document.getElementById('orderDetailsPanel').scrollIntoView?.({behavior:'smooth',block:'center'});return true;
}
function renderReplayOrderDetail(active) {
  const panel=document.getElementById('orderDetailsPanel'),v=replayUI.current;
  panel.hidden=!active||!replayUI.orderDetailId;if(panel.hidden)return;
  const detail=buildReplayOrderDetails(v,replayUI.orderDetailId),o=detail.order,source={manual:'手工委托',strategy:'内置策略',external:'外部指令'}[detail.source];
  document.getElementById('orderDetailsTitle').textContent=o.name+' '+o.code+' · '+o.status+(o.archived?' / 已删除':'')+' · 委托详情与改单记录';
  const fields=[['委托编号',o.id],['来源',source],['信号/委托日',o.submittedDate],['方向与原限价数量',(o.side==='buy'?'买入':'卖出')+' · '+fmt(o.price)+'元 / '+o.qty+'股'],['当前资金预留','¥'+fmt(o.reserve)],['说明',o.note||'—'],['策略 / 信号',o.strategyId?o.strategyId+' / '+(o.signalId||'—'):'无策略关联'],['外部指令',o.instructionId||'无外部指令']];
  document.getElementById('orderDetailsContent').innerHTML='<dl class="order-detail-facts">'+fields.map(([key,value])=>'<div><dt>'+esc(key)+'</dt><dd>'+esc(value)+'</dd></div>').join('')+'</dl><h4>原单与改单链（按建立顺序）</h4><table><thead><tr><th>委托编号</th><th>委托日</th><th>原限价 / 数量</th><th>当前状态</th></tr></thead><tbody>'+detail.chain.map(r=>'<tr><td>'+esc(r.id)+'</td><td>'+esc(r.submittedDate)+'</td><td>'+fmt(r.price)+'元 / '+r.qty+'股</td><td>'+esc(r.status)+(r.archived?' / 已删除':'')+'</td></tr>').join('')+'</tbody></table><h4>关联成交</h4>'+(detail.trades.length?'<p>'+detail.trades.map(t=>esc(t.date)+' '+esc(t.code)+' '+t.qty+'股 @'+fmt(t.price)+'；费用 ¥'+fmt(t.fee)).join('<br>')+'</p>':'<p>该改单链尚无成交。</p>')+'<h4>关联操作记录</h4>'+(detail.operations.length?'<p>'+detail.operations.map(log=>esc(new Date(log.at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}))+' · '+esc({new:'新建',amend:'改单',cancel:'撤单',archive:'删除',restore:'恢复显示'}[log.operation])+' · v'+log.resultRevision+' · 整次操作'+log.count+'笔，释放预留 ¥'+fmt(log.releasedCash)).join('<br>')+'</p>':'<p>没有本版本的操作记录，旧历史不补造。</p>');
}
function currentReplayOrderReport(format) {
  if(!isReplayActive()||replayUI.busy)throw Error('请先进入历史模拟账户，再导出委托报表');
  return buildReplayOrderReport(replayUI.current,replayUI.orderFilter,replayUI.showArchivedOrders,{format});
}
function downloadReplayOrderReport(format) {
  let url=null;
  try {
    const report=currentReplayOrderReport(format),v=replayUI.current;
    url=URL.createObjectURL(new Blob([report.content],{type:report.mime}));
    const link=document.createElement('a');link.href=url;link.download='paper-orders-'+v.id.slice(0,8)+'-v'+v.revision+'-'+v.date+'.'+report.extension;link.click();
    document.getElementById('orderManagementStatus').textContent='已生成当前筛选'+report.count+'笔委托的'+format.toUpperCase()+'报表（账户v'+v.revision+'）；仅导出，不修改账本。'+(format==='csv'?'股票代码请按文本导入，JSON保留六位代码。':'');
    return true;
  }catch(e){document.getElementById('orderManagementStatus').textContent='导出未完成：'+e.message;return false;}
  finally{if(url)setTimeout(()=>URL.revokeObjectURL(url),1000);}
}
function newReplayOrderDraft(fromOrderId) {
  if(!isReplayActive()||replayUI.busy)return false;
  const order=fromOrderId?replayUI.current.orders.find(o=>o.id===fromOrderId):null;
  if(fromOrderId&&!order){toast('原委托不存在，请刷新');return false;}
  replayUI.orderEditor=null;
  if(order){setSymbol(order.code);setSide(order.side);}
  state.mkt=false;els.inpPrice.value=String(order?order.price:market.get(state.code).last);els.inpQty.value=String(order?order.qty:100);
  updateEstimate();setTab('ord');renderReplayControls();
  document.getElementById('orderManagementStatus').textContent=order?'已用原价量填入新挂单草稿，尚未提交；将按当前回放日重新检查。':'已准备新挂单，填写价格和数量后提交。';
  document.getElementById('orderEditor').scrollIntoView?.({behavior:'smooth',block:'center'});return true;
}
function editReplayOrder(orderId) {
  if(!isReplayActive()||replayUI.busy)return false;
  const v=replayUI.current,order=v.orders.find(o=>o.id===orderId);
  if(!order||order.status!=='待成交'||order.archived||order.strategyId||order.instructionId){toast('请选择未删除的手工待成交挂单；其他记录可撤单或以此新建');return false;}
  replayUI.orderEditor=null;setSymbol(order.code);setSide(order.side);state.mkt=false;
  els.inpPrice.value=String(order.price);els.inpQty.value=String(order.qty);
  replayUI.orderEditor={accountId:v.id,revision:v.revision,orderId,code:order.code,side:order.side};
  updateEstimate();setTab('ord');renderReplayControls();document.getElementById('orderEditor').scrollIntoView?.({behavior:'smooth',block:'center'});return true;
}
async function manageReplayOrderRecord(action,orderId) {
  if(!isReplayActive()||replayUI.busy||!['archive-order','restore-order'].includes(action))return false;
  const ok=await replayAction({action,order_id:orderId});
  if(ok){
    if(replayUI.orderEditor?.orderId===orderId)replayUI.orderEditor=null;
    renderReplayControls();setTab('ord');document.getElementById('orderManagementStatus').textContent=replayUI.current.lastAction;
  }
  return ok;
}
