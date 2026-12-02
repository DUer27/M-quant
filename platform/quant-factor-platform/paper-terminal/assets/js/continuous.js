/* Local paper desk: all mutations retain a stable request until acknowledged. */
(()=>{
  'use strict';
  const $=id=>document.getElementById(id),key='mquant.paper.desk.pending.v1',api='/paper/api/desk/';
  let state={available:false},index={accounts:[]},busy=false,pending=null,amendId=null,refreshing=false,live={running:false,active:false},renderedAccount=null;
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const money=v=>Number.isFinite(v)?v.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}):'—';
  const date=v=>v?new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'—';
  const rid=()=>crypto.randomUUID();
  const open=o=>['待成交','部分成交'].includes(o.status);
  const notice=(text,bad=false)=>{$('notice').textContent=text;$('notice').className=bad?'bad':'';};
  function pendingView(){ $('uncertain').hidden=!pending;$('uncertainText').textContent=pending?'待核对：'+(pending.body.action||pending.path)+'；请求编号 '+pending.body.request_id:''; }
  function remember(value){if(value)localStorage.setItem(key,JSON.stringify(value));else localStorage.removeItem(key);pending=value;pendingView();}
  try {pending=JSON.parse(localStorage.getItem(key)||'null');if(pending&&(!['action','begin','restore'].includes(pending.path)||!pending.body?.request_id)){pending={path:'invalid',body:{request_id:'unknown'}};}}catch{notice('本机操作记录不可读，请检查浏览器存储；当前仅可读取。',true);pending={path:'invalid',body:{request_id:'unknown'}};}
  async function fetchBounded(url,options={}){const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),8000);try{return await fetch(url,{...options,signal:abort.signal});}finally{clearTimeout(timer);}}
  async function read(path){const response=await fetchBounded(api+path,{cache:'no-store'});const body=await response.json();if(!response.ok)throw Error(body.error||body.message||'读取失败');return body;}
  async function post(path,body,persist=true){
    if(persist)remember({path,body});
    let response,data;
    try{response=await fetchBounded(api+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});data=await response.json();}
    catch(error){throw Error('未确认操作结果，请用原请求重试或读取回执核对。'+error.message);}
    if(!response.ok){if(persist&&response.status>=400&&response.status<500)remember(null);throw Error(data.error||data.message||'操作未成功');}
    if(persist)remember(null);return data;
  }
  function table(id,headers,rows){$(id).innerHTML=rows.length?'<table><thead><tr>'+headers.map(h=>'<th>'+esc(h)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</tbody></table>':'<p class="hint">暂无记录</p>';}
  function chart(){
    const canvas=$('equityChart'),w=Math.max(280,canvas.clientWidth||600),h=245,ratio=Math.min(window.devicePixelRatio||1,2);canvas.width=w*ratio;canvas.height=h*ratio;
    const c=canvas.getContext('2d');if(!c)return;c.scale(ratio,ratio);c.clearRect(0,0,w,h);c.font='11px Microsoft YaHei';c.fillStyle='#a4b1c7';
    const points=state.equityHistory||[];if(!points.length){c.fillText('收到新行情后显示权益曲线',20,100);$('chartRange').textContent='尚无事件';return;}
    const values=points.map(p=>p.total),lo=Math.min(...values),hi=Math.max(...values),pad=Math.max((hi-lo)*.15,1),min=lo-pad,max=hi+pad,left=80,right=w-15,top=20,bottom=h-38;
    c.strokeStyle='#2c394f';for(let i=0;i<4;i++){const y=top+(bottom-top)*i/3;c.beginPath();c.moveTo(left,y);c.lineTo(right,y);c.stroke();c.fillText(money(max-(max-min)*i/3),3,y+4);}
    c.strokeStyle='#75b7ff';c.lineWidth=2;c.beginPath();points.forEach((p,i)=>{const x=left+(right-left)*i/Math.max(1,points.length-1),y=bottom-(p.total-min)/(max-min)*(bottom-top);if(i)c.lineTo(x,y);else c.moveTo(x,y);});c.stroke();c.fillText(date(points[0].time).slice(-8),left,h-13);c.fillText(date(points.at(-1).time).slice(-8),Math.max(left,right-60),h-13);$('chartRange').textContent=points.length+'个行情事件';
  }
  function controls(){
    const lock=busy||!!pending,available=state.available&&state.integrity?.ok;
    for(const id of ['begin','beginExternal','restore'])$(id).disabled=lock;
    $('liveBegin').disabled=lock||live.active||live.running;
    for(const id of ['liveOnce','liveStart'])$(id).disabled=lock||!available||!state.executionPolicy||live.active||live.running&&(id==='liveOnce'||live.collectorRunning!==false);
    $('livePause').disabled=busy||!live.running&&!live.active;
    for(const id of ['run','pause','step','nextDay'])$(id).disabled=lock||!available||state.source!=='virtual'||id==='run'&&(state.running||state.halted)||id==='pause'&&!state.running||['step','nextDay'].includes(id)&&state.running;
    for(const id of ['resumeTrading','pauseTrading','kill','signals','bind'])$(id).disabled=lock||!available;
    for(const id of ['submit','preview','sendSignal'])$(id).disabled=lock||!available||!state.tradingEnabled||state.halted||id==='sendSignal'&&!state.signalsEnabled;
    for(const id of ['exportJson','exportTrades','exportFlows'])$(id).disabled=!available||busy;
    $('retry').disabled=busy||pending?.path==='invalid';$('resolve').disabled=busy||pending?.path==='invalid';
    $('price').disabled=$('type').value==='market';$('tif').disabled=$('type').value==='market';
    document.querySelectorAll('[data-order-action]').forEach(button=>{button.disabled=lock||!available;});
  }
  function render(){
    if(state.executionPolicy&&renderedAccount!==state.id){$('liveCodes').value=state.quotes.map(q=>q.code).join(',');$('liveProvider').value=state.sourceBinding.includes('.tencent.')?'tencent':'sina';}renderedAccount=state.id;
    $('sourceBadge').textContent=!state.available?'尚未创建账户':state.source==='virtual'?'虚拟行情演练 · 合成样本':state.executionPolicy?'真实报价 · 增量估算撮合模型':(state.metadataVerified?'实际源纸面模拟 · ':'实际行情待核对 · ')+state.sourceBinding;
    $('sourceBadge').className='badge'+(state.source==='external'?' external':'');
    $('health').textContent=state.available?(state.integrity?.ok?'账本核对通过':'账本异常 · 已禁止操作'):'无独立账户';$('health').className=state.integrity?.ok?'ok':'bad';
    $('clock').textContent=state.available?(state.source==='virtual'?'虚拟时钟：':'最新源时间：')+date(state.clock):'请先创建虚拟账户';$('accountId').textContent=state.id?'账户 '+state.id+' · 版本 '+state.revision:'';
    $('runState').textContent=state.available?(state.halted?'风控暂停：'+state.haltReason:(state.running?'虚拟行情自动推进中':'行情自动推进暂停')+' / '+(state.tradingEnabled?'撮合已开启':'撮合已暂停')):'尚无账户';
    for(const id of ['total','availableCash','reservedCash','mv','pnl','dayPnl'])$(id).textContent=money(state[id]);
    const selected=$('code').value,options=(state.quotes||[]).map(q=>'<option value="'+esc(q.code)+'">'+esc(q.name)+' '+esc(q.code)+'</option>').join('');if($('code').innerHTML!==options){$('code').innerHTML=options;if(state.quotes?.some(q=>q.code===selected))$('code').value=selected;}
    table('quotes',['股票','最新 / 买一 / 卖一','持仓 / 可卖 / 预留','成本 / 浮盈亏','本事件模型容量（股）','源时间 / 状态'],(state.quotes||[]).map(q=>{const p=state.positions.find(p=>p.code===q.code);return [esc(q.name)+'<small>'+esc(q.code)+'</small>',money(q.last)+' / '+money(q.bid)+' / '+money(q.ask),p.qty+' / '+p.sellable+' / '+p.reservedShares,money(p.cost)+' / '+money(p.unrealized),esc(q.availableVolume??'—'),esc(date(q.sourceTime))+'<small class="'+(q.problem?'bad':'ok')+'">'+esc(q.problem||(q.securityStatusQuality?'报价有效 · 证券状态为推断':'连续行情可用'))+'</small>'];}));
    const filter=$('orderFilter').value,orders=(state.orders||[]).filter(o=>filter==='archived'?o.archived:!o.archived&&(filter==='all'||(filter==='open'?open(o):!open(o))));$('orderCount').textContent=orders.length+'条 / 总计'+(state.orders?.length||0)+'条';
    const button=(action,label,id)=>'<button data-order-action="'+action+'" data-order-id="'+esc(id)+'">'+label+'</button>';
    table('orders',['股票 / 委托编号','方向 / 类型','价 / 保护价','数量 / 已成 / 余量','状态 / 说明','预留 / 费用','操作'],orders.slice(0,200).map(o=>[esc(o.code)+'<small>'+esc(o.id)+'</small>',(o.side==='buy'?'买入':'卖出')+' / '+esc(o.type)+' '+esc(o.tif)+(o.strategyId?'<small>策略 '+esc(o.strategyId)+' / '+esc(o.signalId)+'</small>':''),money(o.price??o.cap),o.qty+' / '+o.filled+' / '+(o.qty-o.filled),esc(o.status)+'<small>'+esc(o.note)+'</small>',money(o.reserve)+' / '+money(o.fees.total),o.archived?button('restore-order','恢复显示',o.id):(open(o)?button('cancel','撤余单',o.id)+(!o.strategyId?button('amend','改单',o.id):''):'')+button('archive',open(o)?'撤余单并删除':'删除记录',o.id)]));
    table('trades',['时间 / 股票','方向 / 股数','价格 / 金额','费用','委托 / 策略信号'],(state.trades||[]).slice(-200).reverse().map(t=>[esc(date(t.sourceTime))+'<small>'+esc(t.code)+(t.executionPolicy?' · 报价增量估算，非实际成交':'')+'</small>',(t.side==='buy'?'买入':'卖出')+' / '+t.qty,money(t.price)+' / '+money(t.amount),money(t.fees.total)+'<small>佣金'+money(t.fees.commission)+' 过户'+money(t.fees.transfer)+' 印花'+money(t.fees.stamp)+'</small>',esc(t.orderId)+'<small>'+esc(t.strategyId||'手工')+' '+esc(t.signalId||'')+'</small>']));
    table('flows',['日期','成交编号','资金变动','现金余额'],(state.flows||[]).slice(-200).reverse().map(f=>[esc(f.date),esc(f.tradeId),money(f.amount),money(f.balance)]));
    $('tradeStats').textContent=(state.trades?.length||0)+'笔成交 · 累计费用 '+money((state.trades||[]).reduce((n,t)=>n+t.fees.total,0))+' · 已实现 '+money(state.realized)+' · 未实现 '+money(state.unrealized);
    $('events').innerHTML=(state.events||[]).slice(-40).reverse().map(e=>'<p><time>'+esc(date(e.time))+'</time><br>'+esc(e.message)+'</p>').join('')||'<p class="hint">开始后显示运行记录。</p>';
    $('signalState').textContent=state.signalsEnabled?'信号接收已开启':'信号接收已关闭';$('signals').textContent=state.signalsEnabled?'关闭接收并撤策略余单':'开启信号接收';$('bindingPanel').hidden=!state.available||state.source!=='external'||state.metadataVerified||!!state.executionPolicy;
    if(amendId&&!state.orders?.some(o=>o.id===amendId&&open(o))) {amendId=null;$('amendPanel').hidden=true;}
    pendingView();controls();chart();
  }
  async function accountList(){index=await read('accounts');const chosen=$('accounts').value;$('accounts').innerHTML='<option value="">请选择已保存账户</option>'+index.accounts.map(a=>'<option value="'+esc(a.id)+'"'+(!a.integrity.ok?' disabled':'')+'>'+esc(a.source==='virtual'?'虚拟':'实际源')+' · '+esc(a.id.slice(0,8))+' · '+(a.codes?.length||0)+'只'+(a.id===index.activeId?'（当前）':'')+(a.integrity.ok?'':'（异常）')+'</option>').join('');if(index.accounts.some(a=>a.id===chosen))$('accounts').value=chosen;}
  async function liveView(){try{live=await read('live-state');$('liveStatus').textContent=(live.centerManaged?(live.running?(live.collectorRunning?'接收中心行情中':'等待中心恢复采集'):'账户接收已暂停'):(live.running?'自动获取中':live.active?'正在获取':'已暂停'))+' · '+(live.provider||'—');if(live.centerManaged){$('liveStart').textContent='开启中心采集并接收';$('livePause').textContent='暂停本账户接收';$('liveOnce').textContent='获取 / 刷新中心报价';}$('liveDetails').textContent=(live.notice||'')+'；成功更新 '+(live.accepted||0)+'股次 / '+(live.rounds||0)+'轮；当前间隔 '+((live.effectiveIntervalMs||3000)/1000)+'秒'+(live.lastError?'；'+live.lastError:'');$('liveEvidence').textContent=JSON.stringify(live.lastRound||{message:'尚无实际样本'},null,2);controls();}catch(e){$('liveStatus').textContent='实际源状态读取失败：'+e.message;}}
  async function refresh({quiet=false}={}){if(refreshing)return;refreshing=true;try{state=await read('state');render();await liveView();if(!quiet)notice(state.lastAction||'账户读取完成；不会自动创建委托');}catch(e){notice(e.message,true);state={available:false};render();}finally{refreshing=false;}}
  async function guarded(fn){if(busy)return;if(pending){notice('请先核对尚未确认的操作。',true);return;}busy=true;controls();try{await fn();await accountList();}catch(e){notice(e.message,true);}finally{busy=false;controls();}}
  async function mutate(body){const displayed=state.id;await refresh({quiet:true});if(!state.available)throw Error('请先新建账户');if(displayed!==state.id)throw Error('当前账户已切换，已刷新页面；请重新核对后操作');const payload={...body,account_id:state.id,expected_revision:state.revision,request_id:rid()};state=await post('action',payload);render();notice(state.lastAction||'操作已保存');return state;}
  const orderInput=()=>({code:$('code').value,side:$('side').value,type:$('type').value,price:Number($('price').value),qty:Number($('qty').value),tif:$('tif').value});
  function selectedPrice(){const q=state.quotes?.find(q=>q.code===$('code').value);if(q)$('price').value=(q.ask||q.last||0).toFixed(2);$('previewResult').textContent='价格已按所选股票最新卖一填写；提交前请核对方向与数量。';}
  async function begin(source){await accountList();const body={source,initialCash:Number($('initialCash').value),count:Number($('count').value),request_id:rid(),expected_id:index.activeId,expected_revision:index.activeRevision};if(source==='external')body.codes=$('externalCodes').value.split(/[,，\s]+/).filter(Boolean);state=await post('begin',body);render();selectedPrice();notice(state.lastAction);}
  function download(name,type,content){const link=document.createElement('a'),url=URL.createObjectURL(new Blob([content],{type}));link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  // Quote text cells to prevent spreadsheet formula interpretation in exported CSV.
  const csv=rows=>'\ufeff'+rows.map(row=>row.map(v=>'"'+String(typeof v==='string'&&/^[=+@-]/.test(v)?"'"+v:v??'').replace(/"/g,'""')+'"').join(',')).join('\r\n');
  $('refresh').onclick=()=>guarded(async()=>{await refresh();});
  $('begin').onclick=()=>guarded(()=>begin('virtual'));$('beginExternal').onclick=()=>guarded(()=>begin('external'));
  $('liveBegin').onclick=()=>guarded(async()=>{await accountList();state=await post('begin',{source:'external',executionPolicy:'snapshot-delta-paper.v1',provider:$('liveProvider').value,codes:$('liveCodes').value.split(/[,，\s]+/).filter(Boolean),initialCash:Number($('initialCash').value),request_id:rid(),expected_id:index.activeId,expected_revision:index.activeRevision,virtualTime:new Date().toISOString().slice(0,10)+'T00:00:00.000Z'});render();notice('独立实际报价账户已创建；先获取两轮行情再开启纸面委托与撮合。');});
  for(const [id,path] of [['liveOnce','live-once'],['liveStart','live-start'],['livePause','live-pause']])$(id).onclick=()=>guarded(async()=>{await refresh({quiet:true});const provider=state.sourceBinding?.includes('.tencent.')?'tencent':'sina';const r=await post(path,{account_id:state.id,expected_revision:state.revision,provider},false);await refresh({quiet:true});notice(r.error||r.feed?.lastError||r.notice||'实际报价操作已完成',!!(r.error||r.feed?.lastError));});
  for(const [id,action] of Object.entries({run:'run',pause:'pause',step:'step',nextDay:'next-day',resumeTrading:'resume-trading',pauseTrading:'pause-trading',kill:'kill'}))$(id).onclick=()=>guarded(()=>mutate({action}));
  $('restore').onclick=()=>guarded(async()=>{const id=$('accounts').value;if(!id)throw Error('请选择账户');await accountList();state=await post('restore',{account_id:id,expected_id:index.activeId,expected_revision:index.activeRevision,request_id:rid()});render();selectedPrice();notice(state.lastAction);});
  $('code').onchange=selectedPrice;$('type').onchange=controls;$('orderFilter').onchange=render;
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
  window.addEventListener('resize',chart);document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!busy)refresh({quiet:true});});
  window.PaperDeskUI={refresh,render,chart,csv,getState:()=>state};
  pendingView();controls();Promise.allSettled([refresh(),accountList(),read('selfcheck').then(report=>{$('selfcheck').textContent=report.ok?'虚拟验收通过':'尚未完成验收';$('selfcheck').className=report.ok?'ok':'bad';$('selfcheckDetail').textContent=report.ok?'验收时间 '+date(report.checkedAt)+'；'+(report.summary||'详见本地验收记录')+'。实际源状态见上方实际报价接入及其独立实测报告。':report.message||'等待本版本虚拟验收报告。';})]).then(results=>{for(const r of results)if(r.status==='rejected')notice(r.reason.message,true);});
  read('live-report').then(r=>{$('liveReport').textContent=r.ok?'已保存实际样本实测报告（账户 '+r.accountId?.slice(0,8)+'）：'+(r.summary||'已完成，见本地报告'):'实际样本实测报告：'+(r.message||'尚未完成');}).catch(()=>{});
  setInterval(()=>{if(!document.hidden&&!busy&&!refreshing)refresh({quiet:true});},2000);
})();
