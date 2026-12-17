/* Local paper desk: all mutations retain a stable request until acknowledged. */
(()=>{
  'use strict';
  const $=id=>document.getElementById(id),key='mquant.paper.desk.pending.v1',setupKey='mquant.paper.setup-input.v1',api='/paper/api/desk/';
  const embedded=document.documentElement?.dataset.embedded==='true'&&window.parent!==window;
  const postPlatform=value=>{if(embedded)window.parent.postMessage(value,window.location.origin);};
  let state={available:false},index={accounts:[]},busy=false,pending=null,amendId=null,refreshing=false,live={running:false,active:false},intraday={running:false,active:false},collection={enabled:false},renderedAccount=null,quotePage=0;
  const quotePageSize=8;
  let workspaceTab='flow',workspaceSelected=null,workspaceStockPage=0,workspaceRenderedId=null,workspaceListMarkup='',workspaceAccountsLoaded=false,activityAccountsExpanded=false;
  let analyzingVersion=null,setupDraft=null,setupSignal=null,setupVersion=0,setupSourceVersion=0,setupAutoName='',setupScreenId=null,screen={running:false,result:null},screenRequest=null,screenReading=false,screenRenderedId=null,screenDisplayedId=null;
  const screenResult=()=>screenDisplayedId&&screen.lastUsableResult?.id===screenDisplayedId?screen.lastUsableResult:screen.result;
  let setupAutoAllocation='',setupAutoTargets='',setupAllocationManual=false,setupApplied=null;
  let showDeleted=false,confirmDelete=null,deskQuery='',feedbackFor=null,deskGeneration=0,freshSetup=false;
  let setupAccountId=null,setupUserEdited=false,setupCatalog={strategies:[]};
  let strategyDataReading=false,strategyDataAt=0,strategyDataAccount=null;
  const hasSetupSource=()=>!!(setupScreenId||setupSignal||$('setupStrategy').value);
  const setupFields=['setupName','setupMode','initialCash','setupProvider','setupTargets','setupAllocation'];
  const apiError=(response,body)=>Object.assign(Error(response.status===401?'登录会话已过期，请重新登录平台后重试。':body.error||body.message||'请求失败'),{status:response.status});
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const quotePair=q=>[q?.quoteSource,q?.crossCheckProvider].filter(Boolean)
    .map(p=>({sina:'新浪',tencent:'腾讯',eastmoney:'东方财富',tdx:'通达信'})[p]||p).join('＋');
  const money=v=>Number.isFinite(v)?v.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}):'—';
  const date=v=>v?new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'—';
  const rid=()=>crypto.randomUUID();
  const open=o=>['待成交','部分成交'].includes(o.status);
  const notice=(text,bad=false)=>{$('notice').textContent=text;$('notice').className=bad?'bad':'';};
  function pendingView(){ $('uncertain').hidden=!pending;$('uncertainText').textContent=pending?'待核对：'+(pending.body.action||pending.path)+'；请求编号 '+pending.body.request_id:''; }
  function remember(value){if(value)localStorage.setItem(key,JSON.stringify(value));else localStorage.removeItem(key);pending=value;pendingView();}
  try {pending=JSON.parse(localStorage.getItem(key)||'null');if(pending&&(!['action','begin','restore','setup-create','manage'].includes(pending.path)||!pending.body?.request_id)){pending={path:'invalid',body:{request_id:'unknown'}};}}catch{notice('本机操作记录不可读，请检查浏览器存储；当前仅可读取。',true);pending={path:'invalid',body:{request_id:'unknown'}};}
  async function fetchBounded(url,options={}){const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),8000);try{return await fetch(url,{...options,signal:abort.signal});}finally{clearTimeout(timer);}}
  async function read(path){const response=await fetchBounded(api+path,{cache:'no-store'});const body=await response.json();if(!response.ok)throw apiError(response,body);return body;}
  async function post(path,body,persist=true){
    if(persist)remember({path,body});
    let response,data;
    try{response=await fetchBounded(api+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});data=await response.json();}
    catch(error){throw Error('未确认操作结果，请用原请求重试或读取回执核对。'+error.message);}
    if(!response.ok){if(persist&&response.status>=400&&response.status<500)remember(null);throw apiError(response,data);}
    if(persist)remember(null);return data;
  }
  function table(id,headers,rows){$(id).innerHTML=rows.length?'<table><thead><tr>'+headers.map(h=>'<th>'+esc(h)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</tbody></table>':'<p class="hint">暂无记录</p>';}
  function renderQuotes(){
    const query=($('quoteSearch').value||'').trim().toLowerCase();
    const quotes=(state.quotes||[]).filter(q=>!query||(q.code+' '+q.name).toLowerCase().includes(query));
    const pages=Math.max(1,Math.ceil(quotes.length/quotePageSize));quotePage=Math.min(quotePage,pages-1);
    const offset=quotePage*quotePageSize;
    table('quotes',['股票','最新价 / 买卖报价','持仓 / 可卖 / 预留','成本 / 浮盈亏','模型容量（股）','源时间与状态'],quotes.slice(offset,offset+quotePageSize).map(q=>{
      const p=state.positions.find(p=>p.code===q.code);
      return [esc(q.name)+'<small>'+esc(q.code)+'</small>','<span class="quote-main">'+money(q.last)+'</span><small>买 '+money(q.bid)+' / 卖 '+money(q.ask)+'</small>',p.qty+'<small>可卖 '+p.sellable+' / 预留 '+p.reservedShares+'</small>',money(p.cost)+'<small>浮盈亏 '+money(p.unrealized)+'</small>',esc(q.availableVolume??'—'),esc(date(q.sourceTime))+'<small>'+esc(quotePair(q))+'</small><small class="'+(q.problem?'bad':'ok')+'">'+esc(q.problem||(q.securityStatusQuality?'报价有效 · 状态为推断':'连续行情可用'))+'</small>'];
    }));
    $('quotePageInfo').textContent=quotes.length?'第 '+(quotePage+1)+' / '+pages+' 页 · '+(offset+1)+'—'+Math.min(offset+quotePageSize,quotes.length)+' / '+quotes.length+' 只':query?'没有匹配的账户股票':'暂无账户股票';
    $('quotePrev').disabled=quotePage===0;$('quoteNext').disabled=quotePage>=pages-1;
  }
  function chart(){
    const canvas=$('equityChart'),w=Math.max(280,canvas.clientWidth||600),h=245,ratio=Math.min(window.devicePixelRatio||1,2);canvas.width=w*ratio;canvas.height=h*ratio;
    const c=canvas.getContext('2d');if(!c)return;c.scale(ratio,ratio);c.clearRect(0,0,w,h);c.font='11px Microsoft YaHei';c.fillStyle='#607086';
    const points=state.equityHistory||[];if(!points.length){c.fillText('收到新行情后显示权益曲线',20,100);$('chartRange').textContent='尚无事件';return;}
    const values=points.map(p=>p.total),lo=Math.min(...values),hi=Math.max(...values),pad=Math.max((hi-lo)*.15,1),min=lo-pad,max=hi+pad,left=80,right=w-15,top=20,bottom=h-38;
    c.strokeStyle='#dce4ed';for(let i=0;i<4;i++){const y=top+(bottom-top)*i/3;c.beginPath();c.moveTo(left,y);c.lineTo(right,y);c.stroke();c.fillText(money(max-(max-min)*i/3),3,y+4);}
    c.strokeStyle='#146eb4';c.lineWidth=2;c.beginPath();points.forEach((p,i)=>{const x=left+(right-left)*i/Math.max(1,points.length-1),y=bottom-(p.total-min)/(max-min)*(bottom-top);if(i)c.lineTo(x,y);else c.moveTo(x,y);});c.stroke();c.fillText(date(points[0].time).slice(-8),left,h-13);c.fillText(date(points.at(-1).time).slice(-8),Math.max(left,right-60),h-13);$('chartRange').textContent=points.length+'个行情事件';
  }
  function controls(){
    const lock=busy||!!pending||!!state.readFailed,available=state.available&&state.integrity?.ok;
    for(const id of ['setupFile',...setupFields])$(id).disabled=busy&&analyzingVersion===null;
    for(const id of ['workspaceNew','deskReset','deskDelete'])$(id).disabled=lock;
    $('workspaceReload').disabled=busy;
    $('setupStrategy').disabled=busy&&analyzingVersion===null;
    for(const id of ['begin','beginExternal','restore'])$(id).disabled=lock;
    $('setupLoad').disabled=lock;$('setupAnalyze').disabled=lock;$('setupSuggest').disabled=lock||!hasSetupSource();$('setupCreate').disabled=lock||!setupDraft;$('takeover').disabled=lock||!available;
    for(const id of ['screenLoad','screenAudited','screenStart'])$(id).disabled=lock||screen.running;
    $('screenStart').disabled=lock||screen.running||!(screen.coverage?.availableDates||[]).some(row=>row.date===$('screenDate').value);
    $('screenAudited').disabled=lock||screen.running||!screen.coverage?.latestAvailableDate;
    $('screenLastGood').disabled=lock||screen.running||!screen.lastUsableResult?.selected?.length||screenResult()?.id===screen.lastUsableResult?.id;
    $('screenCancel').disabled=busy||!screen.running;
    $('screenUse').disabled=lock||screen.running||!screenResult()?.id||!!screenResult()?.blocker||!screenResult()?.selected?.length;
    $('screenRejected').disabled=lock||screen.running||screenResult()?.universe?.dataChecked===0;
    $('liveBegin').disabled=lock||live.active||live.running||hasSetupSource()&&(!setupDraft||setupDraft.mode!=='external')||!!state.executionPolicy;
    syncSetupExecution();
    for(const id of ['liveOnce','liveStart'])$(id).disabled=lock||!available||!state.executionPolicy||live.active||live.running&&(id==='liveOnce'||live.collectorRunning!==false);
    $('livePause').disabled=busy||!live.running&&!live.active;
    if($('intradayStart'))$('intradayStart').disabled=lock||!available||state.source!=='external'||!state.executionPolicy||intraday.running||collection.enabled;
    if($('intradayPause'))$('intradayPause').disabled=busy||!intraday.running&&!collection.enabled;
    for(const id of ['run','pause','step','nextDay'])$(id).disabled=lock||!available||state.source!=='virtual'||id==='run'&&(state.running||state.halted)||id==='pause'&&!state.running||['step','nextDay'].includes(id)&&state.running;
    for(const id of ['resumeTrading','pauseTrading','kill','signals','bind'])$(id).disabled=lock||!available;
    for(const id of ['submit','preview','sendSignal'])$(id).disabled=lock||!available||!state.tradingEnabled||state.halted||id==='sendSignal'&&!state.signalsEnabled;
    for(const id of ['exportJson','exportTrades','exportFlows'])$(id).disabled=!available||busy;
    $('retry').disabled=busy||pending?.path==='invalid';$('resolve').disabled=busy||pending?.path==='invalid';
    $('price').disabled=$('type').value==='market';$('tif').disabled=$('type').value==='market';
    document.querySelectorAll('[data-order-action]').forEach(button=>{button.disabled=lock||!available;});
    if($('workspaceRestore'))$('workspaceRestore').disabled=lock||!(showDeleted?index.deleted||[]:index.accounts).some(a=>a.id===workspaceSelected&&a.integrity?.ok&&a.id!==state.id);
  }
  function render(){
    const virtual=state.available&&state.source==='virtual',changed=renderedAccount!==state.id;
    if(state.running&&$('deskFeedback').textContent?.includes('自动运行已暂停'))feedback('');
    if(changed){
      if(feedbackFor&&feedbackFor!==state.id)feedback('');
      if(!freshSetup&&!setupUserEdited&&state.available&&!hydrateSetupFromAccount()&&setupAccountId)clearSetup(false);
    }
    if(state.executionPolicy&&changed){$('liveCodes').value=state.quotes.map(q=>q.code).join(',');$('liveProvider').value=state.sourceBinding.includes('.tencent.')?'tencent':'sina';}
    if(changed){quotePage=0;$('quoteSearch').value='';$('liveWorkspace').open=!virtual;$('virtualControls').open=virtual;renderedAccount=state.id;}
    $('virtualControls').hidden=!virtual;
    $('accountHeading').textContent=!state.available?'账户总览':virtual?'虚拟演练账户':state.executionPolicy?'实际报价模拟账户':'严格接口模拟账户';
    if(state.accountName)$('accountHeading').textContent=state.accountName;
    $('accountDescription').textContent=!state.available?'恢复已保存账户，或从逻辑链进入账户配置创建独立账户。':virtual?'合成行情用于演练委托、成交与恢复流程。':'基于接收行情运行纸面撮合，账户状态与成交记录独立保存。';
    $('accountModeHint').textContent=virtual?'虚拟行情推进位于“盘中观察”；真实报价自动交易请进入“采集与交易联动”。':'手动撮合位于“盘中观察”；策略自动交易请进入“采集与交易联动”开启。';
    $('workspaceHint').textContent=virtual?'切换为实际报价账户后使用':'配置行情 → 绑定策略 → 开启执行';
    $('accountBinding').hidden=!state.accountSetup;
    if(state.accountSetup){$('accountBinding').textContent='策略 '+state.accountSetup.strategyId+' · '+state.accountSetup.targets.length+' 只 · 资金比例 '+Number(((state.accountSetup.allocationScale??1)*100).toFixed(4))+'% · '+(state.accountSetup.sourceKind==='market-screen'?'市场筛选 · '+state.accountSetup.selectionDate:state.accountSetup.sourceKind==='platform'?'本账户独立执行配置':'导入配置快照')+(virtual?' · 合成样本已标注原股票映射':'');if(changed&&['platform','market-screen'].includes(state.accountSetup.sourceKind))$('intradayStrategyId').value=state.accountSetup.strategyId;}
    $('sourceBadge').textContent=!state.available?'尚未创建账户':state.source==='virtual'?'虚拟行情演练 · 合成样本':state.executionPolicy?'真实报价 · 增量估算撮合模型':(state.metadataVerified?'实际源纸面模拟 · ':'实际行情待核对 · ')+state.sourceBinding;
    $('sourceBadge').className='badge'+(state.source==='external'?' external':'');
    $('health').textContent=state.available?(state.integrity?.ok?'账本核对通过':'账本异常 · 已禁止操作'):'无独立账户';$('health').className=state.integrity?.ok?'ok':'bad';
    $('clock').textContent=state.available?(virtual?'虚拟时钟：':'最新源时间：')+date(state.clock):'尚无行情';$('accountId').textContent=state.id?'账户 '+state.id+' · 版本 '+state.revision:'';
    $('runState').textContent=state.available?(state.halted?'风控暂停：'+state.haltReason:(virtual?(state.running?'虚拟行情推进中 · ':'虚拟行情已暂停 · '):'')+(state.tradingEnabled?'撮合已开启':'撮合已暂停')):'尚无账户';
    for(const id of ['total','availableCash','reservedCash','mv','pnl','dayPnl'])$(id).textContent=money(state[id]);
    const selected=$('code').value,options=(state.quotes||[]).map(q=>'<option value="'+esc(q.code)+'">'+esc(q.name)+' '+esc(q.code)+'</option>').join('');if($('code').innerHTML!==options){$('code').innerHTML=options;if(state.quotes?.some(q=>q.code===selected))$('code').value=selected;}
    renderQuotes();
    const filter=$('orderFilter').value,orders=(state.orders||[]).filter(o=>filter==='archived'?o.archived:!o.archived&&(filter==='all'||(filter==='open'?open(o):!open(o))));$('orderCount').textContent=orders.length+'条 / 总计'+(state.orders?.length||0)+'条';
    const button=(action,label,id)=>'<button data-order-action="'+action+'" data-order-id="'+esc(id)+'">'+label+'</button>';
    table('orders',['股票 / 委托编号','方向 / 类型','价 / 保护价','数量 / 已成 / 余量','状态 / 说明','预留 / 费用','操作'],orders.slice(0,200).map(o=>[esc(o.code)+'<small>'+esc(o.id)+'</small>',(o.side==='buy'?'买入':'卖出')+' / '+esc(o.type)+' '+esc(o.tif)+(o.strategyId?'<small>策略 '+esc(o.strategyId)+' / '+esc(o.signalId)+'</small>':''),money(o.price??o.cap),o.qty+' / '+o.filled+' / '+(o.qty-o.filled),esc(o.status)+'<small>'+esc(o.note)+'</small>',money(o.reserve)+' / '+money(o.fees.total),o.archived?button('restore-order','恢复显示',o.id):(open(o)?button('cancel','撤余单',o.id)+(!o.strategyId?button('amend','改单',o.id):''):'')+button('archive',open(o)?'撤余单并删除':'删除记录',o.id)]));
    table('trades',['时间 / 股票','方向 / 股数','价格 / 金额','费用','委托 / 策略信号'],(state.trades||[]).slice(-200).reverse().map(t=>[esc(date(t.sourceTime))+'<small>'+esc(t.code)+(t.executionPolicy?' · '+esc(quotePair(t))+' · 报价增量估算，非实际成交':'')+'</small>',(t.side==='buy'?'买入':'卖出')+' / '+t.qty,money(t.price)+' / '+money(t.amount),money(t.fees.total)+'<small>佣金'+money(t.fees.commission)+' 过户'+money(t.fees.transfer)+' 印花'+money(t.fees.stamp)+'</small>',esc(t.orderId)+'<small>'+esc(t.strategyId||'手工')+' '+esc(t.signalId||'')+'</small>']));
    table('flows',['日期','成交编号','资金变动','现金余额'],(state.flows||[]).slice(-200).reverse().map(f=>[esc(f.date),esc(f.tradeId),money(f.amount),money(f.balance)]));
    $('tradeStats').textContent=(state.trades?.length||0)+'笔成交 · 累计费用 '+money((state.trades||[]).reduce((n,t)=>n+t.fees.total,0))+' · 已实现 '+money(state.realized)+' · 未实现 '+money(state.unrealized);
    $('events').innerHTML=(state.events||[]).slice(-40).reverse().map(e=>'<p><time>'+esc(date(e.time))+'</time><br>'+esc(e.message)+'</p>').join('')||'<p class="hint">开始后显示运行记录。</p>';
    $('signalState').textContent=state.signalsEnabled?'信号接收已开启':'信号接收已关闭';$('signals').textContent=state.signalsEnabled?'关闭接收并撤策略余单':'开启信号接收';$('bindingPanel').hidden=!state.available||state.source!=='external'||state.metadataVerified||!!state.executionPolicy;
    if(amendId&&!state.orders?.some(o=>o.id===amendId&&open(o))) {amendId=null;$('amendPanel').hidden=true;}
    pendingView();controls();chart();activityView();workspaceView();
  }
  let activitySelected=null,activityHitTargets=[];
  function activityEvents(){
    const events=[];
    for(const order of state.orders||[])events.push({id:'order:'+order.id,kind:'order',time:order.submittedAt,title:(order.side==='buy'?'买入':'卖出')+'委托 · '+order.status,code:order.code,qty:order.qty,price:order.price??order.cap,cash:order.reserve,status:order.status,detail:order});
    for(const trade of state.trades||[])events.push({id:'fill:'+trade.id,kind:'fill',time:trade.sourceTime,title:(trade.side==='buy'?'买入':'卖出')+'模拟成交',code:trade.code,qty:trade.qty,price:trade.price,cash:trade.side==='buy'?-trade.amount-trade.fees.total:trade.amount-trade.fees.total,status:'已成交',detail:trade});
    for(const flow of state.flows||[])events.push({id:'cash:'+flow.tradeId+':'+flow.date,kind:'cash',time:flow.date,title:'资金流水',code:'',qty:'—',price:null,cash:flow.amount,status:'已入账',detail:flow});
    for(const [i,event]of (state.events||[]).entries())events.push({id:'run:'+i+':'+event.at,kind:event.action==='snapshot-batch'?'sample':/信号/.test(event.message||'')?'signal':'run',time:event.time||event.at,title:event.message||event.action,code:'',qty:'—',price:null,cash:null,status:event.action||'记录',detail:event});
    return events.sort((a,b)=>(Date.parse(b.time)||0)-(Date.parse(a.time)||0)).slice(0,500);
  }
  function activityView(){
    if(!$('activityRows'))return;
    const trades=state.trades||[],fees=trades.reduce((sum,t)=>sum+(t.fees?.total||0),0),pnl=state.pnl||0;
    $('activityEquity').textContent=state.available?money(state.total):'—';$('activityPnl').textContent=state.available?'累计盈亏 '+(pnl>0?'+':'')+money(pnl):'尚无模拟账户';$('activityPnl').className=pnl>0?'ok':pnl<0?'bad':'';
    $('activityTradeCount').textContent=trades.length+' 笔';$('activityTradeVolume').textContent='买入 '+trades.filter(t=>t.side==='buy').length+' · 卖出 '+trades.filter(t=>t.side==='sell').length;
    $('activityFees').textContent=money(fees);$('activityMarketValue').textContent=money(state.mv);$('activityCash').textContent='可用资金 '+money(state.availableCash);
    const filter=$('activityFilter').value,query=$('activitySearch').value.trim().toLowerCase(),all=activityEvents(),samples=all.filter(e=>e.kind==='sample').length,shown=all.filter(e=>(filter==='all'?e.kind!=='sample':e.kind===filter)&&[e.code,e.id,e.title,JSON.stringify(e.detail)].join(' ').toLowerCase().includes(query));
    if(!shown.some(e=>e.id===activitySelected))activitySelected=shown[0]?.id||null;
    const selected=all.find(e=>e.id===activitySelected);$('activityDetailTime').textContent=selected?date(selected.time):'';$('activityDetailType').textContent=selected?({signal:'策略信号',order:'委托',fill:'成交',cash:'资金变化',run:'运行与风控'}[selected.kind]||'账户动态'):'暂无记录';$('activityDetailTitle').textContent=selected?.title||'账户动态';
    $('activityDetailFields').innerHTML=selected?'<dt>股票</dt><dd>'+esc(selected.code||'—')+'</dd><dt>数量</dt><dd>'+esc(selected.qty??'—')+'</dd><dt>价格</dt><dd>'+(selected.price==null?'—':money(selected.price))+'</dd><dt>资金变化 / 预留</dt><dd>'+(selected.cash==null?'—':money(selected.cash))+'</dd><dt>事件编号</dt><dd>'+esc(selected.id)+'</dd>':'';
    $('activityDetailNote').textContent=!selected?'账户暂无可展示记录。':selected.kind==='fill'?'模拟成交按账户成交回执展示，价格与数量以该记录为准。'+(selected.detail.executionPolicy?' 该成交由报价增量模型估算，不代表真实成交。':'')+' 委托 '+(selected.detail.orderId||'—')+'。':selected.kind==='order'?'此处显示委托当前状态，成交记录会单独列出。':selected.kind==='cash'?'资金流水与模拟成交编号关联。':selected.detail.message||'记录来自当前模拟账户。';
    const points=state.equityHistory||[],canvas=$('activityChart'),width=Math.max(300,canvas.clientWidth||600),height=260,ratio=Math.min(window.devicePixelRatio||1,2);canvas.width=width*ratio;canvas.height=height*ratio;activityHitTargets=[];
    const ctx=canvas.getContext('2d');if(ctx){ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,width,height);const series=$('activitySeries').value,values=points.map(p=>p[series]),left=72,right=width-14,top=18,bottom=height-38;
      if(values.length&&values.every(Number.isFinite)){const low=Math.min(...values),high=Math.max(...values),pad=Math.max((high-low)*.15,1),min=low-pad,max=high+pad,yOf=value=>bottom-(value-min)/(max-min)*(bottom-top),xOf=index=>left+(right-left)*index/Math.max(1,values.length-1);ctx.font='11px Microsoft YaHei';ctx.strokeStyle='#e4eaf1';ctx.fillStyle='#687d90';for(let i=0;i<4;i++){const y=top+(bottom-top)*i/3;ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(right,y);ctx.stroke();ctx.fillText(money(max-(max-min)*i/3),3,y+4);}ctx.strokeStyle='#2878b9';ctx.lineWidth=2;ctx.beginPath();values.forEach((value,i)=>{const x=xOf(i),y=yOf(value);if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);});ctx.stroke();ctx.fillStyle='#687d90';ctx.fillText(date(points[0].time),left,height-12);ctx.fillText(date(points.at(-1).time),Math.max(left,right-135),height-12);$('activityChartRange').textContent=points.length+' 个账户采样点';
        const times=points.map(point=>Date.parse(point.time)),colors={order:'#8b68bd',fill:'#d64b57',cash:'#15916e',signal:'#8193a4'};for(const event of all.filter(item=>item.kind!=='run'&&item.kind!=='sample')){const timestamp=Date.parse(event.time);if(!Number.isFinite(timestamp)||timestamp<times[0]||timestamp>times.at(-1))continue;let index=0;for(let i=1;i<times.length;i++)if(Math.abs(times[i]-timestamp)<Math.abs(times[index]-timestamp))index=i;const x=xOf(index),y=yOf(values[index]);ctx.beginPath();ctx.arc(x,y,event.id===activitySelected?6:4,0,Math.PI*2);ctx.fillStyle='#fff';ctx.fill();ctx.lineWidth=2;ctx.strokeStyle=colors[event.kind]||'#8193a4';ctx.stroke();activityHitTargets.push({x,y,id:event.id});}
        const first=values[0],last=values.at(-1),change=last-first,pct=first?change/first*100:0;$('activityChartValue').textContent=money(last);$('activityChartChange').textContent=(change>=0?'+':'')+money(change)+' · '+(pct>=0?'+':'')+pct.toFixed(2)+'%';$('activityChartChange').className=change>0?'ok':change<0?'bad':'';}
      else{$('activityChartRange').textContent='尚无行情采样';$('activityChartValue').textContent=money(state.total);$('activityChartChange').textContent='等待有效行情';ctx.fillStyle='#687d90';ctx.font='13px Microsoft YaHei';ctx.fillText(state.available?'收到有效行情后显示账户曲线':'选择或创建模拟账户后显示动态',18,70);}}
    canvas.onclick=event=>{const rect=canvas.getBoundingClientRect(),x=(event.clientX-rect.left)*width/Math.max(1,rect.width),y=(event.clientY-rect.top)*height/Math.max(1,rect.height),hit=activityHitTargets.map(target=>({...target,distance:Math.hypot(target.x-x,target.y-y)})).filter(target=>target.distance<12).sort((a,b)=>a.distance-b.distance)[0];if(hit){activitySelected=hit.id;activityView();}};
    $('activityRows').innerHTML=shown.length?'<table><thead><tr><th>时间</th><th>类型</th><th>事件</th><th>数量 / 价格</th><th>资金影响</th><th>状态</th></tr></thead><tbody>'+shown.map(e=>'<tr data-activity-id="'+esc(e.id)+'" class="'+(e.id===activitySelected?'selected':'')+'" tabindex="0" role="button" aria-label="查看 '+esc(e.title)+' 详情"><td>'+esc(date(e.time))+'</td><td>'+({signal:'策略信号',order:'委托',fill:'成交',cash:'资金',run:'运行与风控',sample:'行情采样'}[e.kind]||'动态')+'</td><td>'+esc(e.title)+'<small>'+esc(e.code||e.detail?.orderId||e.detail?.tradeId||e.id)+'</small></td><td>'+esc(e.qty??'—')+(e.price==null?'':'<small>'+money(e.price)+'</small>')+'</td><td>'+ (e.cash==null?'—':money(e.cash))+'</td><td>'+esc(e.status||'记录')+'</td></tr>').join('')+'</tbody></table>':'<p class="hint">'+(state.available?'当前筛选下没有账户动态。':'创建或恢复模拟账户后显示实际记录。')+'</p>';
    $('activityCount').textContent='显示 '+shown.length+' 条重要动态'+(filter==='sample'?'':samples?' · 已折叠 '+samples+' 条行情采样':'')+' · 最近最多 500 条';
    for(const row of $('activityRows').querySelectorAll?.('[data-activity-id]')||[]){const select=()=>{activitySelected=row.dataset.activityId;activityView();};row.addEventListener('click',select);row.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();select();}});}
  }
  $('activitySeries').onchange=activityView;$('activityFilter').onchange=activityView;$('activitySearch').oninput=activityView;
  let listGeneration=0;
  async function accountList(){const token=++listGeneration,next=await read('accounts');if(token!==listGeneration)return;index=next;workspaceAccountsLoaded=true;const chosen=$('accounts').value;$('accounts').innerHTML='<option value="">请选择已保存账户</option>'+index.accounts.map(a=>'<option value="'+esc(a.id)+'"'+(!a.integrity.ok?' disabled':'')+'>'+esc(a.accountName|| (a.source==='virtual'?'虚拟':'实际源'))+' · '+esc(a.id.slice(0,8))+' · '+(a.codes?.length||0)+'只'+(a.id===index.activeId?'（当前）':'')+(a.integrity.ok?'':'（异常）')+'</option>').join('');if(index.accounts.some(a=>a.id===chosen))$('accounts').value=chosen;workspaceView();}
  function workspaceTabs(tab){
    workspaceTab=['flow','stocks','records'].includes(tab)?tab:'flow';
    $('accountWorkspace').dataset.tab=workspaceTab;
    $('workspaceContent').hidden=workspaceTab!=='flow';$('workspaceStocksPanel').hidden=workspaceTab!=='stocks';$('workspaceRecordsPanel').hidden=workspaceTab!=='records';
    for(const [name,id]of [['flow','workspaceTabFlow'],['stocks','workspaceTabStocks'],['records','workspaceTabRecords']])$(id).setAttribute?.('aria-selected',String(workspaceTab===name));
    workspaceView();
  }
  // Keep navigation, quote reception and strategy execution independent.
  const waitingLabel='已启用 · 等待开盘';
  function workspacePlan(){
    if(state.readFailed||live.readFailed||intraday.readFailed||collection.readFailed)return '状态未知';
    if(!state.available||!state.id||state.source==='virtual')return '未运行';
    if(state.halted)return '风控暂停';
    if(!state.integrity?.ok)return '账本异常';
    const linked=collection.enabled&&collection.accountId===state.id;
    if(linked&&(collection.lastError||collection.storageProblem))return '运行受阻';
    if(linked&&collection.phase==='waiting')return waitingLabel;
    if(intraday.accountId!==state.id||intraday.running!==true)return '未运行';
    if(collection.enabled&&(!linked||collection.phase!=='running'))return '运行受阻';
    if(intraday.lastError||intraday.lastEvent?.result==='blocked')return '运行受阻';
    return '正常运行';
  }
  function workspaceSteps(plan){
    const current=state.available&&!!state.id;
    const receiving=current&&live.accountId===state.id&&(live.running||live.active)&&live.collectorRunning!==false;
    const collecting=current&&collection.enabled&&collection.accountId===state.id&&collection.phase==='running';
    const running=plan==='正常运行',waiting=plan===waitingLabel;
    const advancing=current&&state.source==='virtual'&&state.running&&!state.halted;
    const active={
      screen:screen.running,
      setup:analyzingVersion===setupVersion,
      execution:receiving||collecting,
      plan:running,
      monitor:running||advancing,
      activity:running||advancing,
    };
    for(const link of document.querySelectorAll('#workspaceFlow [data-page-link]')){
      const page=link.dataset.pageLink;
      if(page===currentPage||page==='activity'&&currentPage==='review')link.setAttribute('aria-current','step');
      else link.removeAttribute('aria-current');
      link.dataset.complete=String(!!current&&(page==='setup'||page==='screen'&&!!state.accountSetup));
      link.dataset.running=String(!!active[page]);
      link.dataset.waiting=String(page==='plan'&&waiting);
    }
    const lamp=$('workspacePlanStatus');
    lamp.dataset.running=String(running);
    lamp.dataset.waiting=String(waiting);
    if(lamp.textContent!==plan)lamp.textContent=plan;
    const nextOpen=waiting&&collection.nextOpenAt?' · 下次开盘 '+date(collection.nextOpenAt):'';
    lamp.title='开盘调度 · '+plan+nextOpen+((waiting||running)&&state.accountSetup?.action==='RECORD_ONLY'?'（仅记录信号）':'');
  }
  const accountLabel=a=>a.accountName||(a.source==='virtual'?'虚拟行情演练':'实际源模拟账户');
  const visibleAccounts=()=>showDeleted?index.deleted||[]:index.accounts;
  function feedback(message,bad=false){
    const el=$('deskFeedback');el.hidden=!message;el.textContent=message;el.dataset.error=String(bad);
    feedbackFor=state.id;
  }
  function savedFeedback(old,verb){
    const prior=old?.available&&old.id!==state.id?'原账户「'+accountLabel(old)+'」 '+old.id.slice(0,8)+' 已保存，持仓和记录保留。':'';
    feedback(prior+verb+'「'+accountLabel(state)+'」 '+state.id.slice(0,8)+'，自动运行已暂停。');
    workspaceSelected=null;confirmDelete=null;setWorkspaceAccountExpanded(false);
  }
  function accountView(current,run,tone){
    const rows=visibleAccounts().filter(a=>(!$('deskSource').value||a.source===$('deskSource').value)&&
      [accountLabel(a),a.id,a.strategyId].some(v=>String(v||'').toLowerCase().includes(deskQuery)))
      .sort((a,b)=>Number(b.id===state.id)-Number(a.id===state.id));
    const markup=rows.map(a=>{
      const here=a.id===state.id,good=a.integrity?.ok;
      const tag=!good?'核对异常':here?'当前账户':showDeleted?'已移入回收站':'已保存';
      const stamp=a.deletedAt||a.updatedAt;
      return '<button type="button" class="workspace-account-item" data-workspace-account="'+esc(a.id)+'" aria-pressed="'+String(a.id===(workspaceSelected||state.id))+'">'+
        '<span class="desk-row-head"><strong>'+esc(accountLabel(a))+'</strong><span class="workspace-status" data-tone="'+(!good?'error':here?'running':'')+'">'+tag+'</span></span>'+
        '<small>'+esc(a.source==='virtual'?'虚拟演练':'实际报价')+' · '+(a.codes?.length||0)+' 只股票 · 持仓 '+(a.holdings??'—')+' 只</small>'+
        (a.strategyId?'<small class="desk-strategy">'+esc(a.strategyId)+(a.strategyVersion?' · '+esc(a.strategyVersion):'')+'</small>':'')+
        '<small class="desk-money">初始资金 '+money(a.initialCash)+' 元</small>'+
        '<small class="desk-meta"><span>'+esc(a.id.slice(0,8))+'</span><span>'+esc(date(stamp))+'</span></small></button>';
    }).join('')||'<p class="workspace-empty">'+(!workspaceAccountsLoaded?'正在读取账户…':deskQuery||$('deskSource').value?'没有匹配的账户':showDeleted?'回收站为空':'暂无账户，点击新建账户开始配置。')+'</p>';
    if(markup!==workspaceListMarkup){$('workspaceAccountList').innerHTML=markup;workspaceListMarkup=markup;}
    $('workspaceAccountCount').textContent=workspaceAccountsLoaded?index.accounts.length+' 个账户':'读取中';
    $('deskSaved').textContent='已保存 '+index.accounts.length;
    $('deskBin').textContent='回收站 '+(index.deleted?.length||0);
    $('deskSaved').setAttribute('aria-pressed',String(!showDeleted));
    $('deskBin').setAttribute('aria-pressed',String(showDeleted));
    $('deskCount').textContent='显示 '+rows.length+' 个 · '+(showDeleted?'还原仅放回列表':'点选账户查看详情');
    const selected=rows.find(a=>a.id===workspaceSelected);
    if(!selected)confirmDelete=null;
    $('workspaceAccountPreview').hidden=!selected;
    if(selected){
      const here=selected.id===state.id;
      $('workspacePreviewName').textContent=accountLabel(selected)+' · '+selected.id.slice(0,8);
      $('workspacePreviewMeta').textContent='策略 '+(selected.strategyId||'未绑定')+' · 成交 '+(selected.trades??'—')+' 笔 · 未完成 '+(selected.openOrders??'—')+' 笔 · v'+(selected.revision??'—');
      $('workspaceRestore').hidden=here||!!confirmDelete;
      $('workspaceRestore').textContent=showDeleted?'还原到已保存':'切换并暂停';
      $('deskDelete').hidden=here||showDeleted||!selected.integrity?.ok||!!selected.openOrders;
      $('deskDelete').textContent=confirmDelete?'确认移入回收站':'删除账户';
      $('deskActionNote').textContent=!selected.integrity?.ok?'账本核对异常，已禁止操作。':here?'正在使用中。删除前请先切换到另一个账户。':
        showDeleted?'还原后保留原有记录，当前账户保持不变。':confirmDelete?'将移入回收站，持仓和成交记录仍可还原。':
        '切换时保存当前账户，目标账户以暂停状态打开。'+(selected.openOrders?'请先处理未完成委托再删除。':'');
    }
    $('workspaceRestore').disabled=busy||!!pending||!!state.readFailed||!selected?.integrity?.ok;
    $('workspaceAccountName').textContent=current?accountLabel(state):state.readFailed?'账户暂时无法读取':'尚未选择账户';
    $('workspaceAccountCompact').textContent=current?accountLabel(state)+' · '+state.id.slice(0,8):state.readFailed?'等待读取已保存账户':'新建或选择已保存账户';
    $('workspaceAccountCaption').textContent=current?(state.source==='virtual'?'合成行情演练':'实际源纸面模拟')+' · '+(state.accountSetup?'策略与股票池已绑定':'尚未绑定策略配置')+' · '+state.id.slice(0,8)+' / v'+state.revision:state.readFailed?'重新登录后刷新即可核对':'从策略选股或配置新账户开始';
    if((collection.enabled&&collection.accountId===state.id||intraday.running&&intraday.accountId===state.id)&&$('deskFeedback').textContent?.includes('自动运行已暂停'))feedback('');
    $('workspaceRunStatus').textContent=state.readFailed?'上次读取':run;
    $('workspaceRunStatus').dataset.tone=state.readFailed?'error':tone;
  }
  function workspaceView(){
    if(!$('accountWorkspace'))return;
    const current=state.available,linked=collection.accountId===state.id&&collection.enabled,virtual=state.source==='virtual';
    const plan=workspacePlan();
    const issue=['状态未知','风控暂停','账本异常','运行受阻'].includes(plan);
    const run=!current?'未选择账户':plan==='正常运行'?(linked?'联动运行中':'策略运行中'):plan!=='未运行'?plan:state.running&&virtual?'演练推进中':'已暂停';
    const tone=issue?'error':plan===waitingLabel?'waiting':plan==='正常运行'||state.running&&virtual?'running':'';
    if(workspaceRenderedId!==state.id){workspaceStockPage=0;$('workspaceStockSearch').value='';workspaceRenderedId=state.id;if(workspaceSelected===state.id)workspaceSelected=null;}
    accountView(current,run,tone);
    $('workspaceInitialCash').textContent=money(state.initialCash);$('workspaceEquity').textContent=money(state.total);
    $('workspaceStockCount').textContent=current?(state.quotes?.length||0)+' 只':'—';$('workspacePositionCount').textContent=current?String((state.positions||[]).reduce((sum,p)=>sum+p.qty,0)):'—';
    const check=(id,value,t)=>{$(id).textContent=value;$(id).dataset.tone=t;};
    check('workspaceCheckAccount',current?(state.integrity?.ok?'核对通过':'核对异常'):'尚未创建',current&&state.integrity?.ok?'ok':'warning');
    check('workspaceCheckStrategy',state.accountSetup?'已绑定':'未绑定',state.accountSetup?'ok':'warning');
    const quotes=state.quotes||[],fresh=quotes.filter(q=>!q.problem).length;
    check('workspaceCheckQuotes',current?fresh+' / '+quotes.length:'—',fresh&&fresh===quotes.length?'ok':'warning');
    const ownTrader=intraday.accountId===state.id,recordOnly=state.accountSetup?.action==='RECORD_ONLY'||ownTrader&&intraday.lastEvent?.result==='record_only';
    check('workspaceCheckSignal',recordOnly?'仅记录':ownTrader&&intraday.lastError?'受阻':'等待核验','warning');
    const next= !current?'screen':!state.accountSetup?'setup':currentPage==='monitor'?'activity':currentPage==='activity'?'review':state.halted||!state.integrity?.ok?'monitor':currentPage==='execution'?'plan':currentPage==='plan'?'monitor':linked?'monitor':'plan';
    $('workspaceNextAction').href='#'+next;$('workspaceNextAction').dataset.pageLink=next;$('workspaceNextAction').textContent={screen:'选择策略 →',setup:'配置策略账户 →',plan:'查看运行计划 →',monitor:'进入盘中观察 →',activity:'查看交易动态 →',review:'收盘核对与复盘 →'}[next];
    const nextOpen=linked&&collection.nextOpenAt&&Number.isFinite(Date.parse(collection.nextOpenAt))?new Date(collection.nextOpenAt):null;
    $('workspaceNextLabel').textContent=nextOpen?'下次连续交易时段':'当前运行状态';
    $('workspaceNextTime').textContent=nextOpen?nextOpen.toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false,hour:'2-digit',minute:'2-digit'}):current?run:'未安排';
    $('workspaceNextDescription').textContent=nextOpen?date(collection.nextOpenAt)+'；无需重复开启。':recordOnly?'当前策略仅记录信号，不会生成模拟委托。':ownTrader&&intraday.lastError?intraday.lastError:!current?'先按策略筛选股票，再配置独立账户。':'数据、有效信号与风控均通过后，才会生成模拟委托。';
    workspaceSteps(plan);
    const route=moduleRoutes[currentPage];$('workspaceGuideCurrent').textContent=route?.description||'选择所需环节后开始。';
    const nextPage=moduleOrder[moduleOrder.indexOf(currentPage)+1];$('workspaceGuideNext').textContent=nextPage?moduleRoutes[nextPage].description:currentPage==='activity'?'核对成交、费用和资金流水，使用收盘复盘页导出账本。':'核对成交、资金和权益，使用历史回放或回测联动继续复盘；下一轮重新检查策略与数据。';
    if(workspaceTab==='stocks')workspaceStocks();
    if(workspaceTab==='records'){
      $('workspaceRecordIdentity').textContent=current?'账户 '+state.id+' · 当前版本 '+state.revision:'尚未选择账户';
      const session=linked?'<article><span class="workspace-record-mark">◷</span><div><p>'+esc(collection.phase==='waiting'?'采集联动已安排 · 等待开盘':'采集联动运行中')+'</p><time>'+esc(collection.nextOpenAt?'下次开盘 '+date(collection.nextOpenAt):collection.notice||'跟随当前账户股票池')+'</time></div></article>':'';
      const events=(state.events||[]).slice(-40).reverse().map(e=>'<article><span class="workspace-record-mark">·</span><div><p>'+esc(e.message)+'</p><time>'+esc(date(e.time))+'</time></div></article>').join('');
      $('workspaceRecordRows').innerHTML=session+events||'<p class="workspace-record-empty">暂无账户运行记录。运行后将显示实际保存的事件。</p>';
    }
  }
  function workspaceStocks(){
    const query=$('workspaceStockSearch').value.trim().toLowerCase(),rows=(state.quotes||[]).filter(q=>!query||(q.code+' '+q.name).toLowerCase().includes(query)),pages=Math.max(1,Math.ceil(rows.length/8));workspaceStockPage=Math.min(workspaceStockPage,pages-1);
    table('workspaceStockRows',['股票 / 账户代码','目标权重 / 显式股数','当前 / 可卖','行情状态'],rows.slice(workspaceStockPage*8,workspaceStockPage*8+8).map(q=>{const original=state.accountSetup?.mapping?.find(m=>m.code===q.code)?.symbol||q.code,target=state.accountSetup?.targets?.find(t=>t.symbol===original),position=state.positions?.find(p=>p.code===q.code),weight=target?Number((target.target_weight*(state.accountSetup.allocationScale??1)*100).toFixed(4))+'%':'未设目标';return[esc(q.name)+'<small>'+esc(q.code)+(original!==q.code?' ← '+esc(original):'')+'</small>',esc(weight)+'<small>'+(target?.target_quantity==null?'按权重估算':esc(target.target_quantity)+' 股优先')+'</small>',esc(position?.qty??0)+' / '+esc(position?.sellable??0),esc(q.problem||'报价有效')+'<small>'+esc(date(q.sourceTime))+'</small>'];}));
    $('workspaceStockPage').textContent=rows.length?'第 '+(workspaceStockPage+1)+' / '+pages+' 页 · 共 '+rows.length+' 只':query?'没有匹配股票':'尚无账户股票';$('workspaceStockPrevious').disabled=workspaceStockPage===0;$('workspaceStockNext').disabled=workspaceStockPage>=pages-1;
  }
  $('workspaceTabFlow').onclick=()=>workspaceTabs('flow');$('workspaceTabStocks').onclick=()=>workspaceTabs('stocks');$('workspaceTabRecords').onclick=()=>workspaceTabs('records');
  for(const [position,id]of ['workspaceTabFlow','workspaceTabStocks','workspaceTabRecords'].entries())$(id).onkeydown=event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?2:(position+(event.key==='ArrowRight'?1:2))%3;workspaceTabs(['flow','stocks','records'][next]);$(['workspaceTabFlow','workspaceTabStocks','workspaceTabRecords'][next]).focus?.();};
  function closeSelection(){workspaceSelected=null;confirmDelete=null;workspaceView();}
  function changeList(deleted){
    showDeleted=deleted;deskQuery='';$('deskSearch').value='';$('deskSource').value='';
    closeSelection();$('workspaceAccountList').scrollTop=0;
  }
  $('deskSearch').oninput=()=>{deskQuery=$('deskSearch').value.trim().toLowerCase();closeSelection();};
  $('deskSource').onchange=closeSelection;
  $('deskSaved').onclick=()=>changeList(false);
  $('deskBin').onclick=()=>changeList(true);
  $('workspaceAccountList').onclick=event=>{
    const item=event.target.closest?.('[data-workspace-account]');if(!item||busy)return;
    const id=item.dataset.workspaceAccount;
    if(!visibleAccounts().some(a=>a.id===id))return;
    workspaceSelected=workspaceSelected===id?null:id;confirmDelete=null;workspaceView();
  };
  $('workspacePreviewClose').onclick=closeSelection;
  function setWorkspaceAccountExpanded(expanded){
    activityAccountsExpanded=expanded;
    $('workspaceAccountRail').dataset.activityExpanded=String(expanded);
    $('workspaceAccountToggle').setAttribute('aria-expanded',String(expanded));
    $('workspaceAccountToggle').textContent=expanded?'收起账户列表':'展开账户列表';
    if(!expanded){workspaceSelected=null;confirmDelete=null;}
  }
  $('workspaceAccountToggle').onclick=()=>{
    setWorkspaceAccountExpanded(!activityAccountsExpanded);
    if(activityAccountsExpanded){changeList(false);accountList().catch(e=>feedback(e.message,true));}
  };
  $('deskOpenList').onclick=()=>{changeList(false);setWorkspaceAccountExpanded(true);$('workspaceAccountRail').scrollIntoView?.({block:'start'});};
  $('workspaceReload').onclick=()=>guarded(async()=>{await refresh();if(!state.readFailed)feedback('已核对当前账户及保存列表。');});
  document.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||!activityAccountsExpanded)return;
    if(workspaceSelected)closeSelection();else{setWorkspaceAccountExpanded(false);$('workspaceAccountToggle').focus?.();}
  });
  async function manageAccount(action,target){
    const response=await post('manage',{action,account_id:target.id,target_revision:target.revision,expected_id:state.id??null,
      bin_revision:index.binRevision,request_id:rid()});
    index=response;changeList(false);
    feedback('「'+accountLabel(target)+'」 '+target.id.slice(0,8)+(action==='recover'?' 已还原到保存列表。':' 已删除，可在回收站还原。'));
  }
  $('deskDelete').onclick=()=>{
    const target=index.accounts.find(a=>a.id===workspaceSelected);
    if(!target||target.id===state.id||showDeleted||busy||pending||state.readFailed)return;
    if(confirmDelete!==target.id){confirmDelete=target.id;workspaceView();return;}
    return guarded(()=>manageAccount('recycle',target));
  };
  $('workspaceRestore').onclick=async()=>{
    const target=visibleAccounts().find(a=>a.id===workspaceSelected);
    if(busy||pending||state.readFailed||!target?.integrity?.ok||state.id===target.id)return;
    if(showDeleted)return guarded(()=>manageAccount('recover',target));
    $('accounts').value=target.id;await $('restore').onclick();workspaceView();
  };
  $('workspaceStockSearch').oninput=()=>{workspaceStockPage=0;workspaceStocks();};$('workspaceStockPrevious').onclick=()=>{workspaceStockPage=Math.max(0,workspaceStockPage-1);workspaceStocks();};$('workspaceStockNext').onclick=()=>{workspaceStockPage++;workspaceStocks();};
  async function liveView(){try{live=await read('live-state');$('liveStatus').textContent=(live.centerManaged?(live.running?(live.collectorRunning?'正在接收':'等待中心采集'):'接收已暂停'):(live.running?'正在接收':live.active?'正在更新':'接收已暂停'))+' · 优先'+(live.provider==='tencent'?'腾讯':'新浪')+(live.lastRound?.pairs?.length?' · 本轮核验 '+live.lastRound.pairs.join('、'):'');if(live.centerManaged){$('liveStart').textContent='开始接收';$('livePause').textContent='暂停接收';$('liveOnce').textContent='单次更新';}$('liveDetails').textContent='累计 '+(live.rounds||0)+' 轮 · 更新 '+(live.accepted||0)+' 股次 · 间隔 '+((live.effectiveIntervalMs||3000)/1000)+' 秒'+(live.lastError?'；'+live.lastError:'');$('liveEvidence').textContent=JSON.stringify({notice:live.notice,...(live.lastRound||{message:'尚无实际样本'})},null,2);controls();}catch(e){live={running:false,active:false,readFailed:true};$('liveStatus').textContent='读取失败：'+e.message;}}
  async function intradayView(){try{intraday=(await read('intraday-state'))||{running:false,active:false};$('intradayStatus').textContent=intraday.accountId!==state.id?'未开启':intraday.running?'自动执行中':intraday.lastEvent?.result==='paused'?'已暂停':'未开启';$('intradayDetails').textContent=(intraday.notice||'')+(intraday.lastError?'；'+intraday.lastError:'')+(intraday.lastSignalId?'；最近信号 '+intraday.lastSignalId:'');$('intradayEvidence').textContent=JSON.stringify(intraday.lastPlan||{message:'尚无盘中策略计划'},null,2);controls();}catch(e){intraday={running:false,active:false,readFailed:true};if($('intradayStatus'))$('intradayStatus').textContent='盘中状态读取失败：'+e.message;}}
  async function collectionView(){
    try{
      collection=(await read('collection-state'))||{enabled:false};
      const rows=Object.values(collection.observations||{}),fresh=rows.filter(row=>row.fresh).length;
      $('collectionStatus').textContent=(collection.enabled&&collection.accountId===state.id?(collection.phase==='waiting'?'等待开盘':'采集中'):'已暂停')+' · '+fresh+'/'+(collection.codes?.length||0)+' 只分钟数据新鲜';
      $('collectionDetails').textContent=(collection.notice||'跟随策略账户采集')+'；分钟60秒 / 报价约3秒'+(collection.nextOpenAt?'；下次开盘 '+date(collection.nextOpenAt):'')+(collection.nextMinuteAt?'；下轮分钟 '+date(collection.nextMinuteAt):'')+(collection.lastError?'；'+collection.lastError:'');
      $('collectionRows').innerHTML=rows.length?'<table><thead><tr><th>代码</th><th>分钟来源</th><th>最新分钟</th><th>条数</th><th>状态</th></tr></thead><tbody>'+rows.map(row=>'<tr><td>'+esc(row.code)+'</td><td>'+esc(row.provider||'—')+'</td><td>'+esc(date(row.sourceTime))+'</td><td>'+esc(row.rows)+'</td><td>'+esc(row.fresh?'新鲜':row.attempts?.map(a=>a.error).filter(Boolean).join('；')||'等待数据')+'</td></tr>').join('')+'</tbody></table>':'<p class="hint">开启联动后按账户股票池采集；等待开盘期间不发出网络采集请求。</p>';
      const plan=workspacePlan();
      if(!intraday.readFailed&&plan!=='未运行'&&plan!=='正常运行')$('intradayStatus').textContent=plan;
      controls();
    }catch(e){collection={enabled:false,readFailed:true};$('collectionStatus').textContent='读取失败：'+e.message;}
  }
  function workflowView(){
    let target='marketScreen',advice='先在第1步筛选股票，或在第2步读取已有平台策略，再创建模拟账户。';
    if(pending){target='uncertain';advice='先核对上次操作结果，再继续配置或交易。';}
    else if(state.available){
      if(state.halted||!state.integrity?.ok){target='riskPanel';advice='当前账户存在风控或核对问题。先查看运行记录与策略计划，处理后再开启。';}
      else if(state.source==='virtual'){target='accountSetup';advice='当前是虚拟行情演练账户。要联动真实股票采集，请在第2步选择“实际报价模拟”并创建账户；合成演练使用“虚拟行情推进”。';}
      else if(!state.accountSetup){target='accountSetup';advice='当前账户尚未绑定策略配置。请在第2步从平台策略或筛选结果创建实际报价账户。';}
      else if(!['platform','market-screen'].includes(state.accountSetup.sourceKind)){target='manualOrder';advice='当前为导入配置账户，可手动模拟。要自动联动，请在第2步改用平台策略或市场筛选结果创建账户。';}
      else if(collection.enabled&&collection.accountId===state.id){
        target=collection.phase==='waiting'?'intradayPanel':'holdingsPanel';
        advice=collection.phase==='waiting'?'第4步已安排，正在等待开盘。无需重复开启；开盘后到第5步查看持仓与委托。':'已进入第5步：持续观察行情、策略计划与委托；需要干预时先人工接管，收盘后核对账表并复盘。';
      }else{target='intradayPanel';advice='策略账户已创建。下一步核对第3步股票池与数据，再到第4步确认策略编号并开启采集与交易联动；委托仍需当日有效且已准入的信号。';}
    }
    $('workflowAdvice').textContent=advice;$('workflowNext').href='#'+(legacyRoutes[target]||'flow');$('workflowNext').dataset.guideTarget=target;
    const accountText=state.available?(state.accountName||'模拟账户')+' · '+(state.source==='virtual'?'虚拟演练':'实际报价')+' · '+(state.quotes?.length||0)+'只 · '+(state.halted?'风控暂停':collection.enabled&&collection.accountId===state.id?(collection.phase==='waiting'?'等待开盘':'联动运行中'):'联动未开启'):'尚未选择账户 · 可从选股或账户配置开始';
    $('flowAccount').textContent=accountText;$('moduleAccount').textContent='当前账户：'+accountText;workspaceView();
  }
  const workflowNarrow=window.matchMedia?.('(max-width: 920px)');
  function expandWorkflow(expanded){
    $('workflowPanel').dataset.collapsed=String(!expanded);
    $('workflowToggle').ariaExpanded=String(expanded);
    $('workflowToggle').textContent=expanded?'收起':'展开';
  }
  expandWorkflow(!workflowNarrow?.matches);
  $('workflowToggle').onclick=()=>expandWorkflow($('workflowPanel').dataset.collapsed==='true');
  workflowNarrow?.addEventListener('change',event=>expandWorkflow(!event.matches));
  const moduleRoutes={
    screen:{view:'viewScreen',title:'选策略与股票',description:'按策略筛选候选，核对日期与入选结果后，继续配置账户。',step:1,target:'marketScreen'},
    setup:{view:'viewSetup',title:'配置并创建账户',description:'核对策略来源、模式、资金与股票目标，分析后创建独立模拟账户。',step:2,target:'accountSetup'},
    execution:{view:'viewExecution',title:'接入数据，检查执行条件',description:'核对账户股票池、双源报价和采集口径；数据接通后仍需通过策略准入。',step:3,target:'liveWorkspace'},
    plan:{view:'viewExecution',title:'运行计划与策略执行',description:'核对策略编号、运行间隔与风控，再显式开启联动；盘前可安排等待开盘。',step:4,target:'intradayPanel'},
    monitor:{view:'viewMonitor',title:'盘中观察与干预',description:'持续查看资产、持仓、委托与风控，需要手动操作时先人工接管。',step:5,target:'holdingsPanel'},
    activity:{view:'viewActivity',title:'模拟交易动态',description:'按时间查看当前模拟账户的权益走势、委托、成交、资金流水和运行记录。',step:6,target:'activityRows'},
    review:{view:'viewReview',title:'收盘核对与复盘',description:'核对权益、成交费用与资金流水，按需导出完整账本。',target:'reportPanel'},
    accounts:{view:'viewAccounts',title:'账户管理',description:'核对当前账户，或从已保存账户中选择并恢复。恢复后需重新开启所需运行。',target:'accountPanel'},
    tools:{view:'viewTools',title:'进阶工具与规则',description:'查看规则与验收，或进行信号、严格行情接口测试。',target:'advancedTools'},
  };
  const moduleOrder=['screen','setup','execution','plan','monitor','activity'];
  const legacyRoutes={workflowPanel:'flow',overviewPanel:'accounts',assetsPanel:'monitor',accountPanel:'accounts',marketScreen:'screen',accountSetup:'setup',liveWorkspace:'execution',livePanel:'execution',intradayPanel:'plan',holdingsPanel:'monitor',manualOrder:'monitor',virtualControls:'monitor',ordersPanel:'monitor',equityPanel:'review',riskPanel:'monitor',reportPanel:'review',activityRows:'activity',advancedTools:'tools',strategyPanel:'tools',uncertain:'flow'};
  let currentPage='flow';
  function pageFromHash(){const hash=(window.location?.hash||'').slice(1);return hash==='flow'||Object.hasOwn(moduleRoutes,hash)?hash:Object.hasOwn(legacyRoutes,hash)?legacyRoutes[hash]:'flow';}
  function showPage(page,{history=false,focus=false,notify=true}={}){
    page=page==='flow'||Object.hasOwn(moduleRoutes,page)?page:'flow';currentPage=page;
    $('paperLayout').dataset.page=page;
    $('workspaceBackTop').hidden=!moduleRoutes[page];
    if($('workspaceAccountRail')){$('workspaceAccountRail').dataset.activityExpanded=String(activityAccountsExpanded);$('workspaceAccountToggle').setAttribute('aria-expanded',String(activityAccountsExpanded));$('workspaceAccountToggle').textContent=activityAccountsExpanded?'收起账户列表':'展开账户列表';}
    for(const route of Object.values(moduleRoutes))$(route.view).hidden=route.view!==moduleRoutes[page]?.view;
    const route=moduleRoutes[page];$('moduleHeading').hidden=!route;$('modulePagination').hidden=!route;
    if(route){
      $('moduleTitle').textContent=route.title;$('moduleDescription').textContent=route.description;$('moduleStep').textContent=route.step?'第 '+route.step+' / 6 步':'辅助功能';
      const position=moduleOrder.indexOf(page),previous=page==='review'?'activity':position>0?moduleOrder[position-1]:'flow',next=position>=0&&position<moduleOrder.length-1?moduleOrder[position+1]:'flow';
      $('modulePrevious').href='#'+previous;$('modulePrevious').dataset.pageLink=previous;$('modulePrevious').textContent=previous==='flow'?'← 返回逻辑链':'← 上一步：'+moduleRoutes[previous].title;
      $('moduleNext').href='#'+next;$('moduleNext').dataset.pageLink=next;$('moduleNext').textContent=next==='flow'?'返回逻辑链 →':'下一步：'+moduleRoutes[next].title+' →';
      const root=$(route.target);if(root&&['marketScreen','accountSetup','liveWorkspace','reportPanel','advancedTools'].includes(route.target))root.open=true;if(page==='plan')$('liveWorkspace').open=true;
    }
    for(const link of document.querySelectorAll('#workflowPanel .workflow-link')){
      const selected=legacyRoutes[link.dataset.guideTarget]===page;link.closest('li').classList.toggle('is-reading',selected);
      if(selected)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');
    }
    if(page==='flow')expandWorkflow(true);else if(workflowNarrow?.matches)expandWorkflow(false);
    if(history&&window.location?.hash!=='#'+page){if(embedded)window.history?.replaceState(null,'','#'+page);else window.history?.pushState(null,'','#'+page);}
    if(focus){window.scrollTo?.({top:0,behavior:'instant'});(route?$('moduleTitle'):$('workflowTitle')).focus?.({preventScroll:true});}
    workspaceTabs('flow');chart();
    if(page==='execution')refreshStrategyData();
    if(notify)postPlatform({type:'paper-workspace:route',page});
  }
  document.addEventListener('click',event=>{
    const related=event.target.closest?.('a[href^="/#paper/"]');
    if(related&&embedded&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey&&!event.button){const page=/^\/#paper\/([a-z]+)$/.exec(related.getAttribute('href'))?.[1];if(['data','autosync','backtest','step','observe','replay'].includes(page)){event.preventDefault();postPlatform({type:'paper-workspace:route',page,...(page==='observe'&&related.dataset.paperSource==='strategy-collection'?{source:'strategy-collection'}:{})});return;}}
    const link=event.target.closest?.('[data-page-link], [data-guide-target]');if(!link||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||event.button>0)return;
    if(link.id==='workspaceBackTop'){
      if(embedded){event.preventDefault();postPlatform({type:'paper-workspace:route',page:'flow'});}
      return;
    }
    const target=link.dataset.guideTarget,page=link.dataset.pageLink||legacyRoutes[target];if(!page)return;
    event.preventDefault();showPage(page,{history:true,focus:true});
    if(target&&target!==moduleRoutes[page]?.target&&$(target))for(let node=$(target);node;node=node.parentElement)if(node.tagName==='DETAILS')node.open=true;
  });
  window.addEventListener('hashchange',()=>showPage(pageFromHash(),{focus:true}));
  window.addEventListener('popstate',()=>showPage(pageFromHash(),{focus:true}));
  showPage(pageFromHash(),{notify:false});
  if(embedded){
    window.addEventListener('message',event=>{
      if(event.origin!==window.location.origin||event.source!==window.parent||event.data?.type!=='paper-workspace:navigate'||!['flow',...Object.keys(moduleRoutes)].includes(event.data.page))return;
      if(currentPage!==event.data.page)showPage(event.data.page,{history:true,focus:true,notify:false});
      const target={manualOrder:'monitor',ordersPanel:'monitor',virtualControls:'monitor'}[event.data.target]===event.data.page?$(event.data.target):null;
      if(target&&!target.hidden){if(target.tagName==='DETAILS')target.open=true;target.scrollIntoView?.({block:'start'});}
      else if(event.data.target==='virtualControls')notice('虚拟演练需要虚拟行情账户；请先从逻辑链的自定义账户创建虚拟账户，或在账户恢复中恢复已有虚拟账户。');
    });
    let heightFrame=null;
    const measure=()=>{heightFrame=null;postPlatform({type:'paper-workspace:height',height:Math.ceil($('paperLayout').getBoundingClientRect().height)});};
    const scheduleHeight=()=>{if(heightFrame===null)heightFrame=window.requestAnimationFrame(measure);};
    if(typeof ResizeObserver!=='undefined')new ResizeObserver(scheduleHeight).observe($('paperLayout'));
    window.addEventListener('resize',scheduleHeight);document.addEventListener('toggle',scheduleHeight,true);scheduleHeight();
  }
  async function refresh({quiet=false}={}){
    const token=++deskGeneration;
    refreshing=true;
    try{
      const next=await read('state');
      if(token!==deskGeneration)return;
      const reconnect=state.readFailed||state.available&&next.id!==state.id;
      state=next;$('deskOffline').hidden=true;render();
      if(reconnect)await accountList();
      await liveView();await intradayView();await collectionView();
      if(token!==deskGeneration)return;
      workflowView();if(currentPage==='execution')refreshStrategyData();
      if(!quiet&&!freshSetup)notice(state.lastAction||'账户读取完成，未自动创建委托');
    }catch(e){
      if(token!==deskGeneration)return;
      notice(e.message,true);state={...state,readFailed:true};
      $('deskOffline').hidden=false;$('deskLogin').hidden=e.status!==401;
      $('deskOfflineReason').textContent=e.message+(state.available?' 正显示上次读取的账户。':' 暂时无法核对账户。')+' 请刷新后再操作。';
      render();
      if(busy&&quiet)throw e;
    }finally{if(token===deskGeneration)refreshing=false;}
  }
  async function refreshStrategyData(){
    if(!state.accountSetup||!state.executionPolicy){$('liveCollectionContext').textContent='创建实际报价策略账户后，可联动采集中心。';return;}
    if(strategyDataAccount!==state.id)$('liveCollectionContext').textContent='正在核对当前账户的采集中心关联…';
    if(strategyDataReading||strategyDataAccount===state.id&&Date.now()-strategyDataAt<15000)return;
    const accountId=state.id;strategyDataReading=true;
    try{const response=await fetchBounded('/paper/api/strategy-collection/status',{cache:'no-store'}),value=await response.json();if(!response.ok)throw apiError(response,value);if(state.id!==accountId)return;
      const expected=(state.quotes||[]).map(q=>q.code).sort().join(','),matches=value.accountId===accountId&&[...(value.codes||[])].sort().join(',')===expected;
      $('liveCollectionContext').textContent=matches&&value.enabled?'采集中心已跟随当前账户 · '+value.targetCount+'只 · '+(value.collector?.nextSessionAt?'下次 '+date(value.collector.nextSessionAt):value.collector?.automaticEnabled?'按自动计划更新':'自动计划未开启')+'。行情缓存与账户接收分别核对；账户有效报价仍以上方检查为准。':matches?'采集中心已识别本账户股票池，尚未开启数据跟随；可进入关联行情开启。':'采集中心关联尚待核对，请查看采集任务。';strategyDataAccount=accountId;strategyDataAt=Date.now();
    }catch(error){if(state.id===accountId)$('liveCollectionContext').textContent='采集中心关联读取失败：'+error.message;}
    finally{strategyDataReading=false;if(state.id!==accountId&&currentPage==='execution')refreshStrategyData();}
  }
  async function guarded(fn){
    if(busy)return;
    if(pending){notice('请先核对尚未确认的操作。',true);return;}
    deskGeneration++;listGeneration++;refreshing=false;busy=true;controls();
    try{await fn();await accountList();}
    catch(e){notice(e.message,true);feedback(e.message,true);}
    finally{busy=false;controls();}
  }
  function expectedAccount(){
    if(state.readFailed)throw Error('请刷新核对账户。');
    return {expected_id:state.id??null,expected_revision:state.revision??null};
  }
  function switched(next,verb,keepDraft=false){
    const old=state;state=next;
    if(!keepDraft){freshSetup=false;setupUserEdited=false;if(!state.accountSetup)clearSetup(false);}
    render();selectedPrice();notice(state.lastAction);savedFeedback(old,verb);
    if(keepDraft)feedback($('deskFeedback').textContent+' 已保留未提交的草稿。');
    if(!state.accountSetup)loadSetupCatalog().catch(setupFailure);
    $('workspaceAccountRail').scrollIntoView?.({block:'start'});
  }
  async function mutate(body){const displayed=state.id;await refresh({quiet:true});if(!state.available)throw Error('请先新建账户');if(displayed!==state.id)throw Error('当前账户已切换，已刷新页面；请重新核对后操作');const payload={...body,account_id:state.id,expected_revision:state.revision,request_id:rid()};state=await post('action',payload);render();notice(state.lastAction||'操作已保存');return state;}
  const orderInput=()=>({code:$('code').value,side:$('side').value,type:$('type').value,price:Number($('price').value),qty:Number($('qty').value),tif:$('tif').value});
  function selectedPrice(){const q=state.quotes?.find(q=>q.code===$('code').value);if(q)$('price').value=(q.ask||q.last||0).toFixed(2);$('previewResult').textContent='价格已按所选股票最新卖一填写；提交前请核对方向与数量。';}
  async function begin(source){const body={source,initialCash:Number($('initialCash').value),count:Number($('count').value),request_id:rid(),...expectedAccount()};if(source==='external')body.codes=$('externalCodes').value.split(/[,，\s]+/).filter(Boolean);if($('setupName').value.trim())body.accountName=$('setupName').value.trim();switched(await post('begin',body),'已创建');}
  function download(name,type,content){const link=document.createElement('a'),url=URL.createObjectURL(new Blob([content],{type}));link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  // Quote text cells to prevent spreadsheet formula interpretation in exported CSV.
  const csv=rows=>'\ufeff'+rows.map(row=>row.map(v=>'"'+String(typeof v==='string'&&/^[=+@-]/.test(v)?"'"+v:v??'').replace(/"/g,'""')+'"').join(',')).join('\r\n');
  $('refresh').onclick=()=>guarded(async()=>{await refresh();});
  $('begin').onclick=()=>guarded(()=>begin('virtual'));$('beginExternal').onclick=()=>guarded(()=>begin('external'));
  function saveSetupInputs(){try{localStorage.setItem(setupKey,JSON.stringify({schema:'paper.setup-input.v1',fresh:freshSetup,accountId:setupAccountId,edited:setupUserEdited,screenId:setupScreenId,signal:setupSignal,strategyId:setupScreenId||setupSignal?'':$('setupStrategy').value,sourceLabel:$('setupSource').textContent,fields:Object.fromEntries(setupFields.map(id=>[id,$(id).value])),autoName:setupAutoName,autoAllocation:setupAutoAllocation,autoTargets:setupAutoTargets,allocationManual:setupAllocationManual}));}catch{/* Read-only input convenience never blocks server validation. */}}
  function restoreSetupInputs(){try{const text=localStorage.getItem(setupKey);if(!text||text.length>40000)return;const saved=JSON.parse(text);if(saved?.schema!=='paper.setup-input.v1'||!saved.fields)return;
    setupScreenId=typeof saved.screenId==='string'&&/^[a-f0-9-]{36}$/.test(saved.screenId)?saved.screenId:null;setupSignal=!setupScreenId&&saved.signal?.schema_version==='signal.v1'?saved.signal:null;
    const strategy=!setupScreenId&&!setupSignal&&/^[A-Za-z0-9._:-]{1,96}$/.test(saved.strategyId||'')?saved.strategyId:'';
    freshSetup=saved.fresh===true;
    if(!setupScreenId&&!setupSignal&&!strategy&&!freshSetup&&!saved.edited)return;
    for(const id of setupFields)if(typeof saved.fields[id]==='string')$(id).value=saved.fields[id];
    setupAccountId=typeof saved.accountId==='string'?saved.accountId:null;setupUserEdited=saved.edited===true||saved.edited===undefined&&!!saved.fields.setupTargets?.trim();
    $('setupStrategy').innerHTML='<option value="'+(setupScreenId?'__market_screen__':setupSignal?'__imported__':esc(strategy))+'">'+esc(saved.sourceLabel||'已保存的策略来源')+'</option>';
    setupAutoName=typeof saved.autoName==='string'?saved.autoName:'';setupAutoAllocation=typeof saved.autoAllocation==='string'?saved.autoAllocation:'';setupAutoTargets=typeof saved.autoTargets==='string'?saved.autoTargets:'';setupAllocationManual=saved.allocationManual===true;
    $('setupSource').textContent=saved.sourceLabel||'已恢复策略来源';$('setupStatus').textContent='已恢复配置输入；点击分析重新校验来源并生成草案。';
  }catch{/* Invalid saved inputs do not become a trusted source. */}}
  function hydrateSetupFromAccount({force=false}={}){
    const profile=state.accountSetup;if(!state.available||!profile||!profile.targets?.length||setupUserEdited&&!force)return false;
    freshSetup=false;$('setupFile').value='';
    setupVersion++;setupSourceVersion++;setupAccountId=state.id;setupUserEdited=false;setupDraft=null;setupApplied=null;setupSignal=null;
    setupScreenId=profile.sourceKind==='market-screen'?profile.screenId:null;
    const label=(state.accountName||profile.strategyId)+' · 当前账户 · '+profile.targets.length+'只';
    sourceOption(setupScreenId?'__market_screen__':profile.strategyId,label);
    $('setupSource').textContent=label;$('setupName').value=state.accountName||profile.strategyId;setupAutoName=$('setupName').value;
    $('setupMode').value=state.source==='external'?'external':'virtual';$('initialCash').value=String(state.initialCash);
    $('setupProvider').value=state.sourceBinding?.includes('.tencent.')?'tencent':'sina';
    $('setupAllocation').value=String(Number(((profile.allocationScale??1)*100).toFixed(4)));setupAutoAllocation=$('setupAllocation').value;setupAllocationManual=true;
    $('setupTargets').value=profile.targets.map(row=>row.symbol+' '+Number((row.target_weight*100).toFixed(8))+' '+(row.target_quantity??'auto')).join('\n');setupAutoTargets='';
    $('count').value=String(profile.targets.length);$('setupPreview').hidden=true;$('setupLogin').hidden=true;
    $('setupAdvice').textContent='已从当前账户回填 '+profile.targets.length+'只股票、目标权重、资金比例及报价来源。';
    $('setupStatus').className='hint';$('setupStatus').textContent='已关联当前账户。修改后分析可创建新账户；当前账户继续使用原配置。';
    saveSetupInputs();return true;
  }
  function clearSetup(fresh){
    setupVersion++;setupSourceVersion++;freshSetup=fresh;
    setupSignal=setupScreenId=setupAccountId=setupDraft=setupApplied=null;
    const blank=$('begin').closest?.('details');if(blank)blank.open=false;
    setupUserEdited=setupAllocationManual=false;
    setupAutoName=setupAutoAllocation=setupAutoTargets='';
    for(const id of ['setupFile','setupName','setupAllocation','setupTargets'])$(id).value='';
    $('initialCash').value='1000000';$('count').value='3';
    $('setupMode').value='virtual';$('setupProvider').value='sina';
    sourceOption('','请选择平台策略');
    $('setupPreview').hidden=$('setupLogin').hidden=true;
    for(const id of ['setupSummary','setupRows','setupWarnings','setupAdviceReason'])$(id).innerHTML='';
    $('setupSource').textContent='尚未选择策略';
    $('setupAdvice').textContent='选择一项策略或导入信号，分析后可调整资金和目标。';
    $('setupStatus').className='hint';
    $('setupStatus').textContent='尚未创建。分析和编辑不会改变当前账户。';
    if(!state.executionPolicy){$('liveCodes').value='';$('liveProvider').value='sina';$('intradayStrategyId').value='';}
    if(fresh){notice('新账户尚未创建，当前账户及其记录已保留。');saveSetupInputs();}
    else try{localStorage.removeItem(setupKey);}catch{/* Storage may be unavailable. */}
    controls();
  }
  const replaceDraft=()=>!setupUserEdited||!window.confirm||window.confirm('有一份尚未创建的账户草稿。确定放弃这份草稿？已保存的账户不受影响。');
  $('workspaceNew').onclick=$('deskReset').onclick=async()=>{
    if(busy||pending||state.readFailed||!replaceDraft())return;
    setWorkspaceAccountExpanded(false);feedback('');clearSetup(true);
    showPage('setup',{history:true,focus:true});$('accountSetup').open=true;
    $('accountSetup').scrollIntoView?.({block:'start'});
    try{await loadSetupCatalog();}catch(e){setupFailure(e);}
  };
  $('setupUseCurrent').onclick=()=>{if(busy||pending||!replaceDraft())return;hydrateSetupFromAccount({force:true});notice('已回填当前账户配置，未修改账户或开启交易。');controls();};
  function syncSetupExecution(){
    const source=hasSetupSource(),draft=setupDraft,applied=setupApplied;
    const current=state.available&&!!state.executionPolicy,profile=state.accountSetup;
    $('liveCodes').readOnly=source||current;$('liveProvider').disabled=source||current||busy;
    if(current){$('liveCodes').value=state.quotes.map(row=>row.code).join(',');$('liveProvider').value=state.sourceBinding.includes('.tencent.')?'tencent':'sina';if(profile)$('intradayStrategyId').value=profile.strategyId;}
    else if(draft){$('liveCodes').value=draft.rows.map(row=>row.symbol).join(',');$('liveProvider').value=draft.provider;$('intradayStrategyId').value=draft.strategyId;}
    else if(!source&&applied){setupApplied=null;}
    $('liveBegin').hidden=current;$('liveBegin').textContent=source?'按策略草案创建实际报价账户':'新建实际报价账户';
    $('liveConfigHint').textContent=current?'股票与报价来源已关联当前账户；行情更新和运行计划均使用这 '+state.quotes.length+'只股票。':source?(draft?'股票代码已跟随 '+draft.strategyName+' · '+draft.count+'只'+(draft.mode==='virtual'?'；当前草案为虚拟演练，请进入第2步创建或切换实际报价模式。':'；创建后第3步自动使用该账户。'):'策略草案尚未生成，请在第2步分析配置。'):'尚无策略账户，请先到第2步配置。';
    const draftChanged=current&&source&&(setupAccountId!==state.id||setupUserEdited||!!draft);
    $('liveAccountContext').textContent=current?'当前账户：'+(state.accountName||state.id.slice(0,8))+' · '+state.quotes.length+'只 · 初始资金 '+money(state.initialCash)+'元'+(profile?' · 策略资金比例 '+Number(((profile.allocationScale??1)*100).toFixed(4))+'%':''):'';
    $('liveDraftContext').hidden=!draftChanged;$('liveDraftContext').textContent='第2步有尚未创建的新配置；当前行情仍关联上方已保存账户。新账户创建后自动切换。';
    $('deskDraftTitle').textContent=freshSetup||setupUserEdited?'新建账户 · 未提交':profile?'当前账户配置':'新建账户';
    $('setupUseCurrent').hidden=!profile;$('setupUseCurrent').disabled=busy||!!pending||!!state.readFailed;
    $('setupContext').textContent=freshSetup?(state.available?'当前使用「'+accountLabel(state)+'」 '+state.id.slice(0,8)+'。创建成功后原账户保留在已保存列表，新账户暂停运行。':'每个账户独立绑定一项策略，创建后默认暂停。'):profile?(setupAccountId===state.id&&!setupUserEdited?'配置已关联当前账户：':'当前使用账户：')+(state.accountName||profile.strategyId)+' · '+profile.targets.length+'只'+(setupUserEdited?'；下方保留编辑中的新配置，可点击回填恢复当前账户。':'。第3步自动使用该账户的股票和报价来源。'):'未创建策略账户；选择有股票的策略后自动生成草案。';
  }
  function invalidateSetup(){setupUserEdited=true;setupVersion++;setupDraft=null;$('setupPreview').hidden=true;$('setupLogin').hidden=true;$('setupStatus').className='hint';$('setupStatus').textContent='配置已修改，请重新分析；资金比例和股票目标留空时会重新生成策略建议。';saveSetupInputs();controls();}
  for(const id of ['setupName','setupMode','initialCash','setupProvider','setupTargets'])$(id).oninput=invalidateSetup;
  $('setupAllocation').oninput=()=>{setupAllocationManual=$('setupAllocation').value.trim()!=='';invalidateSetup();};
  function resetSetupSuggestions({name=false}={}){setupAutoAllocation='';setupAutoTargets='';setupAllocationManual=false;$('setupTargets').value='';$('setupAllocation').value='';if(name){if(!freshSetup||$('setupName').value===setupAutoName)$('setupName').value='';setupAutoName='';}invalidateSetup();}
  function sourceOption(value,label){$('setupStrategy').innerHTML='<option value="'+esc(value)+'">'+esc(label)+'</option>';$('setupStrategy').value=value;}
  $('setupStrategy').onchange=async()=>{if(['__market_screen__','__imported__'].includes($('setupStrategy').value))return;setupAccountId=null;setupSourceVersion++;setupSignal=null;setupScreenId=null;setupApplied=null;$('setupFile').value='';resetSetupSuggestions({name:true});const item=setupCatalog.strategies.find(s=>s.strategy_id===$('setupStrategy').value);if(item&&!(item.selected_count>0)){$('setupSource').textContent='该策略当前没有股票目标';setupFailure(Error('所选策略目前为0只股票，无法生成账户配置。请选择有股票的策略，或在第1步完成选股。'));return;}$('setupSource').textContent='已选择平台策略，正在自动分析';if($('setupStrategy').value)await guarded(analyzeSetup);else $('setupSource').textContent='尚未选择策略';};
  $('setupFile').onchange=async()=>{const token=++setupSourceVersion;setupSignal=null;setupScreenId=null;setupApplied=null;$('setupStrategy').value='';resetSetupSuggestions({name:true});try{const file=$('setupFile').files?.[0];if(!file)return;if(file.size>12000)throw Error('JSON文件超过12KB，请使用不含报告和源码的 signal.v1');const signal=JSON.parse(await file.text());if(token!==setupSourceVersion)return;setupSignal=signal;sourceOption('__imported__','导入JSON · '+(signal.metadata?.strategy_name||signal.strategy_id||file.name));$('setupSource').textContent='已导入 '+file.name+'，正在自动分析';saveSetupInputs();await guarded(analyzeSetup);}catch(error){if(token===setupSourceVersion){$('setupSource').textContent=error.message;$('setupStatus').textContent='导入失败：'+error.message;$('setupStatus').className='hint bad';}}};
  async function loadSetupCatalog(){const sourceVersion=setupSourceVersion,chosen=$('setupStrategy').value,catalog=await read('setup-catalog');setupCatalog={strategies:catalog.strategies||[]};if(sourceVersion!==setupSourceVersion)return;const currentLabel=$('setupSource').textContent;
    const retained=chosen&&!setupCatalog.strategies.some(s=>s.strategy_id===chosen)?'<option value="'+esc(chosen)+'">'+esc(currentLabel)+'</option>':'';
    $('setupStrategy').innerHTML='<option value="">请选择平台策略</option>'+retained+setupCatalog.strategies.map(s=>'<option value="'+esc(s.strategy_id)+'"'+(!(s.selected_count>0)&&s.strategy_id!==chosen?' disabled':'')+'>'+esc(s.strategy_name)+' · '+(s.selected_count||0)+'只 · '+esc(s.action==='TARGET_PORTFOLIO'?'目标组合':'仅记录')+(!(s.selected_count>0)?' · 暂无股票目标':'')+'</option>').join('');$('setupStrategy').value=chosen;
    if(!hasSetupSource())$('setupSource').textContent='已读取 '+setupCatalog.strategies.length+' 条平台策略；选择有股票的策略后自动生成配置';
  }
  $('setupLoad').onclick=()=>guarded(async()=>{try{await loadSetupCatalog();}catch(error){setupFailure(error);throw error;}});
  function setupFailure(error){$('setupStatus').textContent='分析未完成：'+error.message;$('setupStatus').className='hint bad';$('setupLogin').hidden=error.status!==401;}
  async function analyzeSetup(){
    setupDraft=null;$('setupPreview').hidden=true;$('setupLogin').hidden=true;$('setupStatus').className='hint';$('setupStatus').textContent='正在按策略分析类型、资金比例和股票目标…';saveSetupInputs();controls();
    const version=setupVersion,sourceVersion=setupSourceVersion;
    try{
      if(!hasSetupSource())throw Error('请先选择平台策略，导入JSON，或在第1步点击“使用此结果配置模拟账户”。资金比例和股票目标均可留空。');
      const enteredName=$('setupName').value.trim(),body={mode:$('setupMode').value,initial_cash:Number($('initialCash').value),account_name:enteredName===setupAutoName?'':enteredName,provider:$('setupProvider').value};
      const allocation=$('setupAllocation').value.trim();if(allocation&&(setupAllocationManual||allocation!==setupAutoAllocation))body.allocation_scale=Number(allocation)/100;
      if(setupScreenId)body.screen_id=setupScreenId;else if(setupSignal)body.signal=setupSignal;else body.strategy_id=$('setupStrategy').value;
      const lines=$('setupTargets').value.trim();if(lines&&lines!==setupAutoTargets)body.targets=lines.split(/\r?\n/).filter(line=>line.trim()).map(line=>{const fields=line.trim().split(/[,，\s]+/);if(![2,3].includes(fields.length)||!Number.isFinite(Number(fields[1])))throw Error('每行请填写：股票代码 权重% [目标股数或auto]');const row={symbol:fields[0],asset_type:'stock',target_weight:Number(fields[1])/100};if(fields.length===3){if(fields[2].toLowerCase()==='auto')row.target_quantity=null;else{const qty=Number(fields[2]);if(!Number.isSafeInteger(qty)||qty<0||qty%100)throw Error('目标股数需为非负100股整数倍，或填写auto');row.target_quantity=qty;}}return row;});
      analyzingVersion=version;
      workspaceSteps(workspacePlan());
      const draft=await post('setup-preview',body,false);if(version!==setupVersion||sourceVersion!==setupSourceVersion)return;
      setupDraft=draft;setupApplied=draft;if(!body.account_name||body.account_name===setupAutoName)setupAutoName=draft.strategyName.slice(0,40);$('setupName').value=draft.accountName;$('count').value=draft.count;
      const percentage=String(Number((draft.allocationScale*100).toFixed(4)));$('setupAllocation').value=percentage;if(body.allocation_scale===undefined){setupAutoAllocation=percentage;setupAllocationManual=false;}
      const targets=draft.rows.map(row=>row.symbol+' '+Number((row.target_weight*100).toFixed(8))+' '+(row.target_quantity??'auto')).join('\n');$('setupTargets').value=targets;if(!body.targets)setupAutoTargets=targets;
      const advice=draft.recommendation;$('setupAdvice').textContent='识别类型：'+advice.strategyType+' · 建议资金比例 '+Number((advice.suggestedScale*100).toFixed(4))+'% · 建议目标仓位 '+Number((advice.targetWeight*100).toFixed(4))+'% · 现金 '+Number((advice.cashWeight*100).toFixed(4))+'% · '+draft.count+'只股票目标已填入。';$('setupAdviceReason').textContent=advice.allocationReason+' '+advice.targetReason+' '+advice.notes.join(' ');
      $('setupSummary').textContent=draft.count+'只股票 · 初始资金 '+money(draft.initialCash)+'元 · 资金比例 '+Number((draft.allocationScale*100).toFixed(4))+'% · 实际目标仓位 '+Number((draft.targetWeight*100).toFixed(4))+'% · 现金目标 '+Number((draft.cashWeight*100).toFixed(4))+'%'+(draft.estimatedInvestment==null?' · 股数与金额待完整参考报价':' · 按参考价整手估算 '+draft.estimatedHoldingCount+'/'+draft.count+'只、'+money(draft.estimatedInvestment)+'元（不含费用）');
      table('setupRows',['原股票 / 账户代码','配置权重 / 实际权重','参考价','目标股数估算'],draft.rows.map(row=>[esc(row.symbol)+'<small>'+esc(row.accountCode)+'</small>',Number((row.target_weight*100).toFixed(4))+'%<small>账户 '+Number((row.effectiveWeight*100).toFixed(4))+'%</small>',money(row.referencePrice)+'<small>'+esc(row.referenceKind==='synthetic'?'合成价格':row.stale?'参考报价过期':'参考报价')+'</small>',row.estimatedQuantity==null?'待有效行情':esc(row.estimatedQuantity)+'<small>'+(row.target_quantity==null?'按权重估算':'显式股数优先')+'</small>']));
      $('setupWarnings').innerHTML=draft.warnings.map(w=>'<p>'+esc(w)+'</p>').join('');$('setupPreview').hidden=false;$('setupSource').textContent=(draft.sourceKind==='market-screen'?'市场筛选 · ':'')+draft.strategyName+' · '+draft.count+'只 · 已生成草案';$('setupStatus').textContent='分析完成，建议值已填入；可直接创建暂停账户，也可修改后重新分析。';saveSetupInputs();controls();if($('notice').className==='bad')notice('配置分析完成；当前账户未修改。');
    }catch(error){if(version===setupVersion&&sourceVersion===setupSourceVersion)setupFailure(error);}
    finally{
      if(analyzingVersion===version)analyzingVersion=null;
      workspaceSteps(workspacePlan());
    }
  }
  $('setupAnalyze').onclick=()=>guarded(analyzeSetup);
  $('setupSuggest').onclick=()=>guarded(async()=>{resetSetupSuggestions();await analyzeSetup();});
  async function createSetupAccount(){
    if(!setupDraft)throw Error('请先分析配置');
    switched(await post('setup-create',{preview_id:setupDraft.previewId,request_id:rid(),...expectedAccount()}),'已创建');
    $('setupStatus').textContent='已创建「'+state.accountName+'」并暂停，第3步股票和来源已关联。';
  }
  $('setupCreate').onclick=()=>guarded(createSetupAccount);

  async function screenView(){
    if(screenReading)return;screenReading=true;
    try{const received=await read('screen-state');if(!received||typeof received!=='object')throw Error('市场筛选状态不可用');screen=received;const c=screen.coverage||{},r=screenResult(),dates=c.availableDates||[],chosen=$('screenDate').value;
      $('screenCoverage').textContent='市场日线：'+(c.publishedThrough||'未发布')+' · 原策略最新可用日：'+(c.latestAvailableDate||'暂无')+' · 股票池：原策略沪深300历史成分';
      const options=dates.length?dates.map(row=>'<option value="'+esc(row.date)+'">'+esc(row.date)+(row.date<c.publishedThrough?' · 历史截面':' · 最新已完成日K')+'</option>').join(''):'<option value="">暂无可用日期，请补齐数据</option>';
      if($('screenDate').innerHTML!==options)$('screenDate').innerHTML=options;
      $('screenDate').value=dates.some(row=>row.date===chosen)?chosen:c.latestAvailableDate||'';
      $('screenDateHint').textContent=c.error?'数据检查异常：'+c.error:c.historicalOnly?'当前可用结果是历史截面；比市场日线落后 '+c.gapTradingDays+' 个交易日。选股门槛保持原值，逐股文件仍会在运行时复核。':dates.length?'按所选交易日收盘后的完整日K计算；当天盘中价格不会充当收盘价。':'缺少原策略历史成分、复权或状态数据，尚不能进行选股评估。';
      $('screenStatus').textContent=screen.running?'正在检查 '+screen.processed+'/'+screen.total+'，数据合格 '+(screen.eligible||0)+' 只':screen.error||(r?.analysis?.status==='data_unavailable'?'数据准备未通过 · 尚未进行策略评估':r?.analysis?.status==='no_match'?'已完成策略评估 · 没有股票符合门槛':({ready:'筛选已完成',cancelled:'筛选已取消',idle:'尚未筛选'}[screen.state]||screen.state));
      if(r&&r.id!==screen.result?.id)$('screenStatus').textContent='正在查看最近有效结果 '+r.dataDate+'；不是最近失败日期的选股结果。';
      $('screenPreview').hidden=!r;
      if(r){if(screenRenderedId!==r.id){$('screenRejectedRows').innerHTML='';screenRenderedId=r.id;}$('screenSummary').textContent=r.analysis?.status==='data_unavailable'?r.dataDate+' · 数据证据不足 · 策略门槛尚未评估（不代表0只符合）':r.dataDate+' · 市场已发布 '+r.universe.published+'只 · 原策略成分 '+r.universe.sourceMembers+'只 · 数据合格 '+r.universe.eligible+'只 · 通过门槛 '+r.matched+'只 · 可配置 '+r.selected.length+'只';
        table('screenRows',['排名 / 股票','加权K线 / 趋势','派发风险 / 综合分','入选原因'],r.selected.map(row=>[row.rank+' · '+esc(row.name)+'<small>'+esc(row.code)+'</small>',Number(row.values.weighted_kline_score).toFixed(4)+' / '+Number(row.values.trend_context).toFixed(4),Number(row.values.distribution_risk).toFixed(4)+' / '+Number(row.score).toFixed(4),esc(row.reason)]));
        if(r.analysis?.status==='data_unavailable')$('screenRows').innerHTML='<p class="hint">请使用最新可用日期，或查看最近有效结果。补齐目标日数据前不做逐股淘汰判断。</p>';
        $('screenLimits').textContent=(r.blocker?r.blocker+'。':'')+(r.dataDate<c.publishedThrough?'这是 '+r.dataDate+' 的历史截面，不代表 '+c.publishedThrough+' 的当前选股。':'')+r.note+(r.unsupported?.length?' '+r.unsupported.length+'只按原排名入选但撮合未适配，保留现金且不替补。':'')+(!c.admissionAllowed?' 原策略自动交易准入尚未开放，仅可配置与手动模拟。':r.nextSession&&Date.now()>=Date.parse(r.nextSession+'T15:00:00+08:00')?' 对应执行日已结束，不能作为当前自动交易信号。':' 对应执行日：'+r.nextSession+'；仍需新鲜双源行情和全部风控。');
        $('screenRejections').innerHTML=r.universe.dataChecked===0?'<p>这是日期级数据缺口，尚未逐股计算，没有逐股淘汰名单。</p>':Object.entries(r.rejectionCounts||{}).map(([reason,count])=>'<p>'+esc(reason)+'：'+count+'只</p>').join('');
      }controls();
    }finally{screenReading=false;workspaceSteps(workspacePlan());}
  }
  $('screenLoad').onclick=()=>guarded(screenView);
  $('screenAudited').onclick=()=>guarded(async()=>{await screenView();const day=screen.coverage?.latestAvailableDate;if(!day)throw Error('当前没有可用日期，请先补齐数据');$('screenDate').value=day;screenRequest=null;$('screenStatus').textContent='已选择最新可用日 '+day+'；点击开始筛选重新计算。';});
  $('screenLastGood').onclick=()=>guarded(async()=>{await screenView();if(!screen.lastUsableResult)throw Error('尚无有效筛选结果');screenDisplayedId=screen.lastUsableResult.id;await screenView();});
  for(const id of ['screenDate','screenTopN','screenStrategy'])$(id).oninput=()=>{screenRequest=null;$('screenStatus').textContent='筛选参数已修改，点击开始筛选重新计算；下方保留上次结果及其日期。';controls();};
  $('screenStart').onclick=()=>guarded(async()=>{const parameters={strategy_id:$('screenStrategy').value,price_basis:'original_adjusted',top_n:Number($('screenTopN').value),...($('screenDate').value?{as_of:$('screenDate').value}:{})};screenRequest??={...parameters,request_id:rid()};screenDisplayedId=null;await post('screen-start',screenRequest,false);await screenView();});
  $('screenCancel').onclick=()=>guarded(async()=>{await post('screen-cancel',{},false);await screenView();});
  $('screenRejected').onclick=()=>guarded(async()=>{const r=screenResult();if(!r)return;const id=r.id,data=await read('screen-result?result_id='+encodeURIComponent(id)+'&category=rejected&limit=50');if(screenResult()?.id!==id)return;table('screenRejectedRows',['股票','排除原因'],data.rows.map(row=>[esc(row.code)+'<small>'+esc(row.name)+'</small>',esc(row.reason)]));});
  $('screenUse').onclick=async()=>{const r=screenResult();if(!r?.id||r.blocker||busy||pending||screen.running)return;setupSourceVersion++;setupSignal=null;setupScreenId=r.id;setupApplied=null;sourceOption('__market_screen__','市场筛选 · K线辅助确认策略 · '+r.dataDate);$('setupFile').value='';$('setupMode').value='external';$('setupSource').textContent='市场筛选 '+r.dataDate+' · '+r.selected.length+'只 · 原策略复权口径';resetSetupSuggestions({name:true});showPage('setup',{history:true,focus:true});$('accountSetup').open=true;await $('setupAnalyze').onclick();};
  $('takeover').onclick=()=>guarded(async()=>{await mutate({action:'manual-takeover'});showPage('monitor',{history:true,focus:true});$('manualOrder').open=true;await intradayView();});
  $('liveBegin').onclick=()=>guarded(async()=>{if(hasSetupSource()){if(setupDraft?.mode!=='external')throw Error('请在第2步将策略配置切换为实际报价模式并重新分析');await createSetupAccount();return;}switched(await post('begin',{source:'external',executionPolicy:'snapshot-delta-paper.v1',provider:$('liveProvider').value,codes:$('liveCodes').value.split(/[,，\s]+/).filter(Boolean),initialCash:Number($('initialCash').value),request_id:rid(),...expectedAccount(),virtualTime:new Date().toISOString().slice(0,10)+'T00:00:00.000Z'}),'已创建');notice('独立实际报价账户已创建；先获取两轮行情再开启纸面委托与撮合。');});
  for(const [id,path] of [['liveOnce','live-once'],['liveStart','live-start'],['livePause','live-pause']])$(id).onclick=()=>guarded(async()=>{await refresh({quiet:true});const provider=state.sourceBinding?.includes('.tencent.')?'tencent':'sina';const r=await post(path,{account_id:state.id,expected_revision:state.revision,provider},false);await refresh({quiet:true});notice(r.error||r.feed?.lastError||r.notice||'实际报价操作已完成',!!(r.error||r.feed?.lastError));});
  if($('intradayStart'))$('intradayStart').onclick=()=>guarded(async()=>{await refresh({quiet:true});if(!state.available)throw Error('请先创建实际报价账户');const provider=state.sourceBinding?.includes('.tencent.')?'tencent':'sina';const strategy_id=$('intradayStrategyId').value.trim();if(!strategy_id)throw Error('请填写策略编号');const min_signal_interval_ms=Math.round(Number($('intradayInterval').value||30)*1000);const r=await post('collection-start',{account_id:state.id,expected_revision:state.revision,provider,strategy_id,min_signal_interval_ms},false);await refresh({quiet:true});notice(r.notice||'采集与交易联动已开启');});
  if($('intradayPause'))$('intradayPause').onclick=()=>guarded(async()=>{const r=await post('intraday-pause',{},false);await refresh({quiet:true});notice(r.notice||'盘中策略已暂停');});
  for(const [id,action] of Object.entries({run:'run',pause:'pause',step:'step',nextDay:'next-day',resumeTrading:'resume-trading',pauseTrading:'pause-trading',kill:'kill'}))$(id).onclick=()=>guarded(()=>mutate({action}));
  $('restore').onclick=()=>guarded(async()=>{
    const id=$('accounts').value,target=index.accounts.find(a=>a.id===id);
    if(!target||id===state.id)throw Error('请选择其他已保存账户');
    switched(await post('restore',{account_id:id,target_revision:target.revision,...expectedAccount(),request_id:rid()}),'已切换到',setupUserEdited);
    $('workspaceAccountPreview').hidden=true;
  });
  $('code').onchange=selectedPrice;$('type').onchange=controls;$('orderFilter').onchange=render;
  $('quoteSearch').oninput=()=>{quotePage=0;renderQuotes();};
  $('quotePrev').onclick=()=>{quotePage=Math.max(0,quotePage-1);renderQuotes();};
  $('quoteNext').onclick=()=>{quotePage++;renderQuotes();};
  $('orderForm').onsubmit=e=>{e.preventDefault();guarded(()=>mutate({action:'order',...orderInput()}));};
  $('preview').onclick=()=>guarded(async()=>{const input=orderInput();await refresh({quiet:true});const p=await post('preview',{...input,account_id:state.id,expected_revision:state.revision,request_id:rid()},false);$('previewResult').textContent='预检通过：'+p.preview.order.qty+'股，买单预留 '+money(p.preview.order.reserve)+'元；提交后可用资金 '+money(p.preview.availableCashAfter)+'元。'+p.preview.note;notice('预检完成，尚未提交委托。');});
  $('orders').onclick=e=>{const b=e.target.closest('[data-order-action]');if(!b||b.disabled)return;const action=b.dataset.orderAction,id=b.dataset.orderId;if(action==='amend'){const o=state.orders.find(o=>o.id===id);if(!o)return;amendId=id;$('amendTitle').textContent=o.code+' · 原余量'+(o.qty-o.filled)+'股';$('amendPrice').value=o.price??o.cap;$('amendPrice').disabled=o.type==='market';$('amendQty').value=o.qty-o.filled;$('amendPanel').hidden=false;return;}guarded(()=>mutate({action,order_id:id}));};
  $('dismissAmend').onclick=()=>{amendId=null;$('amendPanel').hidden=true;};$('amendForm').onsubmit=e=>{e.preventDefault();guarded(async()=>{await mutate({action:'amend',order_id:amendId,price:Number($('amendPrice').value),qty:Number($('amendQty').value)});amendId=null;$('amendPanel').hidden=true;});};
  $('signals').onclick=()=>guarded(()=>mutate({action:'signals',enabled:!state.signalsEnabled}));$('sendSignal').onclick=()=>guarded(()=>mutate({action:'signal',...orderInput(),strategy_id:$('strategyId').value.trim(),signal_id:$('signalId').value.trim(),source_binding:state.sourceBinding,signal_time:state.clock,quote_sequence:state.quotes.find(q=>q.code===$('code').value)?.sequence}));
  $('bind').onclick=()=>guarded(()=>mutate({action:'bind-source',binding:$('binding').value.trim(),metadata_verified:$('verified').checked}));
  $('contract').onclick=async()=>{try{$('contractText').textContent=JSON.stringify(await read('contract'),null,2);$('contractText').hidden=false;}catch(e){notice(e.message,true);}};
  $('retry').onclick=async()=>{if(!pending||busy||pending.path==='invalid')return;busy=true;controls();try{const original=pending;await post(original.path,original.body);await refresh();await accountList();notice('原请求已核对完成，没有重复创建委托。');}catch(e){notice(e.message,true);}finally{busy=false;controls();}};
  $('resolve').onclick=async()=>{if(!pending||busy||pending.path==='invalid')return;busy=true;controls();try{const receipt=await read('receipt?request_id='+encodeURIComponent(pending.body.request_id)+(pending.body.account_id?'&account_id='+encodeURIComponent(pending.body.account_id):''));if(!receipt.processed)throw Error('尚未找到成功回执；请用原请求编号重试，避免重复提交。');remember(null);await refresh();await accountList();notice('已找到成功回执，账户 '+receipt.accountId+'；当前状态已刷新。');}catch(e){notice(e.message,true);}finally{busy=false;controls();}};
  $('exportJson').onclick=()=>guarded(async()=>{const report=await read('export');download('paper-'+report.account.id+'.json','application/json',JSON.stringify(report,null,2));notice('完整账本已导出，包含全部委托、成交、资金流水和信号。');});
  $('exportTrades').onclick=()=>guarded(async()=>{const {account:v}=await read('export');download('paper-trades.csv','text/csv',csv([['时间','股票','方向','股数','价格元','成交金额元','费用元','委托编号','策略编号','信号编号'],...v.trades.map(t=>[date(t.sourceTime),t.code,t.side,t.qty,t.price,t.amount,t.fees.total,t.orderId,t.strategyId||'',t.signalId||''])]));notice('成交报表已导出。');});
  $('exportFlows').onclick=()=>guarded(async()=>{const {account:v}=await read('export');download('paper-cashflows.csv','text/csv',csv([['日期','成交编号','资金变动元','现金余额元'],...v.flows.map(f=>[f.date,f.tradeId,f.amount,f.balance])]));notice('资金流水已导出。');});
  window.addEventListener('resize',()=>{chart();activityView();});document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!busy)refresh({quiet:true});});
  window.PaperDeskUI={refresh,render,chart,csv,navigate:page=>showPage(page,{history:true,focus:true}),getPage:()=>currentPage,getState:()=>state};
  restoreSetupInputs();pendingView();controls();Promise.allSettled([refresh().then(()=>loadSetupCatalog()),accountList(),read('selfcheck').then(report=>{$('selfcheck').textContent=report.ok?'虚拟验收通过':'尚未完成验收';$('selfcheck').className=report.ok?'ok':'bad';$('selfcheckDetail').textContent=report.ok?'验收时间 '+date(report.checkedAt)+'；'+(report.summary||'详见本地验收记录')+'。实际源状态见第3步行情接入及其独立实测报告。':report.message||'等待本版本虚拟验收报告。';})]).then(results=>{for(const r of results)if(r.status==='rejected')notice(r.reason.message,true);});
  read('live-report').then(r=>{$('liveReport').textContent=r.ok?'已保存实际样本实测报告（账户 '+r.accountId?.slice(0,8)+'）：'+(r.summary||'已完成，见本地报告'):'实际样本实测报告：'+(r.message||'尚未完成');}).catch(()=>{});
  screenView().catch(error=>{$('screenStatus').textContent=error.message;});
  setInterval(()=>{if(screen.running&&!document.hidden&&!busy)screenView().catch(error=>{$('screenStatus').textContent=error.message;});},2000);
  setInterval(()=>{if(!document.hidden&&!busy&&!refreshing)refresh({quiet:true});},2000);
})();
