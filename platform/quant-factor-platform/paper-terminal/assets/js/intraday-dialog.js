/* Single-day detail from the currently loaded feed. No fetches, synthetic candles, or ledger access. */
const intradayView = { code: null, day: null, hoverKey: null, rows: [], geom: null, identity: null, error: null, bound: false, returnFocus: null };
const intradayNode = id => document.getElementById(id);
function intradaySessionMinute(hhmm) {
  const parts=hhmm.split(':').map(Number), minute=parts[0]*60+parts[1];
  return minute>=570&&minute<=690 ? minute-570 : minute>=780&&minute<=900 ? 120+minute-780 : null;
}
function intradayLatestDay(s) {
  if(!s)return null;const p=s.provenance||{},days=[p.sourceDate,p.dailyAsOf,s.mins.at(-1)?.day,s.bars.length?dayKey(s.bars.at(-1).date):null];
  if(p.sourceTime&&Number.isFinite(Date.parse(p.sourceTime)))days.push(new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(p.sourceTime)));
  return days.filter(d=>parseDay(d)).sort().at(-1)||null;
}
function intradayIdentity(s) {
  return JSON.stringify([CFG?.meta?.mode,CFG?.meta?.source,CFG?.meta?.sourceRevision,CFG?.meta?.poolVersion,s.provenance.minute,s.provenance.minuteAdjust,s.provenance.adjust]);
}
function intradayDaySeries(s,day) {
  if(!parseDay(day))throw Error('分时日期无效');
  const all=s.mins.filter(m=>m.day===day),points=all.filter(m=>intradaySessionMinute(m.hhmm)!==null),splits=[],gaps=[],boundaryGaps=[];
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i],lunch=a.hhmm<='11:30'&&b.hhmm>='13:00';
    if(lunch||Date.parse(b.key.replace(' ','T')+':00+08:00')-Date.parse(a.key.replace(' ','T')+':00+08:00')>60000){splits.push(i);if(!lunch)(a.hhmm>='14:57'?boundaryGaps:gaps).push({from:a.hhmm,to:b.hhmm});}
  }
  // A current unadjusted quote's previous close is not the reference for a historical day or qfq minutes.
  const p=s.provenance||{},quoteAdjust=p.quoteAdjust||p.adjust,minuteAdjust=p.minuteAdjust||p.adjust;
  const reference=p.sourceDate===day&&quoteAdjust==='none'&&minuteAdjust==='none'?s.prevClose:null;
  return {day,points,splits,gaps,boundaryGaps,excluded:all.length-points.length,reference,volume:points.reduce((sum,m)=>sum+m.v,0)};
}
function openIntradayDialog({code=state.code,day}={}) {
  const s=market.get(code);if(!s){toast('请先载入股票行情');return false;}day=day||intradayLatestDay(s);
  if(!parseDay(day)){toast('当前来源没有可定位的数据日期');return false;}
  const dialog=intradayNode('intradayDialog');if(!dialog.open)intradayView.returnFocus=document.activeElement||intradayNode('openIntraday');
  Object.assign(intradayView,{code,day,hoverKey:null,identity:intradayIdentity(s),error:null});
  if(!dialog.open)dialog.showModal();renderIntradayDialog();return true;
}
function finishIntradayDialog() {
  const target=intradayView.returnFocus;intradayView.returnFocus=null;intradayView.rows=[];intradayView.geom=null;intradayView.hoverKey=null;
  target?.focus?.();
}
function closeIntradayDialog() {const dialog=intradayNode('intradayDialog');if(dialog?.open)dialog.close();}
function refreshIntradayDialog({error=null}={}) {
  const dialog=intradayNode('intradayDialog');if(!dialog?.open)return;
  const s=market.get(intradayView.code);
  if(!s||intradayIdentity(s)!==intradayView.identity){closeIntradayDialog();return;}
  intradayView.error=error;renderIntradayDialog();
}
function renderIntradayDialog() {
  const s=market.get(intradayView.code);if(!s)return;
  const d=intradayDaySeries(s,intradayView.day),p=s.provenance||{},points=d.points,last=points.at(-1),available=[...new Set(s.mins.map(m=>m.day))];
  intradayView.rows=points;if(!points.some(m=>m.key===intradayView.hoverKey))intradayView.hoverKey=null;
  intradayNode('intradayTitle').textContent=s.name+' '+s.code+' · '+d.day+' 分时';
  intradayNode('intradayDate').value=d.day;
  const source=({'sina.minute':'新浪分钟','eastmoney.minute':'东方财富分钟','tdx.local.minute':'通达信分钟'})[p.minute]||p.minute||'当前来源未提供',adjust=p.minuteAdjust||p.adjust;
  intradayNode('intradaySource').textContent='分钟来源：'+source+' · '+(({none:'不复权',qfq:'前复权',hfq:'后复权'})[adjust]||'复权口径未知');
  const warnings=['仅展示所选日期的已存分钟数据；分钟闭合未验证',points.length?'已存 '+points[0].hhmm+'—'+last.hhmm+'，'+points.length+' 个点':'该日期没有可绘制的分钟数据'];
  if(d.gaps.length)warnings.push('内部未覆盖 '+d.gaps.length+' 处，断线保留');
  if(d.boundaryGaps.length)warnings.push('收盘边界未覆盖 '+d.boundaryGaps.length+' 处（待核查），不直接判定为采集失败');
  if(d.excluded)warnings.push(d.excluded+' 条图表时段之外的标签未绘制');
  if(p.minuteReceivedAt)warnings.push('分钟接收 '+p.minuteReceivedAt);
  if(intradayView.error)warnings.push('读取失败，仍显示上次成功数据：'+intradayView.error);
  const note=intradayNode('intradayNote');note.textContent=warnings.join('；');note.classList.toggle('warning',!points.length||!!intradayView.error||!!d.gaps.length);
  const metrics=[['末点价格',fmt(last?.p,s.dp)],['样本最高',points.length?fmt(Math.max(...points.map(m=>m.p)),s.dp):'--'],['样本最低',points.length?fmt(Math.min(...points.map(m=>m.p)),s.dp):'--'],['样本成交量',points.length?fmtHand(d.volume):'--'],['昨收参考',fmt(d.reference,s.dp)]];
  intradayNode('intradayMetrics').innerHTML=metrics.map(([label,value])=>'<span>'+esc(label)+'<b>'+esc(value)+'</b></span>').join('');
  intradayNode('intradayAvailable').textContent=available.length?'当前来源已存分时日期：'+available.join('、')+'。日期选择只读已有数据，不触发采集。':'当前来源仅提供日线或报价，尚无分钟序列。可关闭弹窗，在页面上方切换有分钟数据的来源后查看。';
  const empty=intradayNode('intradayEmpty');empty.hidden=points.length>0;empty.textContent='所选日期 '+d.day+' 暂无分钟数据。日K不能还原当天分时线；本弹窗不会用其他日期或其他来源代替。';
  drawIntradayDialog(d,s);renderIntradayPoint();
}
function renderIntradayPoint() {
  const rows=intradayView.rows,s=market.get(intradayView.code),m=rows.find(m=>m.key===intradayView.hoverKey)||rows.at(-1);
  intradayNode('intradayPoint').textContent=m?m.key+'　价格 '+fmt(m.p,s.dp)+'　样本均价 '+fmt(m.avg,s.dp)+'　分钟量 '+fmtHand(m.v)+'　分钟额 '+(m.amount==null?'--':fmtMoney(m.amount)+'元'):'暂无可查看的数据点';
}
function drawIntradayDialog(d,s) {
  const canvas=intradayNode('intradayCanvas'),rect=intradayNode('intradayPlot').getBoundingClientRect(),width=Math.max(160,rect.width),height=Math.max(180,rect.height),ratio=Math.min(3,Math.max(1,window.devicePixelRatio||1));
  canvas.width=Math.round(width*ratio);canvas.height=Math.round(height*ratio);const c=canvas.getContext('2d');c.setTransform(ratio,0,0,ratio,0,0);c.clearRect(0,0,width,height);intradayView.geom=null;
  if(!d.points.length)return;
  const left=56,right=width-58,top=20,bottom=height*.67,volumeTop=bottom+26,volumeBottom=height-32;
  const values=d.points.flatMap(m=>m.avg==null?[m.p]:[m.p,m.avg]);if(d.reference!=null)values.push(d.reference);
  const lo=Math.min(...values),hi=Math.max(...values),padding=Math.max((hi-lo)*.12,hi*.004),min=Math.max(.000001,lo-padding),max=hi+padding;
  const x=minute=>left+minute/240*(right-left),y=value=>top+(max-value)/(max-min)*(bottom-top);
  intradayView.geom={left,right,top,bottom:volumeBottom,width,height,x};
  c.save();try{
    c.font='11px "Microsoft YaHei",sans-serif';c.textBaseline='middle';
    for(let i=0;i<=4;i++){const py=top+(bottom-top)*i/4,value=max-(max-min)*i/4;c.strokeStyle='#233044';c.lineWidth=1;c.beginPath();c.moveTo(left,py);c.lineTo(right,py);c.stroke();c.fillStyle='#8fa0b6';c.textAlign='right';c.fillText(fmt(value,s.dp),left-7,py);if(d.reference!=null){c.textAlign='left';c.fillStyle=value>=d.reference?'#ff6b7a':'#34d3a3';c.fillText(fmtSigned((value/d.reference-1)*100,2)+'%',right+6,py);}}
    c.setLineDash([4,4]);if(d.reference!=null){c.strokeStyle='#697d98';c.beginPath();c.moveTo(left,y(d.reference));c.lineTo(right,y(d.reference));c.stroke();}c.setLineDash([]);
    for(const [key,color]of [['p','#e6eefb'],['avg','#e3b25c']]){c.beginPath();let previous=null;d.points.forEach((m,i)=>{if(m[key]==null){previous=null;return;}const px=x(intradaySessionMinute(m.hhmm)),py=y(m[key]);if(previous===null||d.splits.includes(i))c.moveTo(px,py);else c.lineTo(px,py);previous=i;});c.strokeStyle=color;c.lineWidth=key==='p'?1.8:1.2;c.stroke();}
    const maxVolume=Math.max(1,...d.points.map(m=>m.v)),barWidth=Math.max(1,(right-left)/240*.7);
    d.points.forEach((m,i)=>{const px=x(intradaySessionMinute(m.hhmm)),py=y(m.p),h=m.v/maxVolume*(volumeBottom-volumeTop);c.fillStyle=m.p>=(d.points[i-1]?.p??d.reference??m.p)?'#e56d7c':'#36b994';c.fillRect(px-barWidth/2,volumeBottom-h,barWidth,h);if(d.points.length===1||d.splits.includes(i)||d.splits.includes(i+1)){c.beginPath();c.arc(px,py,2,0,Math.PI*2);c.fillStyle='#e6eefb';c.fill();}});
    c.fillStyle='#8fa0b6';c.textAlign='left';c.fillText('分钟成交量（手）',left,volumeTop-9);
    for(const [minute,label]of [[0,'09:30'],[60,'10:30'],[120,'11:30 / 13:00'],[180,'14:00'],[240,'15:00']]){if(width<430&&(minute===60||minute===180))continue;c.textAlign=minute===0?'left':minute===240?'right':'center';c.fillText(label,x(minute),height-13);}
    const focus=d.points.find(m=>m.key===intradayView.hoverKey)||d.points.at(-1),px=x(intradaySessionMinute(focus.hhmm)),py=y(focus.p);c.strokeStyle='#708eae';c.setLineDash([3,4]);c.beginPath();c.moveTo(px,top);c.lineTo(px,volumeBottom);c.stroke();c.setLineDash([]);c.fillStyle='#91c8ff';c.beginPath();c.arc(px,py,3,0,Math.PI*2);c.fill();
  }finally{c.restore();}
}
function selectIntradayPoint(index) {
  const rows=intradayView.rows;if(!rows.length)return;intradayView.hoverKey=rows[clamp(index,0,rows.length-1)].key;
  const s=market.get(intradayView.code);drawIntradayDialog(intradayDaySeries(s,intradayView.day),s);renderIntradayPoint();
}
function onChartIntradayClick(e) {
  const d=state.data,g=state.geom,moved=state.dragMoved;state.dragMoved=false;if(!d||!g||moved||state.dragging||e.button>0)return;
  if(d.mode==='candle'&&!['日','1分'].includes(state.tf))return;
  const r=canvas.getBoundingClientRect(),mx=e.clientX-r.left,my=e.clientY-r.top;
  if(mx<g.plotL||mx>g.plotR||my<g.priceTop||my>g.volBot)return;
  const index=d.mode==='line'?clamp(Math.round((mx-g.plotL)/g.plotW*(d.points.length-1)),0,d.points.length-1):clamp(g.start+Math.floor((mx-g.plotL)/g.step),g.start,g.end);
  const day=d.mode==='line'?d.points[index]?.label.slice(0,10):d.bars[index]?dayKey(d.bars[index].date):null;
  if(day)openIntradayDialog({day});
}
function bindIntradayDialog() {
  if(intradayView.bound)return;intradayView.bound=true;
  const dialog=intradayNode('intradayDialog'),canvas=intradayNode('intradayCanvas');
  intradayNode('openIntraday').addEventListener('click',()=>openIntradayDialog());
  intradayNode('closeIntraday').addEventListener('click',closeIntradayDialog);
  intradayNode('latestIntraday').addEventListener('click',()=>openIntradayDialog({code:intradayView.code}));
  intradayNode('intradayDate').addEventListener('change',e=>{if(!parseDay(e.target.value)){e.target.value=intradayView.day;return;}intradayView.day=e.target.value;intradayView.hoverKey=null;renderIntradayDialog();});
  dialog.addEventListener('cancel',e=>{e.preventDefault();closeIntradayDialog();});dialog.addEventListener('close',finishIntradayDialog);
  dialog.addEventListener('click',e=>{const r=dialog.getBoundingClientRect();if(e.target===dialog&&(e.clientX<r.left||e.clientX>r.left+r.width||e.clientY<r.top||e.clientY>r.top+r.height))closeIntradayDialog();});
  canvas.addEventListener('mousemove',e=>{const g=intradayView.geom;if(!g)return;const mx=e.clientX-canvas.getBoundingClientRect().left;if(mx<g.left||mx>g.right)return;let index=0,distance=Infinity;intradayView.rows.forEach((m,i)=>{const delta=Math.abs(g.x(intradaySessionMinute(m.hhmm))-mx);if(delta<distance){distance=delta;index=i;}});selectIntradayPoint(index);});
  canvas.addEventListener('mouseleave',()=>{intradayView.hoverKey=null;if(dialog.open)renderIntradayDialog();});
  canvas.addEventListener('keydown',e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)||!intradayView.rows.length)return;e.preventDefault();const rows=intradayView.rows,current=intradayView.hoverKey?rows.findIndex(m=>m.key===intradayView.hoverKey):rows.length-1;selectIntradayPoint(e.key==='Home'?0:e.key==='End'?rows.length-1:current+(e.key==='ArrowLeft'?-1:1));});
  if(window.ResizeObserver)new ResizeObserver(()=>{if(dialog.open)renderIntradayDialog();}).observe(intradayNode('intradayPlot'));
  else window.addEventListener('resize',()=>{if(dialog.open)renderIntradayDialog();});
}
