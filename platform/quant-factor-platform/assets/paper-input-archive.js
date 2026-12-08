const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const clock=value=>value?new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'—';
export function mountPaperInputArchive({field,request,onUse,onOpenRun,onNew,getSelectedId=()=>''}={}){
  let rows=[],total=0,offset=0,selected='',detail=null,locked=false,initialized=false,listRevision=0,detailRevision=0,loadingDetail=false;
  const limit=10;
  const note=text=>{field('archive-message').textContent=text;};
  function render(){
    field('archive-count').textContent=total+'份数据档案';
    field('archive-page').textContent=total?`${offset+1}—${Math.min(total,offset+limit)} / ${total}`:'暂无已保存版本';
    field('archive-previous').disabled=offset===0;field('archive-next').disabled=offset+limit>=total;
    field('archive-list').innerHTML=rows.length?rows.map(row=>`<button type="button" class="db-archive-item" data-input-version="${esc(row.snapshotId)}" aria-pressed="${selected===row.snapshotId}"><span><strong>${row.period?esc(row.period.start)+'—'+esc(row.period.end):'不完整档案'}</strong><small>${esc(row.snapshotId.slice(0,12))}${row.snapshotId===getSelectedId()?' · 当前回测输入':''}</small></span><span>${row.status==='saved'?row.stocks+'只 · '+row.sessions+'个交易日':'不可使用'}<small>${esc(row.status==='saved'?clock(row.createdAt):row.reason)}</small></span></button>`).join(''):'<p class="db-help">尚无数据档案。可在下方检查区间并保存新版本。</p>';
    if(!detail){if(!loadingDetail)field('archive-detail').innerHTML='<p class="db-help">选择版本后查看来源和关联回测。</p>';return;}
    const d=detail,current=d.snapshotId===getSelectedId();
    field('archive-detail').innerHTML=`<div class="panel-head"><h4>档案详情</h4><span class="tag neutral">SHA已核验 · 只读版本</span></div><dl class="db-archive-meta"><dt>数据版本</dt><dd><code>${esc(d.snapshotId)}</code></dd><dt>执行区间</dt><dd>${esc(d.period.start)}—${esc(d.period.end)} · ${d.sessions}个交易日 · ${d.stocks}只</dd><dt>保存时间</dt><dd>${esc(clock(d.createdAt))}（北京时间）</dd><dt>来源</dt><dd>模拟盘已发布日K；发布目标 ${esc(d.source.publicationTarget)}；预热起点 ${esc(d.source.warmupStart)}</dd><dt>行情记录</dt><dd>交易日日K ${d.counts.paperRows}条 · 明确停牌估值 ${d.counts.suspensionRows}条</dd></dl>`+
      `<details><summary>来源与公式身份</summary><dl class="db-archive-meta"><dt>审计数据SHA</dt><dd><code>${esc(d.source.metadataSnapshotId)}</code></dd><dt>发布回执SHA</dt><dd><code>${esc(d.source.publicationSha256)}</code></dd><dt>公式SHA</dt><dd><code>${esc(d.source.formulaSha256)}</code></dd></dl></details>`+
      `<div class="db-archive-actions"><button type="button" class="db-button db-button-primary" data-input-use ${locked||current?'disabled':''}>${current?'已用于当前回测':'用于回测'}</button><span class="db-help">仅设置下一次回测输入，已有记录和账户不变。</span></div>`+
      `<h4>关联成功回测（${d.runs.length}）</h4>`+(d.runs.length?`<div class="db-archive-runs">${d.runs.map(run=>`<button type="button" class="db-button" data-input-run="${esc(run.runId)}" ${locked?'disabled':''}>${esc(run.strategyName)} · ${esc(run.period.start)}—${esc(run.period.end)} · 查看记录</button>`).join('')}</div>`:'<p class="db-help">尚无使用此数据版本的成功回测。保存数据档案本身不会运行策略或生成收益。</p>')+
      `<p class="db-help">${esc(d.boundary)}</p>`;
  }
  async function inspect(id){
    const revision=++detailRevision;selected=id;detail=null;loadingDetail=true;render();field('archive-detail').textContent='正在核验档案SHA与来源…';
    try{const value=await request('paper-inputs/archives/'+encodeURIComponent(id));if(revision!==detailRevision)return;
      if(value.snapshotId!==id||value.verification!=='sha256_verified'||value.dataSource!=='paper-daily')throw Error('档案响应身份不一致，未启用此版本');
      detail=value;render();note('已读取独立数据版本；当前回测输入仅在点击“用于回测”后切换。');
    }catch(error){if(revision===detailRevision){detail=null;field('archive-detail').textContent='档案不可使用：'+error.message;}}
    finally{if(revision===detailRevision)loadingDetail=false;}
  }
  async function refresh(preferred=''){
    const revision=++listRevision;if(preferred)offset=0;field('archive-refresh').disabled=true;
    try{const value=await request('paper-inputs/archives?offset='+offset+'&limit='+limit);if(revision!==listRevision)return;
      rows=value.archives;total=value.total;initialized=true;
      if(offset>=total&&offset>0){offset=0;return refresh(preferred);}
      render();if(preferred){await inspect(preferred);field('archive-body').open=true;}
      else if(field('archive-body').open&&!selected&&rows[0])await inspect(rows[0].snapshotId);
    }catch(error){if(revision===listRevision)note('数据档案读取失败：'+error.message);}
    finally{if(revision===listRevision)field('archive-refresh').disabled=false;}
  }
  function open(){field('archive-body').open=true;field('input-archive-panel').scrollIntoView({block:'start',behavior:'smooth'});if(!initialized)refresh();}
  field('archive-list').addEventListener('click',event=>{const button=event.target.closest('[data-input-version]');if(button)inspect(button.dataset.inputVersion);});
  field('archive-detail').addEventListener('click',async event=>{
    if(locked||!detail||loadingDetail)return;
    try{
      if(event.target.closest('[data-input-use]')){await onUse(detail);render();note('已将此档案设置为当前回测输入，旧回测和模拟账户保持原绑定。');}
      const button=event.target.closest('[data-input-run]');if(button&&detail.runs.some(run=>run.runId===button.dataset.inputRun))await onOpenRun(button.dataset.inputRun);
    }catch(error){note(error.message);}
  });
  field('archive-body').addEventListener('toggle',()=>{if(field('archive-body').open){if(!initialized)refresh();else if(!selected&&rows[0])inspect(rows[0].snapshotId);}});
  field('archive-refresh').addEventListener('click',()=>{selected='';detail=null;detailRevision++;loadingDetail=false;refresh();});
  field('archive-new').addEventListener('click',()=>{field('archive-prepare').open=true;field('archive-prepare').scrollIntoView({block:'start',behavior:'smooth'});onNew();});
  for(const [id,delta]of [['archive-previous',-limit],['archive-next',limit]])field(id).addEventListener('click',()=>{offset=Math.max(0,offset+delta);selected='';detail=null;detailRevision++;refresh();});
  document.addEventListener('backtest-results-updated',()=>{if(field('archive-body').open&&selected&&!loadingDetail)inspect(selected);});
  return {refresh,open,render,setLocked:value=>{locked=value;render();}};
}
