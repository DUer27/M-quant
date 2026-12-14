import {describeFractionalAllocation} from './fractional-shares.js';
import {createChartSvg,metricsCsv,csvText} from './data-backtest-io.js';
import {mountChartPlayback} from './chart-playback.js?v=20261212-daily-state';
import {mountBacktestResultSave} from './backtest-result-save.js?v=20261205-project-range';
import {waitForBacktest,backtestProgressText} from './backtest-task-client.js?v=20261212-three-year';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pct=value=>Number.isFinite(value)?(value*100).toFixed(2)+'%':'--';
const num=value=>Number.isFinite(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:2}):'--';
const clock=value=>new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
export function mountCoreBacktest({root,field,request,message,readForm,setForm,getState}){
  const playback=mountChartPlayback({container:field('chart'),autoPlay:false});
  const saving=mountBacktestResultSave({button:field('save-result'),compareButton:field('compare-result'),status:field('save-status'),engine:'core'});
  let report=null,selected=null,status=null,activeId=null,revision=0,chartMode='return',detailMode='year',loading=false,loaded=false,batchActive=false,batchCancelled=false,batchRevision=0,lastResultId=null,pollingRevision=null,loadingResult=false,submitting=false;
  const states={queued:'排队',running:'运行中',succeeded:'已完成',failed:'失败',cancelled:'已取消',cancelling:'正在取消',interrupted:'中断'};
  let batchId=null,observedBatchRunId=null;
  const resumeBatch=document.createElement('button');resumeBatch.type='button';resumeBatch.textContent='继续已保存的批量任务';resumeBatch.hidden=true;field('batch-status')?.after(resumeBatch);
  async function watchBatch(id,token){
    try{while(token===batchRevision){
      const batch=await request('batches/'+id);if(token!==batchRevision)return;
      const runningItems=batch.items.filter(item=>item.status==='running'),current=runningItems.find(item=>item.strategyId===selected?.id)||runningItems[0],done=batch.items.filter(item=>!['pending','dispatching','running'].includes(item.status));
      batchActive=['queued','running'].includes(batch.status);activeId=batchActive?current?.runId||null:null;busy();
      const output=field('batch-status');output.hidden=false;
      output.textContent=`并行批量任务 ${done.length}/${batch.items.length}，同时运行 ${runningItems.length} 条，并发上限 ${batch.concurrency||1}。${batchActive?'服务器继续运行，可关闭页面':batch.status==='paused'?'已暂停，队列已保存':batch.status==='succeeded'?'全部完成并归档':'已结束，含未成功项'}。`+batch.items.map(item=>`${item.name}：${item.status==='succeeded'?'已完成并归档':item.error?(item.errorCode?'['+item.errorCode+'] ':'')+item.error:states[item.status]||({'pending':'待运行','dispatching':'正在启动','archive_pending':'计算成功，结果数据库保存失败'})[item.status]||item.status}${item.status==='running'&&item.progress?' '+(item.progress.date||'')+' '+(item.progress.processed||0)+'/'+(item.progress.total||0):''}`).join('；');
      resumeBatch.hidden=batch.status!=='paused'&&!batch.items.some(item=>item.status==='archive_pending');
      if(current?.runId&&batchActive){const job=await request('runs/'+current.runId);if(token!==batchRevision)return;if(observedBatchRunId!==job.runId){observedBatchRunId=job.runId;invalidate();getState().paperInput?.observeReport({provenance:{inputDataSource:job.dataSource,snapshotId:job.snapshotId}});setForm(job.config);}field('run-status').textContent=states[job.status]||job.status;preview(job);message(backtestProgressText(job));}
      if(!batchActive){document.dispatchEvent(new Event('backtest-results-updated'));await history();if(token!==batchRevision)return;const last=batch.items.findLast(item=>item.status==='succeeded');if(last){setForm(last.config);await loadResult(last.runId,revision);}return;}
      await new Promise(resolve=>setTimeout(resolve,1000));
    }}catch(error){if(token===batchRevision){resumeBatch.hidden=false;resumeBatch.textContent='重新读取已保存的批量任务';message('批量状态读取失败，服务器队列仍保留：'+error.message,'error');}}
  }
  resumeBatch.addEventListener('click',async()=>{if(!batchId)return;try{const batch=await request('batches/'+batchId);if(batch.status==='paused'||batch.items.some(item=>item.status==='archive_pending'))await request('batches/'+batchId+'/resume',{method:'POST',body:'{}'});resumeBatch.textContent='继续已保存的批量任务';watchBatch(batchId,++batchRevision);}catch(error){message(error.message,'error');}});
  const logBody=document.createElement('div');logBody.className='db-execution-log';field('log-dialog').append(logBody);
  const retryResult=field('retry-result'),retryStatus=field('retry-status');
  const exports=['export-svg','export-png','export-metrics','export-report','export-trades'];
  const paperLink=document.createElement('a');paperLink.className='db-button';paperLink.textContent='用此配置创建日K模拟';paperLink.hidden=true;field('save-result').after(paperLink);
  function updatePaperLink(){const supported=report&&['core_volume_price_trend_v1','kline_assisted_confirmation'].includes(report.strategy.id);paperLink.hidden=!supported;paperLink.href=supported?'/paper/backtest/?reference='+encodeURIComponent(report.runId):'/paper/backtest/';}
  function busy(){const locked=submitting||loadingResult;getState().paperInput?.setLocked(locked||!!activeId||batchActive);field('run').disabled=locked||!selected?.id||getState().paperInput?.canRun(selected?.id)===false;field('run').textContent=batchActive?'运行所选策略（独立任务）':activeId?'运行新回测（中断旧任务）':'运行所选策略';const batch=field('run-all');if(batch)batch.disabled=locked||batchActive||!!activeId||!getState().catalog.some(strategy=>strategy.id&&getState().paperInput?.canRun(strategy.id)!==false);field('cancel').disabled=locked||!activeId&&!batchActive;field('cancel').textContent=batchActive?'取消全部并行任务':'取消任务';field('fields').disabled=locked||batchActive;field('history').disabled=locked||!!activeId||batchActive;}
  function invalidate(){revision++;report=null;updatePaperLink();lastResultId=null;if(retryResult)retryResult.hidden=true;if(retryStatus)retryStatus.hidden=true;saving.reset();playback.clear();field('execution-summary').hidden=true;exports.forEach(id=>{field(id).disabled=true;});root.querySelectorAll('#db-primary-metrics article>strong,#db-secondary-metrics article>strong').forEach(e=>e.textContent='--');field('chart').hidden=true;root.querySelector('.db-chart-empty').hidden=false;field('detail-table').hidden=true;field('detail-empty').hidden=false;field('actual-range').textContent='待运行';field('run-status').textContent='参数已变更';logBody.replaceChildren();root.querySelector('.db-log-empty').hidden=false;}
  function table(headers,rows){return `<table><thead><tr>${headers.map(v=>`<th>${esc(v)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(v=>`<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;}
  function draw({restart=false}={}){if(!report){playback.setMode(chartMode);return;}field('chart').hidden=false;root.querySelector('.db-chart-empty').hidden=true;if(restart)playback.setReport(report,chartMode);else playback.setMode(chartMode);}
  function clearPreview(){playback.clear();field('chart').hidden=true;root.querySelector('.db-chart-empty').hidden=false;field('execution-summary').hidden=true;}
  function preview(job){
    if(job.runId!==activeId||!['queued','running','cancelling'].includes(job.status)||!job.preview)return;
    if(!playback.setPreview(job.preview,chartMode))return;
    field('chart').hidden=false;root.querySelector('.db-chart-empty').hidden=true;
    field('actual-range').textContent=`${job.preview.series[1].date}—${job.preview.asOf}（已生成${job.preview.observations}/${job.preview.total}交易日）`;
    field('execution-summary').textContent='运行中逐日状态：每完成一个交易日追加当天的收益、回撤及账户状态；正式指标和导出将在成功完成后开放。';
    field('execution-summary').hidden=false;
  }
  function details(){
    if(!report)return;field('detail-empty').hidden=true;field('detail-table').hidden=false;
    field('detail-table').innerHTML=detailMode==='trades'?`<p class="db-help">成交共${report.counts?.fills??report.fills.length}笔，显示最近${report.fills.length}笔；导出成交CSV包含全部记录。</p>`+table(['成交日','证券','方向','数量','成交价','佣金','印花税','过户费','成交后现金'],report.fills.map(f=>[f.date,f.code+' '+f.name,f.side==='buy'?'买入':'卖出',f.quantity,num(f.price),num(f.commission),num(f.stampDuty),num(f.transferFee),num(f.cashAfter)])):
      table(['区间','观察日','策略收益','基准收益','相对净值超额'],report.periods[detailMode==='year'?'yearly':'monthly'].map(p=>[p.period,p.observations,pct(p.strategyReturn),pct(p.benchmarkReturn),pct(p.excessReturn)]));
  }
  function render(result){
    report=result;getState().paperInput?.observeReport(result);updatePaperLink();saving.setReport(result);const definitions=getState().spec.metrics;
    const values=['strategy_return','strategy_annual_return','excess_return','benchmark_return'];
    root.querySelectorAll('#db-primary-metrics article>strong').forEach((node,i)=>node.textContent=pct(result.metrics[values[i]]));
    root.querySelectorAll('#db-primary-metrics article>small')[1].textContent=`${result.observations}日公式外推，非长期收益预测`;
    for(const definition of definitions){const item=root.querySelector(`[data-db-metric="${definition.id}"] strong`);if(!item)continue;const value=result.metrics[definition.id];item.textContent=value===null?'--':definition.unit==='percent'?pct(value):typeof value==='object'?`${value.start}—${value.end}`:num(value);item.title=result.metricAvailability[definition.id].reason||'本次执行结果';}
    field('actual-range').textContent=`${result.actualRange.start}—${result.actualRange.end}（${result.observations}交易日）`;
    field('run-status').textContent=`已完成 · ${result.counts?.fills??result.fills.length}笔成交`;
    const corporate=result.corporateActions;
    field('execution-summary').textContent=`运行ID ${result.runId}；${result.strategy.name}；股票池${result.config.universe.id}，口径${result.config.universe.membership}。期末资产¥${num(result.finalAccount.equity)}，交易费用¥${num(result.fees.accountingFees)}；账户对账通过。${corporate?`税前红利¥${num(corporate.grossDividends)}，模拟红利税¥${num(corporate.dividendTax)}，应收红利¥${num(corporate.dividendsReceivable)}。${corporate.taxNotice}`:''}${result.provenance.boundary||''} 数据SHA-256 ${result.provenance.snapshotId}。`;
    field('execution-summary').textContent+=describeFractionalAllocation(corporate?.fractionalAllocation);
    field('execution-summary').hidden=false;
    logBody.innerHTML=`<p class="db-help">日志共${result.counts?.events??result.events.length}条，显示最近${result.events.length}条；完整日志保留在完整报告中。</p>`+result.events.map(e=>`<p><time>${esc(e.date)}</time> <strong>${esc(({signal:'信号',order:'委托',fill:'成交',cancel:'撤单',unfilled:'未成交',valuation:'估值',expired:'到期',corporate_action:'公司行动',quantity_constraint:'交易单位约束'})[e.type]||e.type)}</strong> ${esc(e.message)}</p>`).join('');
    root.querySelector('.db-log-empty').hidden=true;draw({restart:true});details();exports.forEach(id=>{field(id).disabled=false;});
  }
  async function history(){const data=await request('runs');field('history').innerHTML='<option value="">选择已归档的原策略运行</option>'+data.runs.filter(r=>!selected||r.strategyId===selected.id).map(r=>`<option value="${esc(r.runId)}">${esc(clock(r.createdAt))} · ${esc(states[r.status]||r.status)}${r.dataSource==='paper-daily'?' · 模拟盘日K':''} · ${esc(r.config.period.start)}—${esc(r.config.period.end)} · ¥${num(r.config.account.initialCash)}</option>`).join('');}
  async function loadResult(id,token){
    if(loadingResult)return false;loadingResult=true;busy(true);
    lastResultId=id;if(retryResult)retryResult.hidden=true;field('run-status').textContent='计算已完成 · 读取报告';
    message('计算已完成，正在读取已保存的结果…');
    try{const result=await request('runs/'+id+'/summary');if(token!==revision)return false;
      render(result);field('history').value=id;document.dispatchEvent(new Event('backtest-results-updated'));
      message(result.strategy.name+'本次执行完成；完整信号、成交、账户与费用已归档。','success');return true;
    }catch(error){if(token===revision){report=null;updatePaperLink();saving.reset();playback.clear();field('chart').hidden=true;field('detail-table').hidden=true;exports.forEach(id=>{field(id).disabled=true;});field('execution-summary').hidden=true;field('run-status').textContent='计算完成 · 报告读取失败';if(retryResult)retryResult.hidden=false;message('计算已完成，但报告读取或展示失败：'+error.message+'。已停止自动重试，可重新读取结果，无需重跑。','error');}return false;}
    finally{loadingResult=false;busy(!!activeId);}
  }
  async function poll(id,token){
    if(pollingRevision===token)return;pollingRevision=token;if(retryStatus)retryStatus.hidden=true;
    try{
      const job=await waitForBacktest({readJob:()=>request('runs/'+id),isCurrent:()=>token===revision,interval:1000,
        onProgress:job=>{field('run-status').textContent=states[job.status]||job.status;preview(job);message(backtestProgressText(job));},
        onReadError:(error,count)=>message(`任务状态读取失败（${count}/3）：${error.message}`,'error')});
      if(!job||token!==revision)return;
      activeId=null;
      if(job.status==='succeeded')await loadResult(id,token);
      else{busy(false);report=null;updatePaperLink();clearPreview();field('actual-range').textContent='本次未完成';message(job.status==='cancelled'?job.error||'本次回测已中断':job.errorCode?`Error [${job.errorCode}]: ${job.error}`:job.error||'本次任务没有成功结果',job.status==='cancelled'?'':'error');}
      history().then(()=>{if(token===revision)field('history').value=id;}).catch(()=>{});
      return job;
    }catch(error){if(token===revision){if(retryStatus)retryStatus.hidden=false;message(error.message,'error');}throw error;}
    finally{if(pollingRevision===token)pollingRevision=null;}
  }
  retryResult?.addEventListener('click',()=>lastResultId&&loadResult(lastResultId,revision));
  retryStatus?.addEventListener('click',()=>activeId&&poll(activeId,revision).catch(()=>{}));
  function updateAvailability(strategy){selected=strategy;busy(!!activeId);field('run').title=batchActive?'新增独立任务，批次中其他策略继续并行运行':'开始新单次回测会替换上一个单次任务，批量并行任务独立运行';if(strategy?.id!==report?.strategy.id&&report)invalidate();if(loaded&&!activeId)history().catch(error=>message(error.message,'error'));}
  async function refresh(){
    if(loading||loaded)return;loading=true;
    try{status=await request('execution-status');await history();loaded=true;
      const saved=(await request('batches')).batches.find(batch=>['queued','running'].includes(batch.status)||batch.status==='paused'&&batch.pauseCode!=='BACKTEST_REQUEST_SUPERSEDED'||batch.status==='completed_with_errors'&&batch.items.some(item=>item.status==='archive_pending'));
      if(saved){batchId=saved.batchId;watchBatch(batchId,++batchRevision);return;}
      if(status.activeRunId){activeId=status.activeRunId;const job=await request('runs/'+activeId);getState().paperInput?.observeReport({provenance:{inputDataSource:job.dataSource,snapshotId:job.snapshotId}});setForm(job.config);updateAvailability(getState().catalog.find(s=>s.id===job.strategyId));busy(true);poll(activeId,++revision).catch(()=>{});}
      else{if(getState().paperInput?.isPaper())return;const configured=readForm();const recent=status.recentRuns.find(r=>r.status==='succeeded'&&r.strategyId===selected?.id&&(!configured.period||(r.config.period.start===configured.period.start&&r.config.period.end===configured.period.end&&r.config.universe.id===configured.universe.id)));if(recent&&selected?.id===recent.strategyId){setForm(recent.config);await loadResult(recent.runId,revision);}}
    }catch(e){message('原策略任务读取失败：'+e.message,'error');}finally{loading=false;}
  }
  field('run').addEventListener('click',async()=>{
    if(submitting||loadingResult||!selected?.id||getState().paperInput?.canRun(selected?.id)===false||!field('form').reportValidity())return;
    const config=readForm();batchCancelled=true;batchRevision++;batchActive=false;batchId=null;resumeBatch.hidden=true;invalidate();const token=revision;submitting=true;busy(true);field('execution-summary').hidden=true;message('正在中断旧回测，等待计算资源释放后启动本次任务…');
    try{const job=await request('runs',{method:'POST',body:JSON.stringify(config)});if(token!==revision)return;activeId=job.runId;poll(job.runId,token).catch(()=>{});}catch(e){if(token===revision)message('运行未开始：'+e.message,'error');}
    finally{if(token===revision){submitting=false;busy(!!activeId);}}
  });
  field('run-all')?.addEventListener('click',async()=>{
    if(batchActive||activeId||!field('form').reportValidity())return;
    const strategies=getState().catalog.filter(strategy=>strategy.id&&getState().paperInput?.canRun(strategy.id)!==false);if(!strategies.length)return;
    batchActive=true;submitting=true;invalidate();busy();
    try{const batch=await request('batches',{method:'POST',body:JSON.stringify({strategyIds:strategies.map(strategy=>strategy.id),config:readForm()})});batchId=batch.batchId;watchBatch(batchId,++batchRevision);}
    catch(error){batchActive=false;message('批量提交失败：'+error.message,'error');}
    finally{submitting=false;busy();}
  });
  field('cancel').addEventListener('click',async()=>{if(batchId&&batchActive){try{await request('batches/'+batchId+'/cancel',{method:'POST',body:'{}'});batchActive=false;activeId=null;clearPreview();busy();}catch(error){message(error.message,'error');}return;}const id=activeId;if(!id)return;try{await request('runs/'+id+'/cancel',{method:'POST',body:'{}'});if(activeId===id){activeId=null;clearPreview();busy(false);message('本次回测已中断，计算资源已释放。');}}catch(e){message(e.message,'error');}});
  async function openRun(id){
    if(!/^[a-f0-9-]{36}$/.test(id||''))throw Error('回测记录ID无效');
    if(submitting||loadingResult||activeId||batchActive)throw Error('当前回测正在运行或读取结果，请完成后再打开其他记录');
    invalidate();const token=revision;const job=await request('runs/'+id);if(token!==revision)return;
    setForm(job.config);updateAvailability(getState().catalog.find(s=>s.id===job.strategyId));
    if(job.status!=='succeeded'){message(job.error||states[job.status],'error');return;}
    await loadResult(id,token);
  }
  field('history').addEventListener('change',async()=>{const id=field('history').value;if(!id)return;try{await openRun(id);}catch(e){message(e.message,'error');}});
  root.querySelectorAll('[data-db-chart]').forEach(button=>button.addEventListener('click',()=>{chartMode=button.dataset.dbChart;draw();}));
  root.querySelectorAll('[data-db-detail]').forEach(button=>button.addEventListener('click',()=>{detailMode=button.dataset.dbDetail;details();}));
  function download(content,type,extension){if(!report)return;const url=URL.createObjectURL(content instanceof Blob?content:new Blob([content],{type})),a=document.createElement('a');a.href=url;a.download=`m-quant-core-${report.runId}.${extension}`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  field('export-report').addEventListener('click',()=>{if(!report)return;const a=document.createElement('a');a.href='/strategy-backtest-api/runs/'+encodeURIComponent(report.runId)+'/export';a.download='m-quant-core-'+report.runId+'.json';a.click();});
  field('export-metrics').addEventListener('click',()=>report&&download(metricsCsv(report,getState().spec.metrics),'text/csv;charset=utf-8','metrics.csv'));
  field('export-trades').addEventListener('click',async()=>{if(!report)return;const id=report.runId;field('export-trades').disabled=true;try{const complete=await request('runs/'+id+'/result',{timeoutMs:120000});if(report?.runId!==id)return;download(csvText([['运行ID','信号日','成交日','证券','方向','数量','成交价','佣金','印花税','过户费'],...complete.fills.map(f=>[id,f.signalDate,f.date,f.code,f.side,f.quantity,f.price,f.commission,f.stampDuty,f.transferFee])]),'text/csv;charset=utf-8','trades.csv');}catch(error){message('完整成交导出失败：'+error.message,'error');}finally{if(report?.runId===id)field('export-trades').disabled=false;}});
  field('export-svg').addEventListener('click',()=>report&&download(createChartSvg(report,chartMode),'image/svg+xml','svg'));
  field('export-png').addEventListener('click',async()=>{if(!report)return;try{const image=new Image(),url=URL.createObjectURL(new Blob([createChartSvg(report,chartMode)],{type:'image/svg+xml'}));image.src=url;await image.decode();const canvas=document.createElement('canvas');canvas.width=1100;canvas.height=440;canvas.getContext('2d').drawImage(image,0,0);const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));URL.revokeObjectURL(url);if(blob)download(blob,'image/png','png');}catch(e){message('PNG导出失败：'+e.message,'error');}});
  return {updateAvailability,refresh,invalidate,openRun};
}
