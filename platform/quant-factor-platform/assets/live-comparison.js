import {bindFractionalPolicy,describeFractionalAllocation} from './fractional-shares.js';
import {STRATEGY_POOL_UPDATED} from './strategy-pool-events.js';
import {strategySelectionName,benchmarkLabel,universeLabel} from './strategy-labels.js';
import {mountComparisonCharts} from './comparison-charts.js?v=20261201-bars';
import {comparisonEligibility} from './live-comparison-selection.js?v=20261207-runtime-exceptions';
import {backtestProgressText} from './backtest-task-client.js?v=20261212-shared-validation';

const root=document.querySelector('#backtest-database-panel');
const f=id=>root?.querySelector(`[data-br="${id}"]`);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const number=value=>Number.isFinite(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:2}):'--';
const percent=value=>Number.isFinite(value)?(value*100).toFixed(2)+'%':'--';
const metricIds=['strategy_return','benchmark_return','excess_return','strategy_annual_return','max_drawdown','sharpe','sortino','strategy_volatility','trade_win_rate'];
let offset=0,total=0,revision=0,comparisonRevision=0,selectedStrategies=new Set(),strategyPool=[],comparison=null,loading=false,activeId=null,busy=false,submitting=false,initialized=false;
let comparisonCharts=null;
let renderedErrors='';

