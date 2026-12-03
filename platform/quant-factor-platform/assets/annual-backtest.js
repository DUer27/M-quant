import {mountChartPlayback} from './chart-playback.js?v=20261201-all';
import {mountBacktestResultSave} from './backtest-result-save.js';
const root=document.querySelector('#annual-backtest-panel');
const f=id=>root?.querySelector(`[data-annual="${id}"]`);
const playback=root?mountChartPlayback({container:f('chart')}):null;
const saving=mountBacktestResultSave({button:f('save-result'),compareButton:f('compare-result'),status:f('save-status'),engine:'annual'});
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pct=n=>Number.isFinite(n)?(n*100).toFixed(2)+'%':'--';
let result=null,active=null,timer=null,revision=0,chartMode='return';
async function request(route,body){const response=await fetch('/strategy-backtest-api/annual/'+route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const data=await response.json();if(!response.ok)throw Error(data.error||'年度任务请求失败');return data;}
function message(text){f('message').textContent=text;}
function invalidate(){revision++;result=null;saving.reset();playback?.clear();f('result').hidden=true;f('export').disabled=true;}
function render(report){
  result=report;saving.setReport(report);f('result').hidden=false;f('export').disabled=false;
  f('summary').textContent=`${report.config.period.start}—${report.config.period.end}，${report.observations}个交易日；候选池${report.dataAudit.minMembers}—${report.dataAudit.maxMembers}只，实际成交${report.fills.length}笔；期末资产${report.finalAccount.equity.toLocaleString('zh-CN')}元。${report.corporateActions.taxNotice}`;
  f('years').innerHTML='<table><thead><tr><th>年度</th><th>交易日</th><th>策略收益</th><th>基准收益</th><th>相对超额</th></tr></thead><tbody>'+report.yearly.map(y=>`<tr><td>${esc(y.period)}</td><td>${y.observations}</td><td>${pct(y.strategyReturn)}</td><td>${pct(y.benchmarkReturn)}</td><td>${pct(y.excessReturn)}</td></tr>`).join('')+'</tbody></table>';
  playback.setReport(report,chartMode);
}
function renderPipeline(p){
  const node=f('pipeline');if(!node)return;
  if(!p){node.textContent='';return;}
  const labels={security_master:'证券主表与代码沿革',status_actions_gaps:'逐日状态、公司行动及行情缺口',all_a_factors:'全A因子重算',immutable_snapshot:'冻结快照',three_year_validation:'全A三年整段验收'};
  const states={completed:'已完成',in_progress:'进行中',pending:'待开始',failed:'失败'};
  const counts=p.coverage?.counts,source=p.alternateSources?.szse;
  const progress=(p.stages||[]).map((stage,i)=>`${i+1}. ${labels[stage.id]||stage.id}：${states[stage.status]||stage.status}`).join(' → ');
  const details=[`已核实目标池：${p.targetStocks??'--'}只；${p.requestedRange.start}—${p.requestedRange.end}。`,progress];
  if(p.symbolHistory?.status==='passed')details.push(`新旧代码核验完成：北交所${p.symbolHistory.structure.bseAliases}组（${p.symbolHistory.structure.pilotAliases}组于${p.symbolHistory.pilotDate}试点切换，${p.symbolHistory.structure.batchAliases}组于${p.symbolHistory.batchDate}批量切换）；连同中航更码共${p.symbolHistory.structure.allAliases}组，未确认生效日0组。`);
  if(source)details.push(`深交所官方简称变更${source.records.toLocaleString('zh-CN')}条，已生成${source.stocksWithIntervals.toLocaleString('zh-CN')}只股票的历史ST区间；与缓存对照冲突${source.crossCheck?.conflictingRows??'--'}条。`);
  if(p.stVerification?.status==='passed')details.push(`历史ST专项验收通过：${p.stVerification.targetStocks.toLocaleString('zh-CN')}只目标证券，${p.stVerification.knownStRows.toLocaleString('zh-CN')}个证券日ST标记有证据，未知0条（含${p.stVerification.includesBaseDate}基准日）；停复牌、公司行动等其余准入检查继续单独验收。`);
  const components=p.components?.results;
  if(components){
    const benchmark=components.benchmark?.status==='passed'?`沪深300价格基准已通过${components.benchmark.expectedRows??'--'}条双源逐日核验`:'基准待核验';
    const factors=components.factors?.status==='passed'?`全A因子已生成${components.factors.rows??'--'}条`:components.formulaValidation?.status==='passed'?'因子执行器已通过原公式对照，全A实际计算等待数据准入':'因子执行器待核验';
    const snapshot=components.snapshot?.snapshotId?'冻结快照已生成，等待引擎逐日审计':'冻结快照等待完整输入';
    details.push(`三组件复用进度：${benchmark}；${factors}；${snapshot}。`);
  }
  if(counts)details.push(`逐日状态：${(counts.resolvedStatusRows||0).toLocaleString('zh-CN')}/${(counts.expectedRows||0).toLocaleString('zh-CN')}条同时具备ST与交易状态；未知ST ${(counts.missingStRows||0).toLocaleString('zh-CN')}条，未知交易状态 ${(counts.missingTradeStatusRows||0).toLocaleString('zh-CN')}条，来源冲突 ${(counts.conflicts||0).toLocaleString('zh-CN')}条。`);
  if(p.collection?.sourceStates?.baostock?.state==='disabled_access_denied')details.push('BaoStock因来源拒绝访问已停用，仅离线复用成功缓存；已接入交易所替代资料。');
  details.push('前后均值只适用于找不到的数值行情；不生成ST或停牌状态。含未来观测插值的结果须标记为探索性回测。');
  node.replaceChildren(...details.map(text=>{const paragraph=document.createElement('p');paragraph.textContent=text;return paragraph;}));
}
function schedule(){clearTimeout(timer);timer=setTimeout(refresh,1500);}
async function refresh(){
  if(!root)return;
  try{const s=await request('spec');f('run').disabled=!s.canSubmit||!!s.activeRunId||s.preparation.running;f('prepare').disabled=s.preparation.running||!!s.activeRunId;
    f('history').innerHTML='<option value="">选择年度历史任务</option>'+s.runs.map(j=>`<option value="${esc(j.runId)}">${esc(j.config.period.start.slice(0,4))}—${esc(j.config.period.end.slice(0,4))} · ${esc(j.status)} · ${esc(j.runId.slice(0,8))}</option>`).join('');
    renderPipeline(s.pipeline);const r=s.readiness;f('readiness').textContent=r?`原始文件库存（旧代码口径，未合并主表修正）：${r.requestedRange.start}—${r.requestedRange.end}；目标${r.targetStocks}只，${r.filesWithRangeData}只存在区间行情，共${r.rows.toLocaleString('zh-CN')}行。${r.note}`:'尚无年度数据核验。请检查已有全A历史库存。';
    f('blockers').innerHTML=(s.pipeline?.coverage?.blockers?s.pipeline.coverage.blockers.map(message=>({message})):(r?.blockers||[])).map(b=>`<li>${esc(b.message)}${b.count?'（'+b.count+'项）':''}</li>`).join('');
    if(s.preparation.running){message(`年度数据检查中：${s.preparation.processed||0}/${s.preparation.total||0}只`);schedule();}
    else if(s.preparation.state==='failed')message('年度数据检查失败：'+s.preparation.error);
    else if(s.activeRunId){active=s.activeRunId;f('cancel').disabled=false;await poll(active,revision);}
    else if(!result)message(s.canSubmit?'年度快照已导入，提交后仍须逐日核验；通过后才计算收益。':'年度全A数据尚未齐备，当前不显示收益。可查看下方缺口。');
  }catch(e){message(e.message);}
}
async function poll(id,token){try{
  const j=await request('runs/'+id);if(token!==revision)return;
  message(`${j.progress?.phase==='auditing'?'数据核验':'年度回测'}：${j.progress?.processed||0}/${j.progress?.total||0}交易日${j.progress?.date?' · '+j.progress.date:''}`);
  if(['running','queued','cancelling'].includes(j.status)){clearTimeout(timer);timer=setTimeout(()=>poll(id,token),1000);return;}
  active=null;f('cancel').disabled=true;for(const el of f('form').querySelectorAll('input,select'))el.disabled=false;
  if(j.status==='succeeded'){const report=await request('runs/'+id+'/result');if(token!==revision)return;render(report);document.dispatchEvent(new Event('backtest-results-updated'));message('连续年度回测完成；跨年持仓与账户连续，年度收益已分列。');}
  else message(j.error||'年度任务未完成');await refresh();
}catch(e){message(e.message);}}
if(root){
  f('prepare').addEventListener('click',async()=>{try{invalidate();await request('prepare',{startYear:Number(f('start').value),endYear:Number(f('end').value)});await refresh();}catch(e){message(e.message);}});
  f('run').addEventListener('click',async()=>{try{
    if(!f('form').reportValidity())return;invalidate();const c={period:{start:f('start').value+'-01-01',end:f('end').value+'-12-31',endPolicy:'explicit'},
      account:{initialCash:f('capital').valueAsNumber},universe:{id:'all_a',minListedTradingDays:f('listed').valueAsNumber},
      portfolio:{selectionCount:f('selection').valueAsNumber,maxHoldings:f('selection').valueAsNumber,rebalanceEveryTradingDays:f('rebalance').valueAsNumber},
      corporateActions:{cashTaxRate:f('tax').valueAsNumber/100}};
    const j=await request('runs',c);active=j.runId;f('run').disabled=true;f('cancel').disabled=false;for(const el of f('form').querySelectorAll('input,select'))el.disabled=true;poll(j.runId,revision);
  }catch(e){message(e.message);}});
  f('cancel').addEventListener('click',async()=>{if(active)try{await request('runs/'+active+'/cancel',{});await refresh();}catch(e){message(e.message);}});
  f('form').addEventListener('input',()=>{if(!active)invalidate();});
  f('history').addEventListener('change',async()=>{const id=f('history').value;if(!id)return;invalidate();const token=revision;try{const job=await request('runs/'+id);if(token!==revision)return;if(job.status==='succeeded'){const report=await request('runs/'+id+'/result');if(token!==revision)return;render(report);}else message(job.error||job.status);}catch(e){if(token===revision)message(e.message);}});
  root.querySelectorAll('[data-annual-chart]').forEach(button=>button.addEventListener('click',()=>{chartMode=button.dataset.annualChart;root.querySelectorAll('[data-annual-chart]').forEach(item=>{item.classList.toggle('active',item===button);item.setAttribute('aria-selected',String(item===button));});playback.setMode(chartMode);}));
  f('export').addEventListener('click',()=>{if(!result)return;const url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='m-quant-annual-'+result.runId+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
  refresh();
}
