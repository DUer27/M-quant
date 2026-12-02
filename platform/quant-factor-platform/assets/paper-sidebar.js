export function mountPaperSidebar({fetcher=fetch, setTimer=setTimeout, isVisible=()=>!document.hidden}={}) {
  const root=document.querySelector('#tdx-history-panel'); if(!root)return;
  const field=name=>root.querySelector(`[data-tdx-history="${name}"]`);
  const labels={synced:'历史同步完成',partial:'部分同步完成',failed:'本轮同步失败',running:'分批同步中',not_started:'尚未同步',interrupted:'上轮同步中断',configuration_changed:'名单已变化，请重新同步'};
  let current=null,busy=false,timer=null;
  function render(status) {
    current=status;const r=status.report,c=r?.coverage;
    field('state').textContent=labels[status.state]||status.state;
    field('total').textContent=String(status.stocks.length);field('ready').textContent=c?`${c.ready}/${c.total}`:'—';
    const dates=[...new Set((r?.results||[]).map(s=>s.as_of).filter(Boolean))].sort();
    field('summary').textContent=r?`已处理${c.processed}/${c.total}只；不足目标${c.limited}只，失败${c.failed}只。目标每股${r.requested_count}根。${dates.length?'行情截至'+dates.join('、')+'。':''}${!status.current_config?'旧结果与当前名单不同。':''}`:'同步后显示实际日线条数与日期范围。';
    field('time').textContent=r?.finished_at?'上轮结束 '+new Date(r.finished_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'通达信客户端需保持运行并联网。';
    if(field('sync')){field('sync').disabled=!status.can_start;field('sync').textContent=status.active?'日线同步进行中…':`同步${status.stocks.length}只历史日线`;}
    field('message').textContent=status.error||'';
    const wrap=field('results');wrap.replaceChildren();
    for(const result of r?.results||[]) {
      const item=document.createElement('article');item.className='paper-history-result';
      const title=document.createElement('strong');title.textContent=result.code+' '+result.name;
      const info=document.createElement('span');info.textContent=result.state==='failed'?result.reason:`${result.first_date} — ${result.as_of} · 已存${result.count}根 / 本轮返回${result.returned_count}根`;
      item.append(title,info);
      if(result.state!=='failed') {
        const review=document.createElement('p');const d=result.date_review;
        review.textContent=d?.state==='dates_match'?'与现有历史日期一致（非完整交易日历验收）':`日期待核查：缺少${d?.missing_reference_dates?.length??'未知'}，额外${d?.extra_dates?.length??'未知'}；不推断停牌。`;
        const changes=document.createElement('p');changes.textContent=`新增${result.changes?.added??0}，修订${result.changes?.revised??0}，未变${result.changes?.unchanged??0}`;
        item.append(review,changes);
      }
      wrap.append(item);
    }
  }
  async function refresh() {
    if(busy || !isVisible())return;
    busy=true;
    try{const r=await fetcher('/market-data-api/tdx/history/status',{cache:'no-store'});const data=await r.json();if(!r.ok)throw Error(data.error||'状态读取失败');render(data);}
    catch(e){field('state').textContent='状态读取失败';field('message').textContent=e.message+'；保留上次显示，不能视为本轮成功。';if(field('sync'))field('sync').disabled=true;}
    finally{busy=false;if(timer)clearTimeout(timer);timer=setTimer(refresh,current?.active?3000:15000);}
  }
  field('sync')?.addEventListener('click',async()=>{
    if(busy || !current?.can_start)return;
    busy=true;field('sync').disabled=true;
    try{const r=await fetcher('/market-data-api/tdx/history/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({expected_library_version:current.pool_version})});const data=await r.json();if(!r.ok)throw Error(data.error||data.reason||'无法启动同步');field('message').textContent=data.reason;}
    catch(e){field('message').textContent=e.message;}
    finally{busy=false;await refresh();}
  });
  field('reload')?.addEventListener('click',refresh);document.addEventListener('visibilitychange',()=>{if(isVisible())refresh();});
  refresh();return{refresh,render};
}
if(typeof document!=='undefined')mountPaperSidebar();
