// Both screens use these exact source actions. Cache reads never trigger collection.
export function mountSourceRefresh({root,select:externalSelect,onData,onCache,onBusy=()=>{},onAuthRequired=()=>{},probeBlocker=()=>'',isVisible=()=>true,fetcher=fetch,setTimer=setTimeout,now=()=>Date.now(),requestTimeoutMs=15000,dataTimeoutMs=60000}={}) {
  if(!root)return;
  const field=name=>root.querySelector(`[data-source-control="${name}"]`),select=externalSelect||field('select');
  const status=field('status'),fetchButton=field('fetch'),cacheButton=field('cache');
  let config=null,acquisition=null,generation=0,latest=null,loadedCount=0;
  const request=async(url,options,timeoutMs=requestTimeoutMs)=>{
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
    try{
      const r=await fetcher(url,{...options,signal:controller.signal});
      if(r.status===401){onAuthRequired();throw Error('登录已失效，请重新登录后重试');}
      const v=await r.json();
      if(!r.ok)throw Object.assign(Error(v.error||v.reason||'请求失败'),{status:r.status});
      return v;
    }catch(e){
      if(controller.signal.aborted)throw Error('请求超时，请稍后重试');
      throw e;
    }finally{clearTimeout(timer);}
  };
  const describe=()=>{
    const busy=!!acquisition;
    const item=config?.sources.find(s=>s.id===select.value);
    if(select.value==='strategy-collection'){
      field('description').textContent=item?`${item.name} · ${item.count}只。${item.note}`:'策略采集尚未配置。';
      fetchButton.disabled=busy||!item?.enabled||!item?.ready;
      const link=field('paper');if(link)link.href='/paper/?source=strategy-collection';return;
    }
    if(select.value==='a-share-unified'){
      field('description').textContent='点击获取当前阶段日K，核验通过后自动合并到模拟盘；日、周、月、季、年K从同一记录生成。重复日期复用，新增日期追加，缺失字段保留缺失。';
      fetchButton.disabled=busy||!item;
      const link=field('paper');if(link)link.href='/paper/?source=a-share-unified';
      return;
    }
    if(select.value==='a-share-daily'||select.value==='a-share-2026'){
      field('description').textContent=select.value==='a-share-2026'?'本地2026历史日线按月聚合；按需载入单只股票，来源不请求实时行情。':'本地五年历史按需载入；缺少五年档案时显示已保存的2026日线并标明区间不完整。成交额、换手率可从已保存的2026来源按同日成交量匹配补充；盘后量额只在来源提供时显示。';
      fetchButton.disabled=true;
      const link=field('paper');if(link)link.href='/paper/?source='+encodeURIComponent(select.value);
      return;
    }
    field('description').textContent=item?`${item.name} · 当前配置${item.count}只。${item.note}`:'导入数据只能本地观察，不能从来源获取。';
    fetchButton.disabled=busy||!item;
    const link=field('paper');if(link)link.href='/paper/?source='+encodeURIComponent(select.value);
  };
  const formatTime=value=>!value?'未知':/^\d{4}-\d{2}-\d{2}$/.test(value)?value:new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
  function preview(data) {
    loadedCount=data.meta.available;
    if(onData)return onData(data)!==false;
    latest=data;
    const overview=field('overview');
    if(overview){
      overview.replaceChildren();
      const dates=[...new Set(data.symbols.map(s=>s.provenance?.sourceDate).filter(Boolean))].sort();
      for(const [label,value] of [['当前来源',data.meta.source],[data.meta.publication?'模拟盘已同步':'可用股票',data.meta.publication?data.meta.publication.stocks+'只':data.meta.available+'/'+(data.meta.acquisitionRequested||data.meta.requested)],['数据日期',dates.length===1?dates[0]:dates.length?dates[0]+' — '+dates.at(-1):'未知'],['待核对',String(data.meta.unavailable?.length||0)+'只']]){
        const card=document.createElement('div'),title=document.createElement('span'),v=document.createElement('strong');title.textContent=label;v.textContent=value;card.append(title,v);overview.append(card);
      }
    }
    const box=field('preview');if(!box)return true;
    const q=(field('filter')?.value||'').trim().toLowerCase();
    const days=s=>s.dailyCount??s.day?.length,minutes=s=>s.minuteCount??s.min?.length;
    const daily=data.symbols.some(days),minute=data.symbols.some(minutes);
    const table=document.createElement('table'),head=document.createElement('thead'),body=document.createElement('tbody');
    const tr=(values,heading=false)=>{const row=document.createElement('tr');for(const value of values){const c=document.createElement(heading?'th':'td');c.textContent=String(value??'—');if(heading)c.scope='col';row.append(c);}return row;};
    head.append(tr(['股票',daily?'收盘/最新价':'最新价','源时间/日期',...(daily?['日线条数']:[]),...(minute?['分钟条数']:[])],true));
    const rows=data.symbols.filter(s=>(s.code+' '+s.name).toLowerCase().includes(q));
    for(const s of rows)body.append(tr([s.code+' '+s.name,s.quote.last,formatTime(s.provenance?.sourceTime||s.provenance?.sourceDate),...(daily?[days(s)||'—']:[]),...(minute?[minutes(s)||'—']:[])]));
    if(!rows.length)body.append(tr(['没有匹配的股票']));
    table.append(head,body);box.replaceChildren(table);return true;
  }
  async function cache({quiet=false,expectedRun}={}) {
    const token=++generation,source=select.value;if(!config?.sources.some(s=>s.id===source))return false;
    try{
      // The terminal owns its selected symbol, validation and rendering. Never load a second, full preview there.
      const terminal=externalSelect&&onCache;
      const view=source==='a-share-unified'&&!onData?'&view=summary':'';
      const data=terminal?await onCache():await request('/market-data-api/source-data?source='+encodeURIComponent(source)+view,{cache:'no-store'},dataTimeoutMs);
      if(token!==generation||select.value!==source)return false;
      if(terminal){
        if(!Number.isFinite(data?.meta?.available))throw Error('所选行情未重新载入，请查看行情提示');
        if(expectedRun&&data.meta.publication?.runId!==expectedRun){
          status.textContent='页面载入的日K批次与本轮发布不一致，请刷新显示并核对数据日期。';return false;
        }
        loadedCount=data.meta.available;
      }else if(preview(data)===false)throw Error('行情未通过页面校验，旧数据保留');
      if(!quiet)status.textContent=data.meta.publication?`状态已更新 · 模拟盘已同步${data.meta.publication.stocks}只 · 当前载入${data.meta.available}只，其余可搜索读取 · 本次仅读取缓存，未发起取数。`:`状态已更新 · 可用${data.meta.available}/${data.meta.acquisitionRequested||data.meta.requested}只 · 本次仅读取缓存，未发起取数。`;
      return true;
    }catch(e){if(token===generation&&select.value===source)status.textContent='读取失败：'+e.message+'；保留旧显示，请勿当作本轮新数据。';return false;}
  }
  function release(){acquisition=null;select.disabled=false;cacheButton.disabled=false;describe();onBusy(false);}
  function current(job){
    if(acquisition!==job)return false;
    if(select.value===job.source)return true;
    status.textContent='';release();return false;
  }
  async function poll(job,before,deadline,attempt=0) {
    if(!current(job))return;
    const {source}=job;
    try{
      const s=await request('/market-data-api/source-refresh?source='+encodeURIComponent(source),{cache:'no-store'});
      if(!current(job))return;
      if(s.active || (!s.run||s.run===before) && attempt<2){
        status.textContent=`正在获取 ${config.sources.find(v=>v.id===source)?.name}：${({running:'取数中',partial:'部分完成',failed:'失败',synced:'同步完成',sample_available:'已取得样本'})[s.state]||s.state}。后台任务持续运行。`;
        if(now()>deadline){status.textContent='等待超过页面监控时限，请到采集监控核对；任务没有被本页面取消。';release();return;}
        setTimer(()=>poll(job,before,deadline,attempt+1),2000);return;
      }
      const changed=s.run&&s.run!==before;
      const published=changed&&s.paper_publication?.run_id===s.run&&s.paper_publication.state==='published';
      const loaded=await cache({quiet:true,expectedRun:published?s.run:undefined});
      if(!current(job))return;
      if(!loaded){release();return;}
      status.textContent=published?`已合并到模拟盘 ${s.paper_publication.stocks} 只股票，数据截至 ${s.paper_publication.target}；当前载入 ${loadedCount} 只，其余可按股票搜索读取。`:changed?`新取数轮次已结束：${({partial:'部分完成',failed:'失败',synced:'同步完成',sample_available:'已取得样本',ready:'已完成'})[s.state]||s.state}${s.error?' · '+s.error:''}。已重新读取缓存，请核对源时间和覆盖；任务结束不代表全部成功或实时更新。`:'未确认新的完成轮次，旧数据保持；请在采集监控核查。';
      release();
    }catch(e){if(current(job)){status.textContent='同步状态读取失败：'+e.message+'；未确认本轮完成。';release();}}
  }
  async function acquire() {
    if(acquisition||!config||(!externalSelect&&loading))return;
    const source=select.value,job={source};
    if(source==='tdx'){
      const reason=probeBlocker();
      if(reason){status.textContent=reason;return;}
    }
    acquisition=job;select.disabled=true;fetchButton.disabled=true;cacheButton.disabled=true;
    onBusy(true);
    let submitting=false;
    try {
      const before=await request('/market-data-api/source-refresh?source='+encodeURIComponent(source),{cache:'no-store'});
      if(!current(job))return;
      const strategy=config.sources.find(s=>s.id===source);
      submitting=true;
      const result=await request('/market-data-api/source-refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source,expected_pool_version:config.pool_version,expected_source_revision:config.source_revision,...(source==='strategy-collection'?{expected_account_id:strategy.accountId,expected_strategy_pool:strategy.poolRevision}:{})})});
      if(!current(job))return;
      submitting=false;
      if(!result.accepted)throw Error(result.reason||'未接受任务');
      status.textContent=result.reason;setTimer(()=>poll(job,before.run,now()+1900000),2000);
    }catch(e){if(current(job)){status.textContent=(submitting&&!e.status?'未确认新任务是否启动，请先核对采集监控：':'未开始新取数：')+e.message;release();}}
  }
  let loading=false;
  async function initialize() {
    if(!externalSelect&&(loading||acquisition))return;
    loading=true;
    const previous=select.value;
    if(!externalSelect)fetchButton.disabled=true;
    try{
      config=await request('/market-data-api/source-options',{cache:'no-store'});
      if(!externalSelect){select.replaceChildren();const groups=new Map();for(const source of config.sources){const group=source.id.startsWith('tdx')?'通达信 · 需后端本机客户端':'公网来源 · 无需通达信';if(!groups.has(group)){const node=document.createElement('optgroup');node.label=group;groups.set(group,node);select.append(node);}const o=document.createElement('option');o.value=source.id;o.textContent=source.name;groups.get(group).append(o);}select.value=config.sources.some(s=>s.id===previous)?previous:config.sources.some(s=>s.id==='a-share-unified')?'a-share-unified':config.sources.some(s=>s.id==='sina')?'sina':config.sources[0]?.id;}
      else for(const source of config.sources){const option=[...select.options].find(o=>o.value===source.id);if(option)option.textContent=source.name;}
      describe();if(!externalSelect&&isVisible())await cache();
    }catch(e){status.textContent='来源列表读取失败：'+e.message;fetchButton.disabled=true;}
    finally{loading=false;}
  }
  select.addEventListener('change',()=>{generation++;status.textContent='';if(acquisition)release();else describe();if(!externalSelect)cache();});
  fetchButton.addEventListener('click',acquire);cacheButton.addEventListener('click',()=>onCache?onCache():cache());
  field('filter')?.addEventListener('input',()=>{if(latest)preview(latest);});
  initialize();return{acquire,cache,initialize};
}