async function request(route='',body,prefix='/strategy-backtest-api/database'){
  const response=await fetch(prefix+route,body===undefined?{cache:'no-store'}:{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await response.json();if(!response.ok)throw Error(result.error||'请求失败');return result;
}
const live=(route='',body)=>request(route,body,'/strategy-backtest-api/live-comparisons');
const period=()=>({start:f('live-start').value,end:f('live-end').value});
const fractional=root?bindFractionalPolicy(f('live-fractional'),f('fractional-note'),period):null;
function message(text){f('message').textContent=text;}
function updateSelection(){
  const count=selectedStrategies.size;f('selected').textContent=`已选${count}条策略`;
  f('compare').disabled=submitting||!count;f('compare').textContent=busy?'重新对比（中断旧任务）':'实时回测对比';f('clear').disabled=busy||!count;f('cancel-live').disabled=!busy;
  for(const input of root.querySelectorAll('[data-br="live-controls"] input,[data-br="live-controls"] select,[data-br="select-all"]'))input.disabled=busy;
}
function invalidateComparison(){
  comparisonRevision++;comparison=null;busy=false;submitting=false;comparisonCharts?.clear();f('comparison').hidden=true;
  renderedErrors='';f('unavailable').replaceChildren();f('warnings').replaceChildren();f('comparison-rows').replaceChildren();f('comparison-note').textContent='';
  f('detail-body').replaceChildren();if(f('detail').open)f('detail').close();
  if(activeId){const id=activeId;activeId=null;live('/'+id+'/cancel',{}).catch(()=>{});}
}
function renderRuntimeErrors(rows){
  const markup=rows.map(row=>{
    const exception=row.exception||{},code=exception.code||row.code||row.status||'LIVE_EXECUTION_FAILED',name=exception.name||'Error',message=exception.message||row.reason||row.error||'Unknown error';
    return `<li data-br-runtime-error="${esc(row.strategyId||row.id)}"><strong>${esc(row.displayName||row.name)}</strong><pre class="br-runtime-error"><code>${esc(name+' ['+code+']: '+message)}</code></pre>${exception.stack?`<details><summary>Traceback</summary><pre class="br-runtime-stack"><code>${esc(exception.stack)}</code></pre></details>`:''}</li>`;
  }).join('');
  if(markup!==renderedErrors){renderedErrors=markup;f('unavailable').innerHTML=markup;}
}
function renderPool(){
  for(const id of selectedStrategies)if(!strategyPool.some(row=>row.id===id&&comparisonEligibility(row,period()).enabled))selectedStrategies.delete(id);
  const enabled=strategyPool.filter(row=>comparisonEligibility(row,period()).enabled).length;
  f('pool-count').textContent=`${strategyPool.length}条策略 · ${enabled}条可选，运行时检查`;
  f('strategy-pool').innerHTML=strategyPool.map(strategy=>{
    const status=comparisonEligibility(strategy,period());
    return `<label class="br-strategy-choice" title="${esc(status.reason)}"><input type="checkbox" data-br-strategy-select="${esc(strategy.id)}" aria-label="选择 ${esc(strategy.displayName)}" ${selectedStrategies.has(strategy.id)?'checked':''} ${busy?'disabled':''}><span><strong>${esc(strategy.displayName)}</strong><small>${esc(status.reason)}</small></span></label>`;
  }).join('')||'<p class="db-help">尚未读取到项目策略池。</p>';
  updateSelection();
}
function renderOverview(data){
  f('count').textContent=number(data.runs);f('project-count').textContent=number(data.strategies.filter(s=>s.engine!=='short').reduce((n,s)=>n+s.runs,0));
  f('validation-count').textContent=number(data.strategies.filter(s=>s.engine==='short').reduce((n,s)=>n+s.runs,0));f('years').textContent=data.years.length?data.years.join('、'):'尚无记录';
  const previous=f('strategy').value,strategies=new Map((data.strategyPool||[]).map(s=>[s.id,s.displayName]));
  f('strategy').innerHTML='<option value="">全部策略</option>'+[...strategies].map(([id,name])=>`<option value="${esc(id)}">${esc(name)}</option>`).join('');
  if(strategies.has(previous))f('strategy').value=previous;
  f('sync-notice').textContent='这里保留已有归档供查询；实时对比不会读取归档收益或新增归档。';
}
function renderRuns(data){
  total=data.total;
  f('runs').innerHTML=data.runs.length?data.runs.map(row=>`<tr><td>${esc(strategySelectionName(row.strategyName))}<small>${esc(row.runId.slice(0,8))}</small><small>${esc(describeFractionalAllocation(row.fractionalAllocation))}</small></td><td>${esc(row.engineLabel)}</td><td>${esc(row.start)}<br>至 ${esc(row.end)}</td><td>${row.observations}</td><td><button type="button" class="db-button" data-br-report="${esc(row.id)}">导出历史报告</button></td></tr>`).join(''):'<tr><td colspan="5" class="br-empty">当前筛选暂无历史记录；不影响实时对比。</td></tr>';
  f('pagination').textContent=total?`共${total}条，显示${offset+1}—${Math.min(offset+20,total)}条`:'当前筛选0条记录';
  f('previous').disabled=offset===0;f('next').disabled=offset+20>=total;
}
async function refreshHistory(){
  const overview=await request();renderOverview(overview);
  const params=new URLSearchParams({engine:f('engine').value,strategyId:f('strategy').value,limit:'20',offset:String(offset)});
  if(f('start-year').value)params.set('startYear',f('start-year').value);if(f('end-year').value)params.set('endYear',f('end-year').value);
  renderRuns(await request('/runs?'+params));
}
async function refresh(){
  if(!root)return;const token=++revision;loading=true;
  try{
    const spec=await live('/spec');if(token!==revision)return;strategyPool=spec.strategies||[];
    if(!f('live-start').value||!f('live-end').value){const range=spec.defaultRange||strategyPool.find(row=>row.canRunBacktest)?.availableRange;if(range){f('live-start').value=range.start;f('live-end').value=range.end;fractional.refresh();}}
    if(!initialized){selectedStrategies=new Set(strategyPool.filter(row=>comparisonEligibility(row,period()).enabled).map(row=>row.id));initialized=true;}
    renderPool();message(`已连接完整策略池；${strategyPool.length}条均可直接运行。失败项当场显示错误代码和Traceback，其余继续计算；结果和错误不保存。`);
  }catch(error){if(token===revision)message('实时策略池读取失败：'+error.message);}
  finally{if(token===revision)loading=false;}
  try{await refreshHistory();}catch(error){f('sync-notice').textContent='历史记录读取失败：'+error.message+'；实时对比仍可使用。';}
}
function cell(row,id){return `<td title="${esc(row.metricAvailability?.[id]?.reason||'')}">${esc(['sharpe','sortino'].includes(id)?number(row.metrics[id]):percent(row.metrics[id]))}</td>`;}
function renderComparison(data){
  comparison=data;f('comparison').hidden=false;
  f('warnings').innerHTML=data.warnings.map(text=>`<li>${esc(text)}</li>`).join('');
  renderRuntimeErrors(data.unavailable||[]);
  f('comparison-rows').innerHTML=data.rows.length?data.rows.map(row=>`<tr><td>${esc(row.period)}<small>${row.partial?'部分区间':'本次重算'}</small></td><td class="br-strategy">${esc(row.strategyName)}<small>${esc(row.runId.slice(0,8))} · ${row.evidence.fills}笔成交</small><small>${esc(describeFractionalAllocation(row.fractionalAllocation))}</small><button type="button" class="db-button" data-br-live-detail="${esc(row.id)}">查看本次指标</button></td><td>${esc(universeLabel(row.universeId))}</td><td>${esc(benchmarkLabel(row.benchmarkId))}</td><td>${esc(row.start)}<br>至 ${esc(row.end)}</td><td>${row.observations}</td>${metricIds.map(id=>cell(row,id)).join('')}</tr>`).join(''):'<tr><td colspan="15" class="br-empty">本次没有成功执行的策略，未生成或补填收益。</td></tr>';
  f('comparison-note').textContent=`本次计算：${new Date(data.computedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}。${data.selectionNote} ${data.note}`;
  comparisonCharts?.setComparison(data);
}
function showLiveDetail(id){
  const row=comparison?.rows.find(row=>row.id===id);if(!row)return;
  f('detail-body').innerHTML=`<p>${esc(row.strategyName)} · 本次重新执行<br>运行ID：${esc(row.runId)}<br>交易日期：${esc(row.start)}—${esc(row.end)}；${row.observations}日<br>初始资金：${number(row.initialCash)}元；信号${row.evidence.signals}次；成交${row.evidence.fills}笔<br>数据快照：${esc(row.snapshotId)}<br>首次信号${esc(row.evidence.firstSignal||'无')}；首次成交${esc(row.evidence.firstFill||'无')}<br>${esc(describeFractionalAllocation(row.fractionalAllocation))}<br>开始计算：${esc(row.evidence.createdAt)}；完成：${esc(row.evidence.finishedAt)}</p><div class="br-metrics">${comparison.metrics.map(definition=>{const value=row.metrics[definition.id];return `<div><span>${esc(definition.label)}</span><strong>${value===null?'--':definition.unit==='percent'?percent(value):typeof value==='object'?esc(value.start+'—'+value.end):number(value)}</strong><small>${esc(row.metricAvailability[definition.id]?.reason||definition.formula)}</small></div>`;}).join('')}</div><p>本次结果仅保留在页面内存，不写入历史结果库。</p><pre>${esc(JSON.stringify({config:row.config,checks:row.evidence.checks,fractionalAllocation:row.fractionalAllocation,provenance:row.provenance},null,2))}</pre>`;
  f('detail').showModal();
}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function runComparison(){
  if(submitting||!selectedStrategies.size)return;
  const input={strategyIds:[...selectedStrategies],...period(),initialCash:f('live-capital').valueAsNumber,groupBy:f('group').value,fractionalSharePolicy:f('live-fractional').value};
  if(!input.start||!input.end||input.start>input.end||!Number.isFinite(input.initialCash)||input.initialCash<10000||input.initialCash>100000000){message('请填写有效日期和1万至1亿元的初始资金。');return;}
  invalidateComparison();const token=comparisonRevision;busy=true;submitting=true;renderPool();message('正在中断旧回测，等待退出后重新执行全部所选策略…');
  let ownId=null;
  try{
    const created=await live('',input);ownId=created.id;
    if(token!==comparisonRevision){await live('/'+ownId+'/cancel',{});return;}activeId=ownId;submitting=false;renderPool();
    for(;;){
      const job=await live('/'+ownId);if(token!==comparisonRevision)return;
      const running=job.progress.strategies.filter(row=>row.status==='running').map(row=>row.name+(['verifying_snapshot','waiting_for_validation','loading_verified_data','auditing'].includes(row.progress?.phase)?' '+backtestProgressText({progress:row.progress}):row.progress?.phase==='loading_inputs'?' 正在读取本次输入':row.progress?.total?` ${row.progress.processed}/${row.progress.total}日`:''));
      const failed=job.progress.strategies.filter(row=>row.status==='failed');
      if(failed.length){f('comparison').hidden=false;renderRuntimeErrors(failed);f('comparison-note').textContent='本次计算中：错误来自当前实际执行，其余策略继续运行。';}
      message(`本次计算 ${job.progress.processed}/${job.progress.total}条完成${running.length?'；'+running.join('；'):''}${failed.length?'；'+failed.length+'条报错，见下方错误代码':''}。结果仅在当前页面展示。`);
      if(job.status==='succeeded'){const result=await live('/'+ownId+'/result');if(token!==comparisonRevision)return;activeId=null;renderComparison(result);message(`本次已重新执行${result.rows.length?new Set(result.rows.map(row=>row.strategyId)).size:0}条策略${result.unavailable.length?'；'+result.unavailable.length+'条失败，具体错误见下方':''}。结果未保存。`);break;}
      if(job.status==='cancelled'){activeId=null;message(job.error||'本次对比已中断');break;}
      if(job.status==='failed')throw Error(job.error||'本次计算失败');
      await delay(600);
    }
  }catch(error){if(token===comparisonRevision)message('本次对比未完成：'+error.message);}
  finally{if(ownId&&activeId===ownId){activeId=null;live('/'+ownId+'/cancel',{}).catch(()=>{});}if(token===comparisonRevision){busy=false;submitting=false;renderPool();}}
}
if(root){
  const host=document.createElement('section');host.dataset.br='comparison-charts';f('unavailable').after(host);comparisonCharts=mountComparisonCharts({container:host});
  f('filters').addEventListener('submit',async event=>{event.preventDefault();if(!f('filters').reportValidity())return;offset=0;try{await refreshHistory();}catch(error){message(error.message);}});
  for(const id of ['engine','strategy'])f(id).addEventListener('change',async()=>{offset=0;try{await refreshHistory();}catch(error){message(error.message);}});
  f('previous').addEventListener('click',()=>{offset=Math.max(0,offset-20);refreshHistory().catch(error=>message(error.message));});f('next').addEventListener('click',()=>{if(offset+20<total){offset+=20;refreshHistory().catch(error=>message(error.message));}});
  f('sync').addEventListener('click',async()=>{f('sync').disabled=true;try{await request('/sync',{});await refreshHistory();}catch(error){message(error.message);}finally{f('sync').disabled=false;}});
  f('strategy-pool').addEventListener('change',event=>{const box=event.target.closest('[data-br-strategy-select]');if(!box)return;const strategy=strategyPool.find(row=>row.id===box.dataset.brStrategySelect);if(busy||!strategy||!comparisonEligibility(strategy,period()).enabled){box.checked=false;return;}if(box.checked)selectedStrategies.add(strategy.id);else selectedStrategies.delete(strategy.id);invalidateComparison();updateSelection();});
  f('select-all').addEventListener('click',()=>{selectedStrategies=new Set(strategyPool.filter(row=>comparisonEligibility(row,period()).enabled).map(row=>row.id));invalidateComparison();renderPool();});
  f('clear').addEventListener('click',()=>{selectedStrategies.clear();invalidateComparison();renderPool();});
  for(const id of ['live-start','live-end','live-capital','group','live-fractional'])f(id).addEventListener('input',()=>{if(id==='live-start'||id==='live-end')fractional.refresh();invalidateComparison();renderPool();});
  f('compare').addEventListener('click',runComparison);
  f('cancel-live').addEventListener('click',()=>{invalidateComparison();message('已取消本次对比，临时计算和结果已释放。');});
  root.addEventListener('click',async event=>{
    const detail=event.target.closest('[data-br-live-detail]'),report=event.target.closest('[data-br-report]');if(detail)showLiveDetail(detail.dataset.brLiveDetail);
    if(report)try{const data=await request('/runs/'+encodeURIComponent(report.dataset.brReport)+'/report'),url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download=`m-quant-history-${data.runId}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(error){message(error.message);}
  });
  f('close-detail').addEventListener('click',()=>f('detail').close());
  document.addEventListener('backtest-results-updated',()=>refreshHistory().catch(()=>{}));
  window.addEventListener(STRATEGY_POOL_UPDATED,()=>{invalidateComparison();refresh();});
  document.addEventListener('backtest-compare-reference',async event=>{const record=event.detail?.record;if(!record)return;invalidateComparison();f('live-start').value=record.requestedStart;f('live-end').value=record.requestedEnd;fractional.load(record.config?.corporateActions?.fractionalSharePolicy??record.fractionalAllocation?.policy);f('live-capital').value=record.initialCash;await refresh();selectedStrategies=new Set(strategyPool.filter(row=>comparisonEligibility(row,period()).enabled).map(row=>row.id));renderPool();root.scrollIntoView({behavior:'smooth',block:'start'});message('已载入日期和资金；点击实时回测对比后会重新计算所选策略。');});
  document.addEventListener('click',event=>{if(event.target.closest('[data-view-target="data-backtest"]')&&!loading&&!busy)refresh();});
  window.addEventListener('pagehide',()=>{if(activeId)navigator.sendBeacon('/strategy-backtest-api/live-comparisons/'+activeId+'/cancel',new Blob(['{}'],{type:'application/json'}));});
  refresh();
}
