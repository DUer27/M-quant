const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const supported=['core_volume_price_trend_v1','kline_assisted_confirmation'];
export function mountPaperInputs({field,request,onChange=()=>{},getStrategyId=()=>null}={}){
  const source=field('data-source'),snapshots=field('paper-snapshot');let data=null,chosen='',locked=false,loading=false,timer=null,errors=0,lastError='';
  const isPaper=()=>source.value==='paper-daily';
  function canRun(strategyId){return !isPaper()||!!chosen&&supported.includes(strategyId)&&data?.preparation.state!=='running';}
  function render(){
    field('paper-input-box').hidden=!isPaper();
    const running=data?.preparation.state==='running';
    source.disabled=locked;snapshots.disabled=locked||running;field('paper-prepare').disabled=locked||running||!data?.canPrepare;field('paper-refresh').disabled=locked||loading;
    if(!isPaper()){field('input-notice').textContent='当前使用原策略审计快照；模拟盘日K可单独校验并冻结后选择。';return;}
    const p=data?.publication,m=data?.metadata;
    field('paper-coverage').textContent=p?`模拟盘已发布 ${p.published.toLocaleString('zh-CN')}只 · 发布目标 ${p.target}；本次状态审计覆盖 ${m?.stocks||0}只。`:'尚未读取模拟盘发布与状态审计信息。';
    field('paper-blockers').textContent=(data?.fullMarket.reasons||[]).join('；');
    const phase=data?.preparation.progress,labels={starting:'启动准备',paper_prices:'核对模拟盘行情',rebuilding_factors:'离线重算原公式',validating:'核对账户输入',completed:'冻结完成'};
    field('paper-status').textContent=lastError||(running?`${labels[phase?.phase]||'准备中'}${phase?.phase==='paper_prices'?' · '+phase.processed+'/'+phase.total+'只':''}；已有快照保留。`:data?.preparation.error||data?.reason||'准备时逐股核对行情、单位和历史状态，并重新计算原公式。');
    const current=data?.snapshots.find(row=>row.snapshotId===chosen);
    field('input-notice').textContent=!supported.includes(getStrategyId())?'当前策略尚未接通模拟盘输入；请选择核心量价或K线辅助确认策略。':chosen?`当前输入：模拟盘冻结日K ${chosen.slice(0,12)} · 沪深300 · ${current?.period.start||'2026-11-02'}—${current?.period.end||'2026-11-27'}。交易日行情来自模拟盘；明确停牌估值和其他审计字段单列。`:'先准备模拟盘冻结输入，再运行回测；不会自动回退为其他数据。';
  }
  function accept(value){
    data=value;lastError='';const previous=chosen||snapshots.value;chosen=previous||value.latest?.snapshotId||'';
    snapshots.innerHTML='<option value="">尚未选择冻结输入</option>'+value.snapshots.map(row=>`<option value="${esc(row.snapshotId)}">${esc(row.period.start)}—${esc(row.period.end)} · ${row.stocks}只 · ${esc(row.snapshotId.slice(0,12))}</option>`).join('');
    if(chosen&&!value.snapshots.some(row=>row.snapshotId===chosen)){const option=document.createElement('option');option.value=chosen;option.textContent='归档固定输入 · '+chosen.slice(0,12);snapshots.append(option);}snapshots.value=chosen;
    render();clearTimeout(timer);if(value.preparation.state==='running')timer=setTimeout(poll,1500);
  }
  async function poll(){try{accept(await request('paper-inputs/status'));errors=0;onChange({refresh:true});}catch(error){errors++;field('paper-status').textContent='准备状态读取失败：'+error.message+(errors>=3?'；请手动刷新。':'');if(errors<3)timer=setTimeout(poll,1500);}}
  async function refresh(){if(loading)return;loading=true;render();try{accept(await request('paper-inputs/status'));onChange({refresh:true});}catch(error){lastError='数据状态读取失败：'+error.message;}finally{loading=false;render();}}
  source.addEventListener('change',()=>{render();onChange({sourceChanged:true});if(!data)refresh();});
  snapshots.addEventListener('change',()=>{chosen=snapshots.value;render();onChange({sourceChanged:true});});
  field('paper-refresh').addEventListener('click',refresh);
  field('paper-prepare').addEventListener('click',async()=>{if(locked||data?.preparation.state==='running')return;field('paper-prepare').disabled=true;try{const preparation=await request('paper-inputs/prepare',{method:'POST',body:'{}'});if(data)accept({...data,preparation});await refresh();onChange({refresh:true});}catch(error){lastError='准备未开始：'+error.message;}finally{render();}});
  function observeReport(report){const paper=report.provenance?.inputDataSource==='paper-daily';source.value=paper?'paper-daily':'audited';if(paper){chosen=report.provenance.snapshotId;if(![...snapshots.options].some(row=>row.value===chosen)){const option=document.createElement('option');option.value=chosen;option.textContent='归档固定输入 · '+chosen.slice(0,12);snapshots.append(option);}snapshots.value=chosen;}render();onChange({reportObserved:true});}
  return {refresh,isPaper,canRun,observeReport,selection:()=>({source:source.value,snapshotId:chosen}),setLocked:value=>{locked=value;render();},render,
    headers:()=>{if(!isPaper())return {};if(!chosen)throw Error('请先准备并选择模拟盘冻结输入');return {'X-Backtest-Data-Source':'paper-daily','X-Backtest-Paper-Snapshot':chosen};}};
}
