import './trade-points.js?v=20261208';
const TP=globalThis.MQuantTradePoints;
export function mountBacktestStocks({node,request}){
  let view=null,data=null,code='',selected='',scope='',epoch=0,count=90,lastKey='';
  const points=()=>TP.groups(view?.frame?.fills,{code,through:view?.currentDate});
  function options(){
    const relevant=new Set([...(view.frame?.account.holdings||[]).map(p=>p.code),...(view.frame?.fills||[]).map(p=>p.code),...(view.frame?.orders||[]).map(p=>p.code),...(view.frame?.signals||[]).flatMap(s=>s.selectedCodes||[])]);
    const rows=(data?.symbols||[]).filter(s=>node('stock-filter').value==='all'||relevant.has(s.code)||s.code===code).sort((a,b)=>Number(relevant.has(b.code))-Number(relevant.has(a.code))||a.code.localeCompare(b.code));
    node('stock-code').innerHTML=rows.map(s=>`<option value="${TP.esc(s.code)}">${TP.esc(s.code+' '+s.name)}${view.frame.account.holdings.some(p=>p.code===s.code)?' · 持仓':''}</option>`).join('');node('stock-code').value=code;
  }
  function draw(){
    if(!view?.frame||!data)return;const list=points(),chosen=list.find(p=>p.key===selected),holding=view.frame.account.holdings.find(p=>p.code===code),summary=TP.summary({quantity:holding?.quantity||0,sellable:holding?.sellable??0,orders:view.frame.orders,through:view.currentDate,code});
    node('stock-summary').innerHTML=`<div><small>当前状态</small><strong>${TP.esc(summary.status)}</strong></div><div><small>持有 / 可卖（股）</small><strong>${summary.quantity} / ${summary.sellable}</strong></div><div><small>本股累计成交</small><strong>${list.reduce((n,p)=>n+p.rows.length,0)}笔</strong></div>`;
    const todays=view.frame.orders.filter(o=>o.code===code&&o.signalDate===view.currentDate),signal=view.frame.signals.findLast(s=>s.date===view.currentDate);
    node('stock-action').textContent=todays.length?'当日原策略委托：'+todays.map(o=>(o.side==='buy'?'买入':'卖出')+' '+o.quantity+'股 · '+({submitted:'待成交',partial:'部分成交',filled:'已成交',expired:'到期',cancelled:'已撤销'})[o.status]+(o.reason?'（'+o.reason+'）':'')).join('；'):signal?'当日选股信号：'+(signal.selectedCodes.includes(code)?'已入选':'未入选')+'；本股未生成委托。':'当日无新调仓信号；当前持仓及历史成交如下。';
    node('stock-title').textContent=data.name+' '+code+' · '+view.currentDate;node('stock-source').textContent=data.source+' · 不复权 · 输入 '+data.snapshotId.slice(0,12)+' · 仅截至当前模拟日';
    const width=Math.max(320,Math.round(node('stock-chart').clientWidth||700));node('stock-chart').setAttribute('viewBox',`0 0 ${width} 285`);node('stock-chart').innerHTML=TP.chart(data.bars,node('stock-points').checked?list:[],{selected,count,through:view.currentDate,width});
    node('stock-detail').innerHTML=TP.detail(chosen);node('stock-prev').disabled=!list.length||list[0].key===selected;node('stock-next').disabled=!list.length||list.at(-1).key===selected;
    document.querySelectorAll('[data-backtest-fill]').forEach(button=>button.closest('tr')?.classList.toggle('tp-record-selected',!!chosen?.rows.some(row=>row.id===button.dataset.backtestFill)));
  }
  async function load(){
    if(!view?.frame)return;const token=++epoch,id=view.id,revision=view.revision,key=id+'|'+revision+'|'+code;
    if(key===lastKey&&data){options();draw();return;}data=null;node('stock-chart').replaceChildren();node('stock-detail').textContent='';node('stock-summary').replaceChildren();node('stock-title').textContent='';node('stock-source').textContent='';node('stock-action').textContent='';node('stock-code').disabled=true;node('stock-status').textContent='读取本账户冻结日K…';
    try{const value=await request('chart?id='+encodeURIComponent(id)+(code?'&code='+encodeURIComponent(code):''));if(token!==epoch)return;
      if(value.accountId!==id||value.revision!==revision||value.currentDate!==view.currentDate||value.snapshotId!==view.snapshotId)throw Error('账户日期或版本已变化，请刷新账户后重试');
      data=value;code=value.code;lastKey=id+'|'+revision+'|'+code;const list=points();if(!list.some(p=>p.key===selected))selected=list.at(-1)?.key||'';options();draw();node('stock-status').textContent=list.length?'▲买 / ▼卖：实际模拟成交；点击标记查看逐笔明细。':'本股截至当前模拟日尚无成交，已显示冻结日K。';
    }catch(error){if(token===epoch){data=null;lastKey='';node('stock-status').textContent='个股图读取失败：'+error.message;}}
    finally{if(token===epoch)node('stock-code').disabled=false;}
  }
  function update(value){view=value;node('stock-card').hidden=!value?.frame;if(!value?.frame){epoch++;data=null;scope='';lastKey='';return;}if(scope!==value.id){scope=value.id;code='';selected='';lastKey='';}load();}
  node('stock-code').addEventListener('change',()=>{code=node('stock-code').value;selected='';load();});node('stock-filter').addEventListener('change',()=>{if(data)options();});node('stock-points').addEventListener('change',draw);
  node('stock-range').addEventListener('change',()=>{count=Number(node('stock-range').value);draw();});node('stock-retry').addEventListener('click',()=>{lastKey='';load();});
  for(const [id,delta]of [['stock-prev',-1],['stock-next',1]])node(id).addEventListener('click',()=>{const list=points(),i=list.findIndex(p=>p.key===selected);if(list[i+delta]){selected=list[i+delta].key;draw();}});
  const choose=event=>{const point=event.target.closest('[data-point]');if(point){selected=point.dataset.point;draw();}};node('stock-chart').addEventListener('click',choose);node('stock-chart').addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();choose(event);}});
  new ResizeObserver(()=>{if(data)draw();}).observe(node('stock-chart'));
  async function focusFill(id){const fill=view?.frame?.fills.find(f=>f.id===id);if(!fill)return;code=fill.code;selected=code+'|'+fill.date+'|'+fill.side;await load();if(data)node('stock-card').scrollIntoView({block:'nearest',behavior:'smooth'});}
  return {update,focusFill};
}
