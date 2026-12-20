// The native application owns data, validation, execution and routing.
// These views display the same results and reuse the application's controls.
const $ = (query, root = document) => root.querySelector(query);
const all = (query, root = document) => [...root.querySelectorAll(query)];
const el = (tag, cls = '', label) => {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (label != null) item.textContent = label;
  return item;
};
const pair = (tag, cls, ...children) => {
  const node = el(tag, cls);
  node.append(...children);
  return node;
};
function button(label, action, cls = 'dx-btn') {
  const node = el('button', cls, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
function link(label, route, cls = 'dx-btn') {
  const node = el('a', cls, label);
  node.href = '#' + route;
  return node;
}
const fmt = value => Number.isFinite(value) ? value.toLocaleString('zh-CN', {maximumFractionDigits: 3}) : '—';
const pct = value => Number.isFinite(value) ? value.toLocaleString('zh-CN', {style:'percent', minimumFractionDigits:2, maximumFractionDigits:2, signDisplay:'exceptZero'}) : '—';
const ratio = value => Number.isFinite(value) ? value.toLocaleString('zh-CN',{style:'percent', minimumFractionDigits:2, maximumFractionDigits:2}) : '—';
const tone = value => value > 0 ? 'dx-up' : value < 0 ? 'dx-down' : '';
function kpis(data) {
  return pair('div', 'dx-kpis', ...data.map(([label, value, sign]) =>
    pair('div','',el('span','',label),el('strong',tone(sign),value))));
}
function heading(title, ...items) {
  return pair('header','dx-heading',el('h2','',title),pair('div','dx-actions',...items));
}
function tabs(group, current) {
  const links = Object.entries(group).map(([route,title])=>{
    const a = link(title,route,'dx-choice');
    if (current === route) a.setAttribute('aria-current','page');
    return a;
  });
  return pair('nav','dx-switch',...links);
}
function fold(item, label, cls='') {
  if (!item) return;
  const group = el('details','dx-fold '+cls);
  item.before(group);
  group.append(el('summary','',label), item);
  return group;
}
function scroll(target) {
  if (!target) return;
  for (let parent=target.parentElement;parent;parent=parent.parentElement) {
    if (parent.matches('details')) parent.open = true;
  }
  target.scrollIntoView({block:'start',behavior:'instant'});
}
const research = {'research-agent':'研究智能体','factor-library':'因子库','strategy-library':'策略池','research-pipeline':'研究流水线'};
const evidence = {'backtest-center':'复测中心','factor-activity':'因子活性'};
const stamp = el('time','dx-date',new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date()));
stamp.dateTime = stamp.textContent;
$('#mq-config').before(stamp);
const home = link('返回操作台','dashboard','dx-home');
home.title = '返回操作台';
home.prepend($('.nav [data-view-target="dashboard"] svg').cloneNode(true));
$('#changelog-trigger').before(el('span','dx-platform','平台'));
$('#changelog-trigger').after(home);
for (const [id,title] of Object.entries({...research,...evidence})) {
  const isResearch=id in research;
  const host=$('#'+id+'-view');
  host.prepend(heading(isResearch?'研究与策略':'证据与复测',tabs(isResearch?research:evidence,id)));
  if (id==='research-pipeline'||id==='strategy-library') {
    const group = el('details','dx-fold dx-sources');
    const contents=all(':scope > :is(.share-context,.finance-consumer,.collection-research-signals)',host);
    group.append(el('summary','','行情、财务与采集数据'),...contents);
    host.append(group);
    $('.dx-actions',host).append(button('数据来源',()=>{group.open=true;scroll(group)}));
  }
}
const qe=$('#quant-engineer-view');
const controls=$('.quant-engineer-page-tabs',qe);
controls.after($('.quant-engineer-status-lights',qe));
const params=$('.quant-engineer-config-grid',qe);
params.before(el('h3','dx-label','分析参数'));
fold($('.quant-engineer-constraint-card',qe),'研究范围与固定约束');
fold($('.quant-engineer-contract',qe),'生成接口说明');
const help=$('.quant-engineer-hero-copy > p:not(.eyebrow)',qe);
$('.quant-engineer-input-panel .panel-head',qe).after(help);
$('.quant-engineer-hero-tags',qe).remove();
$('.quant-engineer-input-panel h2',qe).textContent='研究资料';
$('.quant-engineer-pipeline-panel h2',qe).textContent='分析进度';
const focusMaterial=button('输入资料',()=>{
  $('[data-quant-page-tab="development"]',qe).click();
  $('[data-quant-input-tab="text"]',qe).click();
  $('#quant-engineer-material').focus();
});
focusMaterial.classList.add('dx-primary');
focusMaterial.title='定位到资料输入区，保留未保存内容';

$('.quant-engineer-mode-card',qe).append(focusMaterial);
const source=$('#research-source-file');
const literature=fold(source,'研究来源与文献索引');
const factorSearch=el('input','dx-search');
factorSearch.type='search';
factorSearch.placeholder='搜索名称或因子编号';
factorSearch.setAttribute('aria-label',factorSearch.placeholder);
literature.after(factorSearch);
const searchInfo=el('span','dx-empty','没有匹配的因子');
searchInfo.hidden=true;
$('#research-factor-list').after(searchInfo);
function filterList(){
  const term=factorSearch.value.trim().toLowerCase();
  const items=all('#research-factor-list [data-research-factor]');
  for(const item of items) item.hidden=!(item.textContent+' '+item.dataset.researchFactor).toLowerCase().includes(term);
  searchInfo.hidden=!items.length || items.some(item=>!item.hidden);
}
factorSearch.addEventListener('input',filterList);
new MutationObserver(filterList).observe($('#research-factor-list'),{childList:true});
const stress=$('#position-stress-view');
const stressActions=$('.position-stress-control-panel > .stress-actions:not([id])',stress);
stress.prepend(heading('建仓压力测试',button('历史报告',()=>scroll($('.position-stress-history-box',stress))),button('入选股票 K 线',()=>scroll($('.position-stress-kline-panel',stress))),stressActions));
$('.position-stress-control-panel h2',stress).textContent='压测参数';
$('.position-stress-equity-panel h2',stress).textContent='组合净值与风险';
fold($('#position-stress-diagnostics'),'运行诊断与风控指标');
const expansion=$('#collection-expansion');
const collector=$('#data-collection-view');
const collectionTitle=$('.collection-center-intro',collector);
collectionTitle.append(link('采集任务','data-collection/tasks/daily'),link('采集配置','data-collection/config/stocks','dx-btn dx-primary'));
const quality = pair('section','dx-quality dx-card',
  pair('header','dx-panel-title',el('strong','','日 K 核验结果'),link('查看缺口  ›','data-collection/quality/gaps','dx-link')));
expansion.after(quality);
const track = el('div','dx-track');
const rows=el('div','dx-coverage');
quality.append(rows,track,el('small','dx-footnote','占比按核验通过与待处理合计计算。同步和核验日期可能不同。'));
function renderCoverage(){
  const read=q=>{
    const text=$(q,collector)?.textContent.replaceAll(',','')||'';
    const found=text.match(/\d+/);
    return found ? Number(found[0]) : null;
  };

  const finished=read('[data-workspace="daily-fresh"]');

  const held=read('[data-workspace="daily-held"]');
  const total=finished!==null&&held!==null?finished+held:null;
  rows.replaceChildren(...[['已核验',total],['核验通过',finished],['待处理',held]].map(([name,value])=>
    pair('div','',el('span','',name),el('b',name==='待处理'&&value?'dx-amber':'',fmt(value)))));
  track.replaceChildren(...[['核验通过',finished],['待处理',held]].map(([name,value])=>{
    const valid=total>0&&value!==null;
    const percent=valid?value/total*100:0;
    const fill=el('i');
    fill.style.width=Math.min(percent,100)+'%';
    return pair('div','dx-meter',el('span','',name),pair('div','',fill),el('b','',valid?percent.toFixed(1)+'%':'—'));
  }));
}
new MutationObserver(renderCoverage).observe(expansion,{childList:true,subtree:true,characterData:true});
renderCoverage();
const db=$('#data-backtest-view');
const dbActions=pair('div','dx-actions',...all('.db-hub-heading a',db));
for(const [key,label] of [['history','历史运行'],['archive','数据档案']]){
  const native=$('[data-db-page="'+key+'"]',db);
  dbActions.append(button(label,()=>native.click()));
}
$('.db-hub-heading',db).append(dbActions);
const model=$('#model-explanation-view');
const modelHeader=$('.rm-panel > .panel-head',model);
model.prepend(heading('模型解释',$('[data-rm-explanation-back]',model),link('回测配置','backtest-center','dx-btn dx-primary')));
modelHeader.remove();
$('.dx-heading h2',model).id='rm-explanation-title';
$('.dx-primary',model).addEventListener('click',()=>{
  requestAnimationFrame(()=>requestAnimationFrame(()=>scroll($('#return-mapping-config'))));
});

// Derive the log sidebar from the filtered list; no second history request is needed.
const log=$('#changelog-dialog'), logList=$('.changelog-list',log);
const summary=el('aside','dx-log-side');
log.append(summary);
function logStats(){
  const month=$('.changelog-filters select',log).value;
  const dates=all('.changelog-body time',logList).map(t=>t.dateTime.slice(0,10)).filter(d=>d&&d.startsWith(month));
  const totals=new Map();
  for(const d of dates)totals.set(d,(totals.get(d)||0)+1);
  const days=[...totals.keys()].sort().slice(-12);
  const chart=el('div','dx-log-chart');
  const max=Math.max(1,...days.map(d=>totals.get(d)));
  for(const d of days){
    const bar=el('i');
    bar.style.height=(totals.get(d)/max*74)+'px';
    const col=pair('div','',el('b','',totals.get(d)),bar,el('small','',d.slice(8)));
    col.title=d+' · '+totals.get(d)+' 次提交';
    chart.append(col);
  }
  const monthList=el('div','dx-months');
  const select=$('.changelog-filters select',log);
  for(const option of [...select.options]){
    const control=button(option.textContent,()=>{
      select.value=option.value; select.dispatchEvent(new Event('change',{bubbles:true}));
    },'dx-month');
    control.setAttribute('aria-pressed',String(option.selected));
    monthList.append(control);
  }
  summary.replaceChildren(pair('div','dx-card',el('h3','','每日提交次数'),
    kpis([['提交总数',dates.length],['活跃天数',totals.size],['单日最高',days.length?Math.max(...totals.values()):'—']]),
    chart,el('small','dx-footnote',days.length?days[0]+' 至 '+days.at(-1):'暂无匹配提交')),
    pair('div','dx-card',el('h3','','按月浏览'),monthList));
}
new MutationObserver(logStats).observe(logList,{childList:true});


const data={results:[],factors:[],activity:[],stress:null,selected:null};
const ranges=new Map();
const selection=new Map();
const symbol=document.createElementNS.bind(document,'http://www.w3.org/2000/svg');
function svg(tag,attrs,text) {
  const n=symbol(tag);
  for(const [key,value] of Object.entries(attrs))n.setAttribute(key,value);
  if(text!=null)n.textContent=text;
  return n;
}
function pathOf(values,x,y) {
  return values.map((v,i)=>(i?'L':'M')+x(i).toFixed(2)+' '+y(v).toFixed(2)).join(' ');
}
function spark(rows,sign) {
  const values=rows.map(p=>p.net_value);
  const low=Math.min(...values),high=Math.max(...values);
  const chart=svg('svg',{viewBox:'0 0 72 20',class:'dx-spark','aria-hidden':true});
  chart.append(svg('path',{d:pathOf(values,i=>i*71/(values.length-1),v=>18-(v-low)*16/(high-low||1)),stroke:sign>=0?'#cd4853':'#008161','stroke-width':1.35,fill:'none'}));
  return chart;
}
function records(id) {
  const list=data.results.filter(r=>r.strategy_id===id&&r.result_type==='strategy_trading_backtest'&&Number.isFinite(r.strategy_return));
  const full=list.filter(r=>!r.layer||r.layer==='整体');
  return full.length?full:list;
}
function observations(row){
  return (Array.isArray(row?.net_value_curve)?row.net_value_curve:[]).filter(p=>p?.date&&Number.isFinite(p.net_value)).sort((a,b)=>a.date.localeCompare(b.date));
}
function choice(id){
  const list=records(id);
  return list[selection.get(id)||0] || list[0];
}
let chartIndex=0;
function metricChart(rows,nav=false){
  const fillId='dx-nav-'+(++chartIndex);
  const chart=el('div','dx-plot');
  if(rows.length<2){chart.append(el('p','dx-empty','本次记录没有可绘制的净值序列。'));return chart;}
  const values=rows.map(p=>p.net_value-1);
  const displayValue=v=>nav?(1+v).toFixed(4):pct(v);
  const benchmark=rows.every(p=>Number.isFinite(p.benchmark_net_value))?rows.map(p=>p.benchmark_net_value-1):[];
  const min=Math.min(...values,...benchmark,0), max=Math.max(...values,...benchmark,0);
  const margin=(max-min||0.02)*0.1, lo=min-margin, hi=max+margin;
  const x=i=>59+i*520/(rows.length-1),y=v=>13+170*(hi-v)/(hi-lo);
  const graph=svg('svg',{viewBox:'0 0 600 214',role:'img','aria-label':nav?'组合净值，横轴按观测点排列':'已保存的策略累计收益曲线，横轴按观测点排列'});
  const defs=svg('defs',{}),grad=svg('linearGradient',{id:fillId,x1:0,y1:0,x2:0,y2:1});
  for(const [offset,alpha] of [[0,.22],[1,.025]])grad.append(svg('stop',{offset,'stop-color':'#3674f8','stop-opacity':alpha}));
  defs.append(grad);graph.append(defs);
  for(let k=0;k<=4;k++){
    const v=lo+(hi-lo)*k/4;
    graph.append(svg('line',{x1:59,x2:579,y1:y(v),y2:y(v),stroke:'#e6ebf2'}),svg('text',{x:51,y:y(v)+4,'text-anchor':'end'},nav?(1+v).toFixed(3):(v*100).toFixed(1)+'%'));
  }
  const steps=Math.min(5,rows.length-1);
  for(let j=0;j<=steps;j++){
    const i=Math.round(j*(rows.length-1)/steps);
    graph.append(svg('text',{x:x(i),y:204,'text-anchor':'middle'},rows[i].date.slice(2).replaceAll('-','/')));
  }
  graph.append(svg('path',{d:pathOf(values,x,y)+' L579 183 L59 183Z',fill:'url(#'+fillId+')'}));
  if(benchmark.length)graph.append(svg('path',{d:pathOf(benchmark,x,y),fill:'none',stroke:'#97a8c1','stroke-width':1.6}));
  graph.append(svg('path',{d:pathOf(values,x,y),stroke:'#2865df','stroke-linejoin':'round','stroke-width':2,fill:'none'}));
  const vline=svg('line',{y1:10,y2:183,stroke:'#6f87af','stroke-dasharray':'3 3'});
  const dot=svg('circle',{r:4,fill:'#235bd8',stroke:'#fff','stroke-width':2});
  graph.append(vline,dot);
  const label=el('span','dx-hover'),legend=pair('div','dx-legend',el('span','',nav?'组合净值':'策略收益'));
  if(benchmark.length)legend.append(el('span','','对照基准'));
  chart.append(pair('div','dx-plot-head',legend,label),graph);
  let index=values.length-1;
  const update=i=>{
    index=Math.min(values.length-1,Math.max(0,i));
    vline.setAttribute('x1',x(index));vline.setAttribute('x2',x(index));
    dot.setAttribute('cx',x(index));dot.setAttribute('cy',y(values[index]));
    label.textContent=rows[index].date+'　'+displayValue(values[index])+(benchmark.length?'  /  '+pct(benchmark[index]):'');
  };
  chart.tabIndex=0;
  chart.setAttribute('aria-label',(nav?'组合净值':'收益曲线')+'，左右方向键可切换日期');
  graph.addEventListener('pointermove',event=>{
    const xx=new DOMPoint(event.clientX,event.clientY).matrixTransform(graph.getScreenCTM().inverse()).x;
    update(Math.round((xx-59)/520*(rows.length-1)));
  });
  graph.addEventListener('pointerleave',()=>update(values.length-1));
  chart.addEventListener('keydown',e=>{
    if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();update(index+(e.key==='ArrowRight'?1:-1));}
  });
  update(index);
  return chart;
}
function bars(items,format=pct){
  const list=el('div','dx-bars');
  const max=Math.max(...items.map(s=>Math.abs(s[1])),.00001);
  for(const [key,value,tip] of items){
    const bar=el('i',tone(value));
    bar.style.height=Math.max(1,Math.abs(value/max)*45)+'px';
    const col=pair('div',value<0?'dx-lower':'',bar,el('b',tone(value),format(value)),el('small','',key));
    col.title=tip||key+' · '+format(value);
    list.append(col);
  }
  return list;
}
function periodBars(rows){
  const months=new Map();
  for(const row of rows)months.set(row.date.slice(0,7),row);
  const end=[...months.values()].slice(-11);
  if(end.length<2)return null;
  const monthIndex=point=>Number(point.date.slice(0,4))*12+Number(point.date.slice(5,7));
  const changes=end.slice(1).flatMap((point,i)=>{
    if(monthIndex(point)!==monthIndex(end[i])+1||end[i].net_value<=0)return [];
    return [[point.date.slice(2,7).replace('-','/'),point.net_value/end[i].net_value-1,end[i].date+' 至 '+point.date]];
  });
  if(!changes.length)return null;
  const panel=pair('section','dx-card dx-monthly',pair('header','dx-panel-title',el('strong','','月度收益'),el('small','','按每月最后一个已存净值计算')),bars(changes));
  return panel;
}
function resultsPanel(id,row,stressRecord){
  const box=el('section','dx-performance');
  const options=records(id);
  const control=el('select','dx-select');
  control.setAttribute('aria-label','选择历史回测记录');
  options.forEach((r,i)=>control.add(new Option([r.layer,r.variant_name,r.horizon_label||r.horizon+'日调仓'].filter(Boolean).join(' · '),i)));
  control.value=String(options.indexOf(row));
  control.title=control.selectedOptions[0]?.text||'';
  control.addEventListener('change',()=>{selection.set(id,Number(control.value));drawDesk();$('.dx-performance select')?.focus({preventScroll:true});});
  const display=stressRecord?el('span','dx-note','压力测试报告'):control;
  const rows=observations(row);
  const selectable=pair('div','dx-switch');
  const range=ranges.get(id)<rows.length?ranges.get(id):0;
  for(const [text,count] of [['近 20 期',20],['近 60 期',60],['全部',0]]){
    if(count&&count>=rows.length)continue;
    const b=button(text,()=>{ranges.set(id,count);drawDesk();$('.dx-performance .dx-switch [aria-pressed="true"]')?.focus({preventScroll:true});},'dx-choice');
    b.setAttribute('aria-pressed',String(range===count));selectable.append(b);
  }
  const scoped=rows.slice(-range);
  const summary=kpis([['总收益',pct(row.strategy_return),row.strategy_return],['年化收益',pct(row.annual_return),row.annual_return],['最大回撤',pct(row.max_drawdown),row.max_drawdown],['夏普比率',fmt(row.sharpe)]]);
  box.append(summary,pair('div','dx-chart-controls',display,selectable),metricChart(scoped));
  const info=rows.length?'图示 '+scoped[0].date+' 至 '+scoped.at(-1).date+' · '+scoped.length+' 个观测点':'净值序列未提供';
  box.append(el('small','dx-footnote',info+'，指标按完整报告统计。'));
  return box;
}
const desk=$('#dashboard-view');
const deskActions=pair('div','dx-actions',button('查看详情',()=>$('.operations-strategy-item:has([aria-pressed="true"]) [data-strategy-detail]',desk)?.click()),link('进入数据回测  ›','data-backtest','dx-btn dx-primary'));
$('.operations-console > .panel-head',desk).append(deskActions);
function drawDesk(){
  const info=$('.od-main',desk),id=$('.od-select[aria-pressed="true"]',desk)?.title;
  deskActions.firstChild.disabled=!id;
  if(!info||!id)return;
  all('.dx-performance,.dx-monthly,.dx-report',desk).forEach(n=>n.remove());
  for(const trigger of all('.od-select',desk)){
    const host=trigger.closest('.operations-strategy-item');
    const caption=$('strong',trigger);
    if(caption)caption.title=caption.textContent;
    const status=$(':scope > .tag',host);
    const description=({candidate_for_pressure_test:'待压测',backtested_pending_audit:'回测待审',experimental_candidate:'试验候选'})[status?.textContent];
    if(typeof description==='string'){status.title=status.textContent;status.textContent=description;}
    const result=choice(trigger.title);
    const old=$('.dx-simple',host);
    if(!result){old?.remove();continue;}
    const points=observations(result);
    const amount=el('span','dx-simple '+tone(result.strategy_return),pct(result.strategy_return));
    amount.addEventListener('click',()=>trigger.click());
    amount.title='历史回测总收益 · '+(result.horizon_label||result.horizon+'日');
    if(points.length>1)amount.append(spark(points,result.strategy_return));
    if(old)old.replaceWith(amount);else trigger.parentElement.append(amount);
  }
  let row=choice(id);
  const stressRecord=!row&&id===data.stress?.id&&data.stress.equityCurve?.length>1;
  if(stressRecord){
    const metrics=data.stress.metrics||{};
    row={strategy_return:metrics.totalReturn,max_drawdown:metrics.maxDrawdown,annual_return:metrics.annualizedReturn,sharpe:metrics.simplifiedSharpe,
      net_value_curve:data.stress.equityCurve.map(r=>({date:r.date,net_value:r.nav??r.equity}))};
  }
  info.classList.toggle('dx-with-results',Boolean(row));
  if(!row)return;
  const side=$('.od-summary > .od-column:last-child',desk);
  const basics=pair('section','dx-card dx-report',pair('header','dx-panel-title',el('strong','','样本与验证'),link('复测中心  ›','backtest-center','dx-link')));
  $('.dx-link',basics).addEventListener('click',()=>{
    const index=reportEntries.indexOf(row);
    if(index>=0){
      reportPick.selectedIndex=index;
      reportPick.dispatchEvent(new Event('change'));
    }
  });
  const entries=[['数据区间',row.date_range],['样本交易日',fmt(row.sample_dates)],['样本交易数',fmt(row.sample_trades)],['基准收益',pct(row.benchmark_return),row.benchmark_return],['超额收益',pct(row.excess_return),row.excess_return],['日胜率',ratio(row.daily_win_rate)],['成本费率',ratio(row.cost_rate)],['滑点率',ratio(row.slippage_rate)]];
  if(!stressRecord){
    for(const [label,value,v] of entries){
      if(value&&value!=='—')basics.append(pair('div','dx-reading',el('span','',label),el('b',tone(v),value)));
    }
    side.prepend(basics);
  }
  $('header',info).after(resultsPanel(id,row,stressRecord));
  const monthly=periodBars(observations(row));
  if(monthly)info.after(monthly);
}
const list=$('#operations-strategy-list');
let deskWatching=false;
list.addEventListener('operations-render',()=>{
  if(!deskWatching&&$('.od-summary',desk)){
    new MutationObserver(drawDesk).observe($('.od-summary',desk),{childList:true});
    deskWatching=true;
  }
  drawDesk();
});
window.addEventListener('desk:stress',e=>{data.stress=e.detail;drawDesk();drawStress();});
window.addEventListener('desk:evidence',e=>{
  data.results=Array.isArray(e.detail.strategies)?e.detail.strategies:[];
  data.factors=(Array.isArray(e.detail.factors)?e.detail.factors:[]).filter(Boolean).map(r=>({
    ...r, factor:r.factor||r.factor_name, positive_ratio:r.rank_ic_positive_ratio??r.positive_ratio
  }));
  drawDesk();renderEvidence();renderFactors();
});
window.addEventListener('desk:activity',e=>{data.activity=Array.isArray(e.detail)?e.detail:[];renderFactors();});


