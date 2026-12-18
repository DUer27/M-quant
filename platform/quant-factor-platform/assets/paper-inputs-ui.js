import {renderPaperReadiness} from './paper-readiness-view.js?v=20261208-range';
import {mountPaperInputArchive} from './paper-input-archive.js?v=20261208-archive';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const supported=['core_volume_price_trend_v1','kline_assisted_confirmation'];
export function mountPaperInputs({field,request,onChange=()=>{},onOpenRun=async()=>{},onUseArchive=()=>{},getStrategyId=()=>null}={}){
  const source=field('data-source'),snapshots=field('paper-snapshot');let data=null,chosen='',locked=false,loading=false,timer=null,errors=0,lastError='';
  let audit=null,auditKey='',checking=false,checkRevision=0,pendingJob=null,datesInitialized=false;
  let archive=null,selectionInitialized=false;
  const knownRanges=new Map();
  const isPaper=()=>source.value==='paper-daily';
  const query=()=>({start:field('paper-start').value,end:field('paper-end').value,strategyId:field('paper-audit-strategy').value,universeId:'csi300'});
  const queryKey=()=>JSON.stringify(query());
  const range=()=>knownRanges.get(chosen)||data?.availableRange||{start:'2026-11-02',end:'2026-11-27'};
  function invalidateAudit(){checkRevision++;checking=false;audit=null;auditKey='';renderPaperReadiness(field('paper-readiness'),null);render();}
  async function check(){
    if(locked||checking)return;
    const revision=++checkRevision,key=queryKey(),params=new URLSearchParams(query());checking=true;audit=null;auditKey='';
    field('paper-readiness').textContent='正在逐股检查已发布行情、历史状态与原公式依赖…';render();
    try{const value=await request('paper-inputs/readiness?'+params);if(revision!==checkRevision||key!==queryKey())return;audit=value;auditKey=key;renderPaperReadiness(field('paper-readiness'),value);}
    catch(error){if(revision===checkRevision)field('paper-readiness').textContent='数据检查失败：'+error.message;}
    finally{if(revision===checkRevision){checking=false;render();}}
  }
  function canRun(strategyId){return !isPaper()||!!chosen&&supported.includes(strategyId);}
  function render(){
    field('paper-input-box').hidden=!isPaper();
    const running=data?.preparation.state==='running';
    source.disabled=locked;snapshots.disabled=locked||running;field('paper-prepare').disabled=locked||running||checking||!data?.canPrepare||!audit?.canFreeze||auditKey!==queryKey();field('paper-refresh').disabled=locked||loading;
    for(const id of ['paper-start','paper-end'])field(id).disabled=locked||running;
    field('paper-check').disabled=locked||running||checking;
    field('paper-audit-strategy').disabled=locked||running;
    archive?.setLocked(locked);
    if(audit&&auditKey!==queryKey()){audit=null;auditKey='';renderPaperReadiness(field('paper-readiness'),null);}
    const p=data?.publication,m=data?.metadata;
    field('paper-coverage').textContent=p?`模拟盘已发布 ${p.published.toLocaleString('zh-CN')}只 · 发布目标 ${p.target}；本次状态审计覆盖 ${m?.stocks||0}只。`:'尚未读取模拟盘发布与状态审计信息。';
    field('paper-blockers').textContent=(data?.fullMarket.reasons||[]).join('；');
    const phase=data?.preparation.progress,labels={starting:'启动准备',paper_prices:'核对模拟盘行情',rebuilding_factors:'离线重算原公式',validating:'核对账户输入',completed:'冻结完成'};
    field('paper-status').textContent=lastError||(running?`${labels[phase?.phase]||'准备中'}${phase?.phase==='paper_prices'?' · '+phase.processed+'/'+phase.total+'只':''}；已有快照保留。`:data?.preparation.error||data?.reason||'准备时逐股核对行情、单位和历史状态，并重新计算原公式。');
    const period=range();
    field('input-notice').textContent=!isPaper()?'当前使用原策略审计快照；数据版本在上方“回测数据档案”独立管理。':!supported.includes(getStrategyId())?'当前策略尚未接通模拟盘输入；请选择核心量价或K线辅助确认策略。':chosen?`当前输入：模拟盘冻结日K ${chosen.slice(0,12)} · 沪深300 · ${period.start}—${period.end}。数据版本与本次运行绑定。`:'请到“回测数据档案”保存并选择输入版本；不会自动回退为其他数据。';
  }
  function accept(value){
    data=value;lastError='';const previous=chosen||snapshots.value;
    for(const row of value.snapshots)knownRanges.set(row.snapshotId,row.period);
    const completed=pendingJob&&value.preparation.jobId===pendingJob&&value.preparation.state==='ready';
    chosen=previous||(!selectionInitialized?value.latest?.snapshotId:'')||'';selectionInitialized=true;
    if(completed)pendingJob=null;
    snapshots.innerHTML='<option value="">尚未选择冻结输入</option>'+value.snapshots.map(row=>`<option value="${esc(row.snapshotId)}">${esc(row.period.start)}—${esc(row.period.end)} · ${row.stocks}只 · ${esc(row.snapshotId.slice(0,12))}</option>`).join('');
    if(chosen&&!value.snapshots.some(row=>row.snapshotId===chosen)){const option=document.createElement('option');option.value=chosen;option.textContent='归档固定输入 · '+chosen.slice(0,12);snapshots.append(option);}snapshots.value=chosen;
    if(!datesInitialized){field('paper-start').value=value.availableRange.start;field('paper-end').value=value.availableRange.end;datesInitialized=true;}
    render();clearTimeout(timer);if(value.preparation.state==='running')timer=setTimeout(poll,1500);
    if(chosen!==previous)onChange({sourceChanged:true});
    if(completed)archive?.refresh(value.preparation.snapshotId);
  }
  async function poll(){try{accept(await request('paper-inputs/status'));errors=0;onChange({refresh:true});}catch(error){errors++;field('paper-status').textContent='准备状态读取失败：'+error.message+(errors>=3?'；请手动刷新。':'');if(errors<3)timer=setTimeout(poll,1500);}}
  async function refresh(){if(loading)return;loading=true;render();try{accept(await request('paper-inputs/status'));onChange({refresh:true});}catch(error){lastError='数据状态读取失败：'+error.message;}finally{loading=false;render();}}
  source.addEventListener('change',()=>{render();onChange({sourceChanged:true});if(!data)refresh();});
  snapshots.addEventListener('change',()=>{chosen=snapshots.value;render();onChange({sourceChanged:true});});
  field('paper-refresh').addEventListener('click',refresh);
  field('paper-check').addEventListener('click',check);
  for(const id of ['paper-start','paper-end'])field(id).addEventListener('input',invalidateAudit);
  field('paper-audit-strategy').addEventListener('change',invalidateAudit);
  field('paper-prepare').addEventListener('click',async()=>{
    if(locked||data?.preparation.state==='running'||!audit?.canFreeze||auditKey!==queryKey())return;
    field('paper-prepare').disabled=true;
    try{const {start,end}=query(),preparation=await request('paper-inputs/prepare',{method:'POST',body:JSON.stringify({start,end})});pendingJob=preparation.jobId;if(data)accept({...data,preparation});await refresh();onChange({refresh:true});}
    catch(error){lastError='准备未开始：'+error.message;}
    finally{render();}
  });
  function observeReport(report){const paper=report.provenance?.inputDataSource==='paper-daily';source.value=paper?'paper-daily':'audited';if(paper){chosen=report.provenance.snapshotId;if(![...snapshots.options].some(row=>row.value===chosen)){const option=document.createElement('option');option.value=chosen;option.textContent='归档固定输入 · '+chosen.slice(0,12);snapshots.append(option);}snapshots.value=chosen;const period=report.config?.period||knownRanges.get(chosen);if(period)knownRanges.set(chosen,period);}render();onChange({reportObserved:true});}
  archive=mountPaperInputArchive({field,request,onNew:()=>{if(!data)refresh();},onOpenRun,getSelectedId:()=>isPaper()?chosen:'',onUse:async value=>{
    if(locked)throw Error('当前回测运行中，请完成后再切换输入');
    chosen=value.snapshotId;knownRanges.set(chosen,value.period);source.value='paper-daily';
    if(![...snapshots.options].some(option=>option.value===chosen)){const option=document.createElement('option');option.value=chosen;option.textContent=value.period.start+'—'+value.period.end+' · '+chosen.slice(0,12);snapshots.append(option);}
    snapshots.value=chosen;render();onChange({sourceChanged:true});onUseArchive();field('config-title').scrollIntoView({block:'start',behavior:'smooth'});
  }});
  field('paper-open-archive').addEventListener('click',archive.open);archive.refresh();
  renderPaperReadiness(field('paper-readiness'),null);
  return {refresh,isPaper,canRun,observeReport,range,selection:()=>({source:source.value,snapshotId:chosen}),setLocked:value=>{locked=value;render();},render,
    headers:()=>{if(!isPaper())return {};if(!chosen)throw Error('请先准备并选择模拟盘冻结输入');return {'X-Backtest-Data-Source':'paper-daily','X-Backtest-Paper-Snapshot':chosen};}};
}
