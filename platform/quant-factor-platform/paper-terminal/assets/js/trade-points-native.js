/* Display adapter only. It never submits an order or changes an account. */
const nativeTradePoints={scope:'',selected:'',show:true,hits:[],renderKey:''};
function nativeTradeContext(){
  if(typeof replayUI==='undefined'||!isReplayActive())return null;
  const v=replayUI.current,scope=v.id+'|'+state.code;if(nativeTradePoints.scope!==scope){nativeTradePoints.scope=scope;nativeTradePoints.selected='';nativeTradePoints.renderKey='';}
  const points=MQuantTradePoints.groups(v.trades,{code:state.code,through:v.date});
  if(!points.some(p=>p.key===nativeTradePoints.selected))nativeTradePoints.selected=points.at(-1)?.key||'';
  return {view:v,points};
}
function renderNativeTradeCard(){
  const panel=document.getElementById('tradePointPanel'),context=nativeTradeContext();if(!context||state.tf!=='日')nativeTradePoints.hits=[];panel.hidden=!context;
  if(!context){nativeTradePoints.scope='';nativeTradePoints.selected='';nativeTradePoints.renderKey='';document.getElementById('tradePointDetail').hidden=true;document.getElementById('tradePointRange').textContent='';return;}
  const {view:v,points}=context,p=replayPosition(v,state.code)||{},model=MQuantTradePoints.summary({quantity:p.qty||0,sellable:p.availableToday,orders:v.orders,through:v.date,code:state.code}),selected=points.find(p=>p.key===nativeTradePoints.selected);
  const key=[v.id,v.revision,state.code,state.tf,nativeTradePoints.selected,nativeTradePoints.show].join('|');if(key===nativeTradePoints.renderKey)return;nativeTradePoints.renderKey=key;
  document.getElementById('tradePointStock').textContent=(market.get(state.code)?.name||state.code)+' · '+model.status;
  document.getElementById('tradePointSummary').innerHTML=`<div><small>持有 / 可卖（股）</small><strong>${model.quantity} / ${model.sellable??'—'}</strong></div><div><small>持仓成本 / 元</small><strong>${p.qty?MQuantTradePoints.num(p.cost):'—'}</strong></div><div><small>已成交 / 待执行委托</small><strong>${points.reduce((n,p)=>n+p.rows.length,0)}笔 / ${model.pending.length}笔</strong></div>`;
  const presentation=MQuantTradePoints.describe(points,v.orders,{code:state.code,through:v.date,show:nativeTradePoints.show});
  const show=document.getElementById('tradePointShow'),expand=document.getElementById('tradePointExpand');show.disabled=!presentation.hasPoints;show.checked=presentation.hasPoints&&nativeTradePoints.show;expand.disabled=!presentation.hasPoints;if(!presentation.hasPoints)expand.checked=false;
  document.getElementById('tradePointExpandLabel').hidden=!presentation.hasPoints;
  for(const id of ['tradePointPrev','tradePointNext','tradePointLocate'])document.getElementById(id).hidden=!presentation.hasPoints;
  const orders=document.getElementById('tradePointOrders');orders.hidden=!presentation.orderCount;orders.textContent='查看委托（'+presentation.orderCount+'）';
  document.getElementById('tradePointHint').textContent=presentation.message;
  document.getElementById('tradePointDetail').innerHTML=MQuantTradePoints.detail(selected);document.getElementById('tradePointDetail').hidden=!selected||!document.getElementById('tradePointExpand').checked;
  document.getElementById('tradePointPrev').disabled=!points.length||points[0].key===nativeTradePoints.selected;document.getElementById('tradePointNext').disabled=!points.length||points.at(-1).key===nativeTradePoints.selected;
  document.querySelectorAll('[data-trade-id]').forEach(row=>row.classList.toggle('tp-record-selected',!!selected?.rows.some(t=>t.id===row.dataset.tradeId)));
}
function updateNativeTradeRange(d,g){
  const context=nativeTradeContext();if(!context)return;
  const first=dayKey(d.bars[g.start].date),last=dayKey(d.bars[g.end].endDate||d.bars[g.end].date),following=g.end===d.bars.length-1;
  const label=document.getElementById('tradePointRange');label.textContent=`可见 ${first}—${last} · 回放日 ${context.view.date}${following?'':'（较早区间）'}`;label.dataset.earlier=String(!following);
  document.getElementById('tradePointLatest').hidden=following&&state.tf==='日';
  const visible=context.points.filter(p=>p.date>=first&&p.date<=last).length;
  const presentation=MQuantTradePoints.describe(context.points,context.view.orders,{code:state.code,through:context.view.date,visibleCount:state.tf==='日'?visible:0,show:nativeTradePoints.show});
  document.getElementById('tradePointHint').textContent=presentation.hasPoints&&state.tf!=='日'?'实际成交点显示在日K；点击“回到回放日”切回日K查看。':presentation.message;
}
function nativeTradePrices(bars,start,end){
  if(!nativeTradePoints.show||state.tf!=='日')return [];const context=nativeTradeContext();if(!context)return [];
  const dates=new Set(bars.slice(start,end+1).map(b=>dayKey(b.date)));return context.points.filter(p=>dates.has(p.date)).map(p=>p.price);
}
function drawNativeTradePoints(d,g){
  nativeTradePoints.hits=[];if(!nativeTradePoints.show||state.tf!=='日')return;const context=nativeTradeContext();if(!context)return;
  ctx.save();ctx.font=fontOf(10,false);ctx.textAlign='center';ctx.textBaseline='middle';
  for(const p of context.points){const i=d.bars.findIndex(b=>dayKey(b.date)===p.date);if(i<g.start||i>g.end)continue;
    const x=g.xOf(i),y=g.yOf(p.price),buy=p.side==='buy',labelY=clamp(y+(buy?20:-20),g.priceTop+10,g.priceBot-10),color=buy?'#ff596b':'#19c798';
    ctx.fillStyle=color;ctx.beginPath();ctx.arc(x,y,3,0,Math.PI*2);ctx.fill();ctx.strokeStyle=color;ctx.lineWidth=p.key===nativeTradePoints.selected?2:1;ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x,labelY);ctx.stroke();
    ctx.fillStyle='#101824';ctx.fillRect(x-15,labelY-9,30,18);ctx.strokeRect(x-15,labelY-9,30,18);ctx.fillStyle=color;ctx.fillText(buy?'▲买':'▼卖',x,labelY);
    nativeTradePoints.hits.push({key:p.key,x,y,labelY});
  }ctx.restore();
}
function locateNativeTradePoint(key){
  const context=nativeTradeContext(),group=context?.points.find(p=>p.key===key);if(!group)return false;
  nativeTradePoints.selected=key;nativeTradePoints.show=true;if(state.tf!=='日')setTimeframe('日');
  const index=state.data.bars.findIndex(b=>dayKey(b.date)===group.date);if(index<0)return false;
  state.view.count=Math.min(70,state.data.bars.length);state.view.end=Math.min(state.data.bars.length-1,Math.max(state.view.count-1,index+Math.floor(state.view.count*.3)));state.hover=index;
  document.getElementById('tradePointExpand').checked=true;nativeTradePoints.renderKey='';draw();updateLegend();return true;
}
function selectTradePointAt(event){
  if(state.dragMoved||state.dragging||event.button>0)return false;const rect=canvas.getBoundingClientRect(),x=event.clientX-rect.left,y=event.clientY-rect.top;
  const hit=nativeTradePoints.hits.findLast(p=>Math.abs(p.x-x)<=17&&(Math.abs(p.y-y)<=8||Math.abs(p.labelY-y)<=11));if(!hit)return false;
  locateNativeTradePoint(hit.key);setTab('trade');nativeTradePoints.renderKey='';renderNativeTradeCard();return true;
}
function locateNativeTradeById(id){
  if(!isReplayActive())return;const row=replayUI.current.trades.find(t=>t.id===id);if(!row||!market.has(row.code))return;
  setSymbol(row.code);locateNativeTradePoint(row.code+'|'+row.date+'|'+row.side);
}
document.getElementById('tradePointShow').addEventListener('change',event=>{nativeTradePoints.show=event.target.checked;draw();});
document.getElementById('tradePointExpand').addEventListener('change',()=>{nativeTradePoints.renderKey='';renderNativeTradeCard();});
document.getElementById('tradePointLocate').addEventListener('click',()=>{const point=nativeTradeContext()?.points.at(-1);if(point)locateNativeTradePoint(point.key);});
document.getElementById('tradePointLatest').addEventListener('click',()=>{if(!nativeTradeContext())return;if(state.tf!=='日')setTimeframe('日');state.view.end=null;state.hover=null;draw();updateLegend();});
document.getElementById('tradePointOrders').addEventListener('click',()=>{if(!nativeTradeContext())return;replayUI.orderFilter={...defaultOrderFilter(),symbol:state.code};replayUI.showArchivedOrders=true;setTab('ord');renderReplayControls();document.getElementById('tableWrap').scrollIntoView?.({block:'nearest',behavior:'smooth'});});
for(const [id,delta]of [['tradePointPrev',-1],['tradePointNext',1]])document.getElementById(id).addEventListener('click',()=>{const context=nativeTradeContext();if(!context)return;const i=context.points.findIndex(p=>p.key===nativeTradePoints.selected),point=context.points[i+delta];if(point)locateNativeTradePoint(point.key);});