const evidenceRoot=$('#backtest-center-view');
let reportEntries=[];
const reports=el('section','dx-evidence');
const reportPick=el('select','dx-select');
reportPick.setAttribute('aria-label','历史交易回测记录');
const evidenceMain=el('div','dx-card'), evidenceDetail=el('div','dx-card');
const reportTop=pair('header','dx-panel-title',el('strong','','历史交易回测'),reportPick);
reports.append(evidenceMain,evidenceDetail);
$('.dx-heading',evidenceRoot).after(reports);
$('.dx-actions',evidenceRoot).append(button('数学建模',()=>scroll($('#investor-research'))),
  button('专业建模工具',()=>{const tools=$('#investor-advanced-tools');tools.open=true;scroll(tools)},'dx-btn dx-primary'));
function renderEvidence(){
  const entries=data.results.filter(row=>row?.result_type==='strategy_trading_backtest'&&Number.isFinite(row.strategy_return));
  reportEntries=entries;
  reports.hidden=!entries.length;
  if(!entries.length)return;
  const previous=reportPick.selectedOptions[0]?.text;
  reportPick.replaceChildren();
  for(const [i,row] of entries.entries()){
    const title=[row.strategy_name||row.strategy_id,row.variant_name,row.layer,row.horizon_label||row.horizon+' 日',row.importedAt?.slice(0,10)].filter(Boolean).join(' · ');
    reportPick.add(new Option(title,String(i),false,title===previous));
  }
  function showReport(){
    const r=entries[reportPick.selectedIndex]||entries[0];
    reportPick.title=reportPick.selectedOptions[0].text;
    const rows=observations(r);
    evidenceMain.replaceChildren(reportTop,kpis([['累计收益',pct(r.strategy_return),r.strategy_return],['年化收益',pct(r.annual_return),r.annual_return],['最大回撤',pct(r.max_drawdown),r.max_drawdown],['夏普比率',fmt(r.sharpe)]]),metricChart(rows),
      el('small','dx-footnote',[r.date_range,r.variant_name,r.layer,rows.length+' 个已存净值点'].filter(Boolean).join(' · ')));
    evidenceDetail.replaceChildren(pair('header','dx-panel-title',el('strong','','策略与基准对照'),link('因子活性  ›','factor-activity','dx-link')));
    const table=el('table','dx-table');
    const tr=(tag,...cols)=>pair('tr','',...cols.map(c=>el(tag,tone(c),typeof c==='number'?pct(c):c??'—')));
    table.append(pair('thead','',tr('th','指标','策略','基准')),pair('tbody','',
      tr('td','累计收益',r.strategy_return,r.benchmark_return),tr('td','年化收益',r.annual_return,r.benchmark_annual_return),
      tr('td','超额收益',r.excess_return,'—'),tr('td','最大回撤',r.max_drawdown,'—')));
    evidenceDetail.append(table);
    for(const [key,val] of [['样本交易日',fmt(r.sample_dates)],['样本交易数',fmt(r.sample_trades)],['调仓周期',r.horizon_label],['导入日期',r.importedAt?.slice(0,10)]]){
      evidenceDetail.append(pair('div','dx-reading',el('span','',key),el('b','',val||'—')));
    }
    if(r.strategy_status_name)evidenceDetail.append(el('p','dx-info',r.strategy_status_name));
  }
  reportPick.onchange=showReport;
  showReport();
}

