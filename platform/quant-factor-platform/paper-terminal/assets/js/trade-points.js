/* Read-only display model shared by historical and strategy paper accounts. */
(function(root){
  'use strict';
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const day=value=>{const text=String(value??'').slice(0,10);return /^\d{4}-\d{2}-\d{2}$/.test(text)&&Number.isFinite(Date.parse(text))&&new Date(text).toISOString().slice(0,10)===text?text:null;};
  const num=value=>Number.isFinite(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:2,minimumFractionDigits:2}):'—';
  function fills(rows,{code,through}={}){
    const seen=new Set();return (rows||[]).flatMap(row=>{
      const date=day(row.date??row.time),quantity=row.quantity??row.qty,price=row.price,id=String(row.id??'');
      if(!date||!through||date>through||!/^\d{6}$/.test(row.code)||code&&row.code!==code||!['buy','sell'].includes(row.side)||!Number.isSafeInteger(quantity)||quantity<=0||!Number.isFinite(price)||price<=0||!id||seen.has(id))return [];
      seen.add(id);const fee=row.accountingFees??row.fee??0;
      return [{id,code:row.code,name:row.name||row.code,date,side:row.side,quantity,price,fee:Number.isFinite(fee)&&fee>=0?fee:null,orderId:row.orderId??id,signalDate:day(row.signalDate)}];
    }).sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
  }
  function groups(rows,options){
    const grouped=new Map();for(const row of fills(rows,options)){const key=row.code+'|'+row.date+'|'+row.side;let group=grouped.get(key);if(!group){group={key,code:row.code,date:row.date,side:row.side,quantity:0,gross:0,fee:0,rows:[]};grouped.set(key,group);}group.quantity+=row.quantity;group.gross+=row.price*row.quantity;group.fee=group.fee===null||row.fee===null?null:group.fee+row.fee;group.rows.push(row);}
    return [...grouped.values()].map(g=>({...g,price:g.gross/g.quantity}));
  }
  function summary({quantity=0,sellable=null,orders=[],through,code}={}){
    const pending=orders.filter(o=>o.code===code&&['submitted','partial','待成交','部分成交'].includes(o.status)&&(day(o.signalDate??o.submittedDate??o.time)||'9999')<=through);
    const buy=pending.some(o=>o.side==='buy'),sell=pending.some(o=>o.side==='sell');
    return {quantity,sellable,pending,status:buy&&sell?'买卖委托待执行':buy?'买入委托待执行':sell?'卖出委托待执行':quantity>0?'持仓中':'当前未持仓',reason:pending.map(o=>o.reason||o.note).filter(Boolean).join('；')};
  }
  function detail(group){
    if(!group)return '<p class="tp-empty">点击买卖点或成交记录，查看对应明细。</p>';
    return `<div class="tp-detail-head"><strong>${esc(group.date)} · ${group.side==='buy'?'买入':'卖出'} ${group.quantity.toLocaleString('zh-CN')}股</strong><span>${group.rows.length}笔 · 加权均价 ¥${num(group.price)} · 费用 ¥${num(group.fee)}</span></div><div class="tp-detail-rows">${group.rows.map(row=>`<div>${esc(row.date)}　${row.side==='buy'?'买':'卖'} ${row.quantity.toLocaleString('zh-CN')}股 × ¥${num(row.price)}　费用 ¥${num(row.fee)}<small>成交 ${esc(row.id)}${row.signalDate?' · 信号日 '+esc(row.signalDate):''}</small></div>`).join('')}</div><p class="tp-empty">日线开盘模型模拟成交；以账户原成交记录为准。</p>`;
  }
  function describe(points,orders,{code,through,visibleCount=points.length,show=true}={}){
    const known=(orders||[]).filter(o=>o.code===code&&day(o.signalDate??o.submittedDate??o.time)&&day(o.signalDate??o.submittedDate??o.time)<=through);
    const latest=[...known].sort((a,b)=>String(b.signalDate??b.submittedDate??b.time).localeCompare(String(a.signalDate??a.submittedDate??a.time)))[0];
    const count=points.reduce((n,p)=>n+p.rows.length,0),reason=String(latest?.reason||latest?.note||'').split(/[；;]/)[0];
    let message;
    if(!count)message=known.length?`${known.length}笔委托，尚无实际成交；最近${latest.status}${reason?'：'+reason:''}。`:'本股尚无委托和实际成交，当前没有可显示的买卖点。';
    else if(!show)message=`本股已有${count}笔实际成交；成交点已隐藏，可勾选“实际成交点”显示。`;
    else if(!visibleCount)message=`本股已有${count}笔实际成交，当前区间没有成交点；点击“最近成交”定位。`;
    else message=`▲买 / ▼卖为实际模拟成交；当前区间${visibleCount}个成交点，本股共${count}笔成交。`;
    return {hasPoints:count>0,count,orderCount:known.length,message};
  }
  function chart(rows,points,{selected='',count=90,through,width=760}={}){
    const all=(rows||[]).filter(b=>day(b.date)&&b.date<=through&&['open','high','low','close'].every(k=>Number.isFinite(b[k])&&b[k]>0));
    if(!all.length)return '<text x="16" y="30" fill="currentColor">当前模拟日以前暂无可用日K</text>';
    const chosen=points.find(p=>p.key===selected),index=chosen?all.findIndex(b=>b.date===chosen.date):-1;
    const n=Math.max(20,Math.min(160,count)),end=index<0?all.length:Math.min(all.length,Math.max(n,index+Math.floor(n*.65))),bars=all.slice(Math.max(0,end-n),end);
    const left=55,right=width-16,top=24,bottom=209,step=(right-left)/bars.length,x=i=>left+(i+.5)*step;
    const inView=points.filter(p=>bars.some(b=>b.date===p.date)),values=bars.flatMap(b=>[b.low,b.high]).concat(inView.map(p=>p.price));
    const lo=Math.min(...values),hi=Math.max(...values),span=Math.max(hi-lo,hi*.02),min=lo-span*.18,max=hi+span*.18,y=v=>top+(max-v)/(max-min)*(bottom-top),volumeMax=Math.max(1,...bars.map(b=>b.volume||0));
    return `<title>当前股票日K与已发生成交，仅截至${esc(through)}</title>`+[0,1,2,3].map(i=>{const v=min+(max-min)*i/3,yy=y(v);return `<line x1="${left}" x2="${right}" y1="${yy}" y2="${yy}" class="tp-grid"/><text x="${left-6}" y="${yy+4}" text-anchor="end" class="tp-axis">${num(v)}</text>`;}).join('')+bars.map((b,i)=>{const color=b.close>=b.open?'var(--tp-buy)':'var(--tp-sell)',xx=x(i),w=Math.max(1,Math.min(9,step*.65));return `<g><title>${esc(b.date)} 开${num(b.open)} 高${num(b.high)} 低${num(b.low)} 收${num(b.close)}${b.tradestatus==='0'?' · 明确停牌估值':''}</title><line x1="${xx}" x2="${xx}" y1="${y(b.high)}" y2="${y(b.low)}" stroke="${color}"/><rect x="${xx-w/2}" y="${Math.min(y(b.open),y(b.close))}" width="${w}" height="${Math.max(1,Math.abs(y(b.open)-y(b.close)))}" fill="${color}"/><rect x="${xx-w/2}" y="${253-(b.volume||0)/volumeMax*29}" width="${w}" height="${Math.max(0,(b.volume||0)/volumeMax*29)}" fill="${color}" opacity=".45"/></g>`;}).join('')+inView.map(p=>{const xx=x(bars.findIndex(b=>b.date===p.date)),yy=y(p.price),buy=p.side==='buy',labelY=yy+(buy?23:-18),color=buy?'var(--tp-buy)':'var(--tp-sell)';return `<g class="tp-point${p.key===selected?' tp-selected':''}" data-point="${esc(p.key)}" tabindex="0" role="button" aria-label="${esc(p.date)}${buy?'买入':'卖出'}${p.quantity}股，均价${num(p.price)}"><title>${esc(p.date)} ${buy?'买':'卖'} ${p.quantity}股 · ${p.rows.length}笔 · ¥${num(p.price)}</title><circle cx="${xx}" cy="${yy}" r="3" fill="${color}"/><line x1="${xx}" x2="${xx}" y1="${yy}" y2="${labelY}" stroke="${color}"/><rect x="${xx-15}" y="${labelY-10}" width="30" height="18" rx="4" fill="var(--tp-bg)" stroke="${color}"/><text x="${xx}" y="${labelY+3}" text-anchor="middle" fill="${color}" font-size="11">${buy?'▲买':'▼卖'}</text></g>`;}).join('')+`<text x="${left}" y="273" class="tp-axis">${esc(bars[0].date)}</text><text x="${right}" y="273" text-anchor="end" class="tp-axis">${esc(bars.at(-1).date)}</text><text x="${left}" y="222" class="tp-axis">成交量</text>`;
  }
  root.MQuantTradePoints={esc,day,num,fills,groups,summary,detail,describe,chart};
})(globalThis);
