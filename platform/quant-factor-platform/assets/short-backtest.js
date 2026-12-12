import {createChartSvg,csvText} from './data-backtest-io.js';
import {mountShortChartPlayback} from './short-chart-playback.js?v=20261212-daily-state';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=value=>Number(value).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const percent=value=>Number.isFinite(value)?(value*100).toFixed(2)+'%':'--';
const chinaTime=value=>new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
export function mountShortBacktest(){
  const root=document.querySelector('#short-backtest-panel');if(!root)return;
  const field=name=>root.querySelector(`[data-sb="${name}"]`);
  const playback=mountShortChartPlayback({container:field('chart'),controls:field('playback')});
  let spec=null,report=null,activeId=null,timer=null,loaded=false,revision=0,mode='return',submitting=false;
  const labels={queued:'排队',running:'运行中',succeeded:'已完成',failed:'失败',cancelled:'已取消',cancelling:'正在取消',interrupted:'运行中断'};
  async function api(path,options={}){const response=await fetch('/strategy-backtest-api/short/'+path,{...options,headers:{'Content-Type':'application/json',...options.headers}});const data=await response.json();if(!response.ok)throw Error(data.error||'请求失败');return data;}
  const message=text=>{field('message').textContent=text;};
  const saving=mountBacktestResultSave({button:field('save-result'),compareButton:field('compare-result'),status:field('save-status'),engine:'short'});
  function clear(){report=null;saving.reset();playback.clear();field('results').hidden=true;for(const id of ['json','csv','svg'])field(id).disabled=true;for(const id of ['strategy_return','benchmark_return','excess_return','max_drawdown'])field(id).textContent='--';for(const id of ['meta','account','checks','evidence','trades','orders','daily','positions','metrics','logs'])field(id).replaceChildren();}
  function preview(job){
    if(job.runId!==activeId||!['queued','running','cancelling'].includes(job.status)||!job.preview)return;
    if(!playback.setPreview(job.preview,mode))return;
    field('results').hidden=false;field('meta').textContent=`运行中 · 已生成${job.preview.observations}/${job.preview.total}个交易日 · 计算至${job.preview.asOf}`;
    field('checks').textContent='当前为逐日阶段状态，正式指标、完整账户核验和导出将在成功完成后开放。';
  }
  function inputs(){return {start:field('start').value,end:field('end').value,initialCash:field('capital').valueAsNumber};}
  function setInputs(c){field('start').value=c.start;field('end').value=c.end;field('capital').value=c.initialCash;}

  function table(headers,rows){return `<table><thead><tr>${headers.map(x=>`<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(x=>`<td>${esc(x)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;}
  function render(result){
    report=result;saving.setReport(result);field('results').hidden=false;
    for(const id of ['strategy_return','benchmark_return','excess_return','max_drawdown'])field(id).textContent=percent(result.metrics[id]);
    field('meta').textContent=`${result.actualRange.start}—${result.actualRange.end} · ${result.observations}个交易日 · ${result.fills.length}笔成交 · 运行ID ${result.runId}`;
    field('account').textContent=`期末资产 ¥${money(result.finalAccount.equity)} · 现金 ¥${money(result.finalAccount.cash)} · 持仓市值 ¥${money(result.finalAccount.marketValue)} · 现金费用 ¥${money(result.fees.accountingFees)}（佣金${money(result.fees.commission)} / 印花税${money(result.fees.stampDuty)} / 过户费${money(result.fees.transferFee)}）；滑点已进入成交价，影响金额 ¥${money(result.fees.slippageImpact)}。`;
    field('checks').textContent=`账户核验：${Object.entries(result.checks).filter(([,v])=>v===true).map(([k])=>({cashLedger:'现金流水',portfolioValuation:'持仓估值',realizedAndOpenPnl:'盈亏对账',nonnegativeCash:'现金非负',allSignalsBeforeFills:'信号早于成交'}[k]||k)).join('、')}均通过。期末持仓按市值保留，未假设全部卖出。`;
    field('trades').innerHTML=table(['成交日','证券','方向','数量','开盘价','模拟成交价','佣金','印花税','过户费','成交后现金'],result.fills.map(f=>[f.date,f.code+' '+f.name,f.side==='buy'?'买入':'卖出',f.quantity,money(f.open),money(f.price),money(f.commission),money(f.stampDuty),money(f.transferFee),money(f.cashAfter)]));
    field('orders').innerHTML=table(['信号日','证券','方向','委托量','成交量','余量','状态','原因'],result.orders.map(o=>[o.signalDate,o.code,o.side==='buy'?'买入':'卖出',o.quantity,o.filledQuantity,o.remaining,({filled:'全部成交',partial:'部分成交',submitted:'已提交',cancelled:'已取消',expired:'到期未成交'})[o.status]||o.status,o.reason]));
    field('daily').innerHTML=table(['日期','策略净值','基准净值','现金','持仓市值','总资产','对账差额'],result.daily.map(d=>[d.date,d.nav.toFixed(6),d.benchmarkNav.toFixed(6),money(d.cash),money(d.marketValue),money(d.equity),money(d.balanceVariance)]));
    field('positions').innerHTML=table(['期末证券','数量','收盘价','持仓成本','市值'],result.openPositions.map(p=>[p.code+' '+p.name,p.quantity,money(p.price),money(p.cost),money(p.marketValue)]));
    field('metrics').innerHTML=table(['指标','数值','状态 / 不可用原因'],(spec.metricDefinitions||[]).map(m=>{const v=result.metrics[m.id];return [m.label,v===null?'--':m.unit==='percent'?percent(v):typeof v==='object'?`${v.start}—${v.end}`:Number.isInteger(v)?v:Number(v).toFixed(4),result.metricAvailability[m.id].reason||'已计算'];}));
    field('logs').innerHTML=result.events.map(e=>`<p><time>${esc(e.date)}</time> <strong>${esc(({signal:'信号',order:'委托',cancel:'撤单',fill:'成交',unfilled:'未成交',valuation:'估值',expired:'到期'})[e.type]||e.type)}</strong> ${esc(e.message)}</p>`).join('');
    field('evidence').textContent=`数据快照 SHA-256：${result.provenance.snapshotId}；数据来源 BaoStock；策略${result.strategy.id} / 引擎${result.engineVersion}；公司行动：${result.dataAudit.corporateActions}。`;
    playback.setReport(result,mode);for(const id of ['json','csv','svg'])field(id).disabled=false;
  }
  async function refreshHistory(){const data=await api('runs');field('history').innerHTML='<option value="">选择本次保存的运行</option>'+data.runs.map(r=>`<option value="${esc(r.runId)}">${esc(chinaTime(r.createdAt))} 北京时间 · ${esc(labels[r.status]||r.status)} · ${esc(r.config.start)}—${esc(r.config.end)} · ¥${money(r.config.initialCash)}</option>`).join('');}
  function busy(value){field('run').disabled=submitting||!spec?.canRun;field('run').textContent=activeId?'运行新回测（中断旧任务）':'运行回测';field('cancel').disabled=submitting||!activeId;for(const id of ['start','end','capital'])field(id).disabled=submitting;field('history').disabled=submitting||value;}
  async function poll(id,token){
    try{
      const job=await api('runs/'+id);if(token!==revision)return;
      preview(job);
      message(`${labels[job.status]||job.status} · ${job.progress?.processed||0}/${job.progress?.total||0}个交易日${job.progress?.date?' · '+job.progress.date:''}${job.error?' · '+job.error:''}`);
      if(['queued','running','cancelling'].includes(job.status)){timer=setTimeout(()=>poll(id,token),500);return;}
      activeId=null;busy(false);await refreshHistory();
      if(job.status==='succeeded'){const result=await api('runs/'+id+'/result');if(token!==revision)return;render(result);document.dispatchEvent(new Event('backtest-results-updated'));message('本次策略逐日执行完成，账户、成交及净值已保存。'+result.strategy.boundary);}
      else clear();
    }catch(error){if(token!==revision)return;message('任务状态读取失败：'+error.message);busy(false);}
  }
  async function load(){
    if(loaded)return;loaded=true;
    try{
      spec=await api('spec');setInputs(spec.defaults);busy(false);
      message(spec.canRun?'真实数据快照及短区间检查已通过，可以运行。':'暂不能运行：'+spec.error);
      await refreshHistory();
      if(spec.activeRunId){activeId=spec.activeRunId;const job=await api('runs/'+activeId);setInputs(job.config);busy(true);poll(activeId,++revision);}
      else {const last=spec.recentRuns.find(r=>r.status==='succeeded');if(last){setInputs(last.config);render(await api('runs/'+last.runId+'/result'));field('history').value=last.runId;message('已恢复保存的完整回测结果；点击运行将重新执行策略并生成新运行ID。');}}
    }catch(error){loaded=false;message('短区间回测加载失败：'+error.message);}
  }
  field('form').addEventListener('submit',async event=>{
    event.preventDefault();if(!field('form').reportValidity())return;
    if(submitting)return;const config=inputs();clearTimeout(timer);clear();submitting=true;busy(true);const token=++revision;message('正在中断旧回测，等待退出后启动本次任务…');
    try{const job=await api('runs',{method:'POST',body:JSON.stringify(config)});if(token!==revision)return;activeId=job.runId;poll(job.runId,token);}catch(error){if(token===revision)message('运行未开始：'+error.message);}
    finally{if(token===revision){submitting=false;busy(!!activeId);}}
  });
  field('cancel').addEventListener('click',async()=>{const id=activeId;if(!id)return;try{await api('runs/'+id+'/cancel',{method:'POST',body:'{}'});if(activeId===id){activeId=null;clearTimeout(timer);clear();busy(false);message('本次回测已中断，计算资源已释放。');}}catch(error){message(error.message);}});
  for(const id of ['start','end','capital'])field(id).addEventListener('input',()=>{revision++;clear();message('参数已变更，请重新运行；旧结果未当作新结果展示。');});
  field('history').addEventListener('change',async()=>{const id=field('history').value;if(!id)return;const token=++revision;clear();try{const job=await api('runs/'+id);if(token!==revision)return;setInputs(job.config);if(job.status!=='succeeded'){message((labels[job.status]||job.status)+'：'+(job.error||'该任务没有成功结果'));return;}const result=await api('runs/'+id+'/result');if(token!==revision)return;render(result);message('正在查看已归档运行 '+id);}catch(error){if(token===revision)message(error.message);}});
  for(const type of ['return','drawdown'])field(type).addEventListener('click',()=>{mode=type;playback.setMode(mode);});
  function download(content,type,extension){if(!report)return;const url=URL.createObjectURL(new Blob([content],{type})),a=document.createElement('a');a.href=url;a.download=`m-quant-${report.runId}.${extension}`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  field('json').addEventListener('click',()=>report&&download(JSON.stringify(report,null,2),'application/json','json'));
  field('csv').addEventListener('click',()=>report&&download(csvText([['运行ID','信号日','成交日','证券','方向','股数','成交价','佣金','印花税','过户费','现金变动'],...report.fills.map(f=>[report.runId,f.signalDate,f.date,f.code,f.side,f.quantity,f.price,f.commission,f.stampDuty,f.transferFee,f.cashDelta])]),'text/csv;charset=utf-8','csv'));
  field('svg').addEventListener('click',()=>report&&download(createChartSvg(report,mode),'image/svg+xml','svg'));
  new MutationObserver(()=>{if(document.querySelector('#data-backtest-view')?.classList.contains('active'))load();}).observe(document.querySelector('#data-backtest-view'),{attributes:true,attributeFilter:['class']});
  if(document.querySelector('#data-backtest-view')?.classList.contains('active'))load();
  return {load};
}
import {mountBacktestResultSave} from './backtest-result-save.js';
