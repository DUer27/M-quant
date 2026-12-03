import {csvText} from './data-backtest-io.js';
import {STRATEGY_POOL_UPDATED} from './strategy-pool-events.js';
import {strategySelectionName,benchmarkLabel,universeLabel} from './strategy-labels.js';
import {mountComparisonCharts} from './comparison-charts.js?v=20261201-bars';

const root=document.querySelector('#backtest-database-panel');
const f=id=>root?.querySelector(`[data-br="${id}"]`);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const number=value=>Number.isFinite(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:2}):'--';
const percent=value=>Number.isFinite(value)?(value*100).toFixed(2)+'%':'--';
const format=(definition,value)=>value===null||value===undefined?'--':definition.unit==='percent'?percent(value):definition.unit==='date_interval'?`${value.start}—${value.end}${value.recovery?'；恢复 '+value.recovery:'；未恢复'}`:number(value);
const metricIds=['strategy_return','benchmark_return','excess_return','strategy_annual_return','max_drawdown','sharpe','sortino','strategy_volatility','trade_win_rate'];
let offset=0,total=0,revision=0,comparisonRevision=0,selected=new Set(),selectedStrategies=new Set(),strategyPool=[],comparison=null,loading=false;
let preferredReference=null;
let comparisonCharts=null;

async function request(route='',body){
  const response=await fetch('/strategy-backtest-api/database'+route,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await response.json();if(!response.ok)throw Error(result.error||'回测数据库请求失败');return result;
}
function message(text){f('message').textContent=text;}
function invalidateComparison(){comparisonRevision++;comparison=null;comparisonCharts?.clear();f('comparison').hidden=true;f('export').disabled=true;}
function selectionCount(){return selected.size+selectedStrategies.size;}
function updateSelection(){const count=selectionCount();f('selected').textContent=`已选${count}项，最多10项`;f('compare').disabled=count===0;f('clear').disabled=count===0;}
function cell(row,id){return `<td title="${esc(row.metricAvailability?.[id]?.reason||'')}">${esc(['sharpe','sortino'].includes(id)?number(row.metrics[id]):percent(row.metrics[id]))}</td>`;}
function renderRuns(data,referenceRuns=data.runs){
  total=data.total;
  const previous=f('reference').value,references=new Map(referenceRuns.map(row=>[row.id,row]));
  if(preferredReference)references.set(preferredReference.id,preferredReference);
  f('reference').innerHTML=references.size?[...references.values()].map(row=>`<option value="${esc(row.id)}">${esc(row.requestedStart)}—${esc(row.requestedEnd)} · ${esc(strategySelectionName(row.strategyName))} · ${esc(row.runId.slice(0,8))}</option>`).join(''):'<option value="">暂无已保存回测</option>';
  if(preferredReference)f('reference').value=preferredReference.id;else if(references.has(previous))f('reference').value=previous;
  f('runs').innerHTML=data.runs.length?data.runs.map(row=>`<tr><td><input type="checkbox" data-br-select="${esc(row.id)}" aria-label="选择 ${esc(strategySelectionName(row.strategyName))} ${esc(row.runId.slice(0,8))}" ${selected.has(row.id)?'checked':''}></td><td class="br-strategy">${esc(strategySelectionName(row.strategyName))}<small>${esc(row.strategyVersion)} · ${esc(row.runId.slice(0,8))}</small></td><td>${esc(row.engineLabel)}</td><td>${esc(row.start)}<br>至 ${esc(row.end)}</td><td>${row.observations}</td><td><button type="button" class="db-button" data-br-report="${esc(row.id)}">导出报告</button></td></tr>`).join(''):'<tr><td colspan="6" class="br-empty">当前筛选暂无成功回测记录。完成回测后会自动入库；未运行的年代没有收益记录。</td></tr>';
  f('pagination').textContent=total?`共${total}条，显示${offset+1}—${Math.min(offset+20,total)}条`:'当前筛选0条记录';
  f('previous').disabled=offset===0;f('next').disabled=offset+20>=total;
  updateSelection();
}
function renderOverview(data){
  f('count').textContent=number(data.runs);
  f('project-count').textContent=number(data.strategies.filter(s=>s.engine!=='short').reduce((n,s)=>n+s.runs,0));
  f('validation-count').textContent=number(data.strategies.filter(s=>s.engine==='short').reduce((n,s)=>n+s.runs,0));
  f('years').textContent=data.years.length?data.years.join('、'):'尚无记录';
  const previous=f('strategy').value,engine=f('engine').value;
  strategyPool=(data.strategyPool||[]).filter(s=>engine==='all'||engine==='short'&&s.category==='validation'||engine!=='short'&&engine!=='all'&&s.category==='project');
  const strategies=new Map(strategyPool.map(s=>[s.id,s.displayName]));
  f('strategy').innerHTML='<option value="">全部策略</option>'+[...strategies].map(([id,name])=>`<option value="${esc(id)}">${esc(name)}</option>`).join('');
  if(strategies.has(previous))f('strategy').value=previous;
  renderPool();
  const sync=data.lastSync;
  f('sync-notice').textContent=sync?`最近同步：${new Date(sync.finishedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}；成功归档${sync.added+sync.existing}条，跳过未成功任务${sync.skipped}条。${sync.rejected?'有'+sync.rejected+'条报告未通过归档核验：'+sync.errors.map(e=>e.runId.slice(0,8)+' '+e.message).join('；'):''}`:'';
}
function renderPool(){
  const strategies=strategyPool.filter(s=>!f('strategy').value||s.id===f('strategy').value);
  f('pool-count').textContent=`${strategies.length}个策略`;
  f('strategy-pool').innerHTML=strategies.map(s=>`<label class="br-strategy-choice"><input type="checkbox" data-br-strategy-select="${esc(s.id)}" ${selectedStrategies.has(s.id)?'checked':''}><span><strong>${esc(s.displayName)}</strong><small>${s.runs?'已归档'+s.runs+'次成功回测':'待实际回测 · 暂无结果'}</small></span></label>`).join('')||'<p class="db-help">此类别暂无策略。</p>';
}
async function refresh(){
  if(!root)return;const token=++revision;loading=true;
  try{
    const overview=await request();if(token!==revision)return;renderOverview(overview);
    const params=new URLSearchParams({engine:f('engine').value,strategyId:f('strategy').value,limit:'20',offset:String(offset)});
    if(f('start-year').value)params.set('startYear',f('start-year').value);
    if(f('end-year').value)params.set('endYear',f('end-year').value);
    const referenceParams=new URLSearchParams(params);referenceParams.delete('strategyId');referenceParams.set('limit','100');referenceParams.set('offset','0');
    const [data,references]=await Promise.all([request('/runs?'+params),request('/runs?'+referenceParams)]);if(token!==revision)return;renderRuns(data,references.runs);
    message(`结果库已连接。策略池已列出${strategyPool.length}个策略，当前筛选有${data.total}条成功回测记录。`);
  }catch(e){if(token===revision)message('结果库读取失败：'+e.message);}
  finally{if(token===revision)loading=false;}
}
window.addEventListener(STRATEGY_POOL_UPDATED, () => refresh());
function download(content,type,name){
  const url=URL.createObjectURL(new Blob([content],{type})),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function showDetail(id){
  try{
    const data=await request('/runs/'+encodeURIComponent(id)),definitions=(await request()).metrics;
    f('detail-body').innerHTML=`<p class="db-help">${esc(data.strategyName)} · ${esc(data.engineLabel)}<br>运行ID：${esc(data.runId)}<br>实际区间：${esc(data.start)}—${esc(data.end)}；${data.observations}个交易日；初始资金${number(data.initialCash)} ${esc(data.currency)}<br>股票池：${esc(data.universeId)}；基准：${esc(data.benchmarkId)}（${esc(data.benchmarkType)}）<br>策略版本：${esc(data.strategyVersion)}；变体：${esc(data.variant)}</p><div class="br-metrics">${definitions.map(def=>`<div><span>${esc(def.label)}</span><strong>${esc(format(def,data.metrics[def.id]))}</strong><small>${esc(data.metricAvailability[def.id]?.reason||def.formula)}</small></div>`).join('')}</div><p class="db-help">交易现金费用：${number(data.fees.accountingFees)}元；滑点影响：${number(data.fees.slippageImpact)}元（已进入成交价，不重复扣费）。${esc(data.provenance.boundary||'')}</p><p class="db-help">${esc(data.provenance.executionModel||'')}</p><details><summary>参数、版本与追溯信息</summary><pre>${esc(JSON.stringify({config:data.config,snapshotId:data.snapshotId,configHash:data.configHash,reportHash:data.reportHash,provenance:data.provenance,checks:data.checks,artifactDir:data.artifactDir},null,2))}</pre></details>`;
    f('detail').showModal();
  }catch(e){message('归档详情读取失败：'+e.message);}
}
function renderComparison(data){
  comparison=data;f('comparison').hidden=false;f('export').disabled=!data.rows.length;
  f('warnings').innerHTML=data.warnings.map(text=>`<li>${esc(text)}</li>`).join('');
  f('unavailable').innerHTML=(data.unavailable||[]).map(s=>`<li><strong>${esc(s.displayName)}</strong>：${esc(s.reason)}</li>`).join('');
  f('comparison-rows').innerHTML=data.rows.length?data.rows.map(row=>`<tr><td>${esc(row.period)}<small>${row.partial?'部分区间':'实际已存区间'}</small></td><td class="br-strategy">${esc(row.strategyName)}<small>${esc(row.engineLabel)} · ${esc(row.runId.slice(0,8))}</small><button type="button" class="db-button" data-br-detail="${esc(row.id)}">查看21项指标</button></td><td>${esc(universeLabel(row.universeId))}</td><td>${esc(benchmarkLabel(row.benchmarkId))}<small>${esc(row.benchmarkId)} · ${row.benchmarkType==='price'?'价格指数':esc(row.benchmarkType)}</small></td><td>${esc(row.start)}<br>至 ${esc(row.end)}</td><td>${row.observations}</td>${metricIds.map(id=>cell(row,id)).join('')}</tr>`).join(''):'<tr><td colspan="15" class="br-empty">所选策略或区间没有已保存净值，未生成收益或填充零值。</td></tr>';
  const reference=data.reference?`参照回测：${data.reference.requestedStart}—${data.reference.requestedEnd}；实际交易区间${data.reference.start}—${data.reference.end}，${data.reference.observations}个交易日。`:'';
  f('comparison-note').textContent=[reference,data.selectionNote,data.note].filter(Boolean).join(' ');
  comparisonCharts?.setComparison(data);
}

if(root){
  const chartHost=document.createElement('section');chartHost.dataset.br='comparison-charts';f('unavailable').after(chartHost);
  comparisonCharts=mountComparisonCharts({container:chartHost});
  f('filters').addEventListener('submit',event=>{event.preventDefault();if(!f('filters').reportValidity())return;offset=0;preferredReference=null;refresh();});
  f('engine').addEventListener('change',()=>{f('strategy').value='';offset=0;preferredReference=null;selected.clear();selectedStrategies.clear();invalidateComparison();refresh();});
  f('strategy').addEventListener('change',()=>{offset=0;refresh();});
  f('previous').addEventListener('click',()=>{if(offset>0){offset-=20;refresh();}});
  f('next').addEventListener('click',()=>{if(offset+20<total){offset+=20;refresh();}});
  f('sync').addEventListener('click',async()=>{f('sync').disabled=true;message('正在核验已有成功报告并同步入库…');try{await request('/sync',{});await refresh();}catch(e){message('同步失败：'+e.message);}finally{f('sync').disabled=false;}});
  f('runs').addEventListener('change',event=>{const box=event.target.closest('[data-br-select]');if(!box)return;if(box.checked){if(selectionCount()>=10){box.checked=false;message('一次最多选择10个策略或历史运行。');return;}selected.add(box.dataset.brSelect);}else selected.delete(box.dataset.brSelect);invalidateComparison();updateSelection();});
  f('strategy-pool').addEventListener('change',event=>{const box=event.target.closest('[data-br-strategy-select]');if(!box)return;if(box.checked){if(selectionCount()>=10){box.checked=false;message('一次最多选择10个策略或历史运行。');return;}selectedStrategies.add(box.dataset.brStrategySelect);}else selectedStrategies.delete(box.dataset.brStrategySelect);invalidateComparison();updateSelection();});
  root.addEventListener('click',async event=>{
    const detail=event.target.closest('[data-br-detail]'),report=event.target.closest('[data-br-report]');
    if(detail)await showDetail(detail.dataset.brDetail);
    if(report)try{const data=await request('/runs/'+encodeURIComponent(report.dataset.brReport)+'/report');download(JSON.stringify(data,null,2),'application/json',`m-quant-result-${data.runId}.json`);}catch(e){message('报告导出失败：'+e.message);}
  });
  f('close-detail').addEventListener('click',()=>f('detail').close());
  f('clear').addEventListener('click',()=>{selected.clear();selectedStrategies.clear();root.querySelectorAll('[data-br-select],[data-br-strategy-select]').forEach(box=>box.checked=false);invalidateComparison();updateSelection();});
  function updateMode(){const group=f('group').value;f('custom-start-label').hidden=group!=='custom';f('custom-end-label').hidden=group!=='custom';f('reference-label').hidden=group!=='same_period';}
  f('group').addEventListener('change',()=>{updateMode();invalidateComparison();});
  f('reference').addEventListener('change',()=>{preferredReference=null;invalidateComparison();});
  for(const id of ['custom-start','custom-end'])f(id).addEventListener('input',invalidateComparison);
  f('compare').addEventListener('click',async()=>{
    const input={ids:[...selected],strategyIds:[...selectedStrategies],engine:f('engine').value,groupBy:f('group').value,startYear:f('start-year').value,endYear:f('end-year').value};
    if(input.groupBy==='same_period'){input.referenceId=f('reference').value;if(!input.referenceId){message('请先保存一次实际回测，并选择它作为同区间对比的参照。');return;}}
    if(input.groupBy==='custom'){input.start=f('custom-start').value;input.end=f('custom-end').value;if(!input.start||!input.end||input.start>input.end){message('请填写有效的自定义开始和结束日期。');return;}}
    invalidateComparison();const token=comparisonRevision;f('compare').disabled=true;
    try{const data=await request('/compare',input);if(token!==comparisonRevision)return;renderComparison(data);message(`已生成${data.rows.length}条分期记录${data.unavailable?.length?'；另有'+data.unavailable.length+'个策略暂无可比较结果':''}。`);}
    catch(e){if(token===comparisonRevision)message('对比失败：'+e.message);}finally{updateSelection();}
  });
  f('export').addEventListener('click',()=>{
    if(!comparison)return;const definitions=comparison.metrics;
    const headers=['运行ID','类别','策略ID','策略名称','策略版本','策略变体','股票池','基准','基准收益口径','分组','实际开始日期','实际结束日期','净值基点日期','交易日数','是否部分区间','初始资金','币种','数据快照','参数哈希','可比口径哈希','报告哈希',...definitions.flatMap(d=>[d.label+'（比例或原值）',d.label+'不可用原因']),'对比提示'];
    const warnings=[...comparison.warnings,...(comparison.unavailable||[]).map(s=>s.displayName+'：'+s.reason)].join('；');
    const rows=comparison.rows.map(row=>[row.runId,row.engineLabel,row.strategyId,row.strategyName,row.strategyVersion,row.variant,row.universeId,row.benchmarkId,row.benchmarkType,row.period,row.start,row.end,row.baseDate,row.observations,row.partial?'是':'否',row.initialCash,row.currency,row.snapshotId,row.configHash,row.comparisonKey,row.reportHash,...definitions.flatMap(d=>[row.metrics[d.id]&&typeof row.metrics[d.id]==='object'?JSON.stringify(row.metrics[d.id]):row.metrics[d.id],row.metricAvailability[d.id]?.reason||'']),warnings]);
    download(csvText([headers,...rows]),'text/csv;charset=utf-8','m-quant-backtest-comparison.csv');
  });
  document.addEventListener('backtest-results-updated',()=>{invalidateComparison();refresh();});
  document.addEventListener('backtest-compare-reference',async event=>{
    const record=event.detail?.record;if(!record?.id)return;
    preferredReference=record;f('engine').value=record.engine==='short'?'short':'project';f('strategy').value='';f('start-year').value='';f('end-year').value='';offset=0;
    selected=new Set([record.id]);selectedStrategies.clear();f('group').value='same_period';updateMode();invalidateComparison();await refresh();
    f('reference').value=record.id;updateSelection();root.scrollIntoView({behavior:'smooth',block:'start'});
    message(`已锁定${record.requestedStart}—${record.requestedEnd}的已保存回测，请勾选其他策略后进行同区间对比。`);
  });
  document.addEventListener('click',event=>{if(event.target.closest('[data-view-target="data-backtest"]')&&!loading)refresh();});
  updateMode();refresh();
}