const factorRoot=$('#factor-library-view');
const factorBoard=el('section','dx-factors');
const factorOptions=el('div','dx-options'), factorPlot=el('div','dx-card'), factorNotes=el('aside','dx-card');
const factorQuery=el('input','dx-search');
factorQuery.type='search';
factorQuery.placeholder='搜索因子名称或编号';
factorQuery.setAttribute('aria-label',factorQuery.placeholder);
const factorCount=el('small');
factorBoard.append(pair('div','dx-card dx-finder',pair('header','dx-panel-title',el('strong','','历史因子'),factorCount),factorQuery,factorOptions),factorPlot,factorNotes);
$('.dx-heading',factorRoot).after(factorBoard);
$('.dx-actions',factorRoot).append(button('查看因子表',()=>scroll($('.panel',factorRoot)),'dx-btn dx-primary'));
let activeFactor,activeGroup;
function renderFactors(){
  const ids=new Map();
  for(const entry of data.activity)if(entry?.factorId)ids.set(entry.factorId,entry);
  for(const r of data.factors)if(r?.factor&&!ids.has(r.factor))ids.set(r.factor,{factorId:r.factor,name:r.factor_display_name||r.factor_name});
  factorBoard.hidden=!ids.size;
  if(!ids.size)return;
  const query=factorQuery.value.trim().toLowerCase();
  const matches=[...ids.values()].filter(e=>(e.name+' '+e.factorId).toLowerCase().includes(query));
  factorCount.textContent=matches.length+' / '+ids.size;
  const tested=new Set(data.factors.filter(r=>Number.isFinite(r?.rank_ic_mean)).map(r=>r.factor));
  const selected=matches.find(e=>e.factorId===activeFactor)||matches.find(e=>tested.has(e.factorId))||matches[0];
  const oldScroll=factorOptions.scrollTop;
  function showFactor(entry){
    factorPlot.replaceChildren();
    factorNotes.replaceChildren(pair('header','dx-panel-title',el('strong','','研究记录'),link('因子活性  ›','factor-activity','dx-link')));
    if(!entry){factorPlot.append(el('p','dx-empty','没有匹配的因子'));return;}
    activeFactor=entry.factorId;
    for(const b of factorOptions.children)b.setAttribute('aria-pressed',String(b.dataset.id===activeFactor));
    const groups=new Map();
    for(const row of data.factors){
      if(row.factor!==activeFactor||!Number.isFinite(row.rank_ic_mean))continue;
      const group=JSON.stringify([row.source,row.strategy_id,row.variant_id,row.dataset,row.importedAt,row.direction,row.layer,row.factor_variant]);
      if(!groups.has(group))groups.set(group,[]);
      groups.get(group).push(row);
    }
    const pick=el('select','dx-select');
    pick.setAttribute('aria-label','选择因子回测样本');
    for(const [key,g] of groups){
      const r=g[0];
      pick.add(new Option([r.variant_name||r.strategy_name||r.factor_display_name,r.dataset,r.layer,r.importedAt?.slice(0,10)].filter(Boolean).join(' · ')||'历史记录',key,false,key===activeGroup));
    }
    const draw=()=>{
      activeGroup=pick.value;
      const points=(groups.get(activeGroup)||[]).slice().sort((a,b)=>a.horizon-b.horizon);
      const heading=pair('header','dx-panel-title',el('strong','',entry.name||activeFactor));
      if(points.length)heading.append(pick);
      pick.title=pick.selectedOptions[0]?.text||'';
      const best=points.find(r=>r.horizon===entry.bestHorizon)||points[0];
      factorPlot.replaceChildren(heading,el('small','dx-footnote',activeFactor));
      if(best){
        factorPlot.append(kpis([['观测周期',best.horizon+' 日'],['Rank IC',fmt(best.rank_ic_mean),best.rank_ic_mean],['Rank IC t 值',fmt(best.rank_ic_t)],['正值占比',ratio(best.positive_ratio)]]),
          el('h4','','各周期 Rank IC 均值'),bars(points.map(r=>[r.horizon+' 日',r.rank_ic_mean]),fmt),
          el('small','dx-footnote',[best.strategy_name||best.dataset||best.source,'样本 '+fmt(best.sample_dates)+' 期'].filter(Boolean).join(' · ')));
      }else{
        factorPlot.append(el('p','dx-empty','尚无可对照的分周期回测记录。'),el('p','dx-info',entry.evidence||'可前往因子活性查看验证条件。'));
      }
    };
    pick.onchange=draw;draw();
    for(const [k,v] of [['所属分类',entry.category],['历史评分',entry.activityScore],['最佳周期',entry.bestHorizon&&entry.bestHorizon+' 日'],['记录数量',entry.resultCount]]){
      if(v!=null)factorNotes.append(pair('div','dx-reading',el('span','',k),el('b','',v)));
    }
    if(entry.decision)factorNotes.append(el('p','dx-info',entry.decision));
    if(entry.nextAction)factorNotes.append(el('h4','','下一步'),el('p','dx-footnote',entry.nextAction));
    if(!entry.decision&&!entry.nextAction)factorNotes.append(el('p','dx-footnote','只有已导入的历史回测，尚无因子活性结论。'));
  }
  factorOptions.replaceChildren(...matches.map(entry=>{
    const b=button('',()=>showFactor(entry),'dx-factor');
    b.dataset.id=entry.factorId;
    b.title=[entry.name,entry.factorId].filter(Boolean).join(' · ');
    b.append(el('strong','',entry.name||entry.factorId),el('small','',entry.factorId));
    return b;
  }));
  factorOptions.scrollTop=oldScroll;
  showFactor(selected);
}
factorQuery.addEventListener('input',()=>{factorOptions.scrollTop=0;renderFactors()});


const stressPlot=el('div','dx-stress-chart');
const originalPlot=$('#position-stress-equity-canvas');
originalPlot.before(stressPlot);
const moreMetrics=button('展开全部指标',()=>{
  const expanded=moreMetrics.getAttribute('aria-expanded')==='true';
  moreMetrics.setAttribute('aria-expanded',String(!expanded));
  moreMetrics.textContent=expanded?'展开全部指标':'收起指标';
  $('#position-stress-result-summary').classList.toggle('dx-expanded',!expanded);
},'dx-link');
moreMetrics.setAttribute('aria-expanded','false');
moreMetrics.setAttribute('aria-controls','position-stress-result-summary');
$('#position-stress-result-summary').after(moreMetrics);
function drawStress(){
  const series=Array.isArray(data.stress?.equityCurve)?data.stress.equityCurve:[];
  const points=observations({net_value_curve:series.map(r=>({date:r.date,net_value:r.equity}))});
  stressPlot.replaceChildren();
  if(points.length>1){
    const plot=metricChart(points,true);
    stressPlot.append(plot);
  }
  const metrics=data.stress?.metrics||{};
  for(const [q,v] of [['#position-stress-return',metrics.totalReturn],['#position-stress-drawdown',metrics.maxDrawdown]]){
    const n=$(q);
    n.classList.toggle('dx-up',v>0);
    n.classList.toggle('dx-down',v<0);
  }
}
