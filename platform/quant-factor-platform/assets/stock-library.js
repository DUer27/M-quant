import { STOCK_LIBRARY_LIMIT, collectionCodeSupported, stockMarket, stockLibraryPage } from './stock-library-rules.js';
import {applyCollectionFocus} from './collection-intraday.js';

export function mountStockLibrary({isVisible=()=>true}={}) {
  const root=document.querySelector('#stock-library-panel');if(!root)return;
  const scope=document.querySelector('#data-collection-view')||root;
  const dailyFocus=!!scope.classList?.contains('daily-first');
  let intradaySealed=dailyFocus;
  const field=name=>scope.querySelector(`[data-stock-library="${name}"]`);
  let library=null,draft=[],preview=null,dirty=false,loading=false,page=0,editRevision=0;
  let detailCode=null,detailRequest=0;
  const message=text=>{field('message').textContent=text;};
  function changed(){editRevision++;dirty=true;preview=null;field('changes').replaceChildren();field('apply').disabled=true;field('prepare').disabled=true;field('review-gaps').disabled=true;field('preview').textContent='预览变更';message('有未保存修改。先预览变更，再保存供下一轮使用。');}
  function renderPreparation(){
    const state=library?.history_preparation;
    if(!state){field('preparation').textContent='历史准备状态暂不可用';return;}
    const labels={running:'准备中',checked:'基础校验完成',partial:'部分待准备',pending:'等待检查',interrupted:'上次中断',waiting:'等待其他任务',failed:'准备失败',not_started:'尚未开始'};
    const coverage=state.coverage||{};
    field('preparation').textContent=`${labels[state.state]||state.state} · 已校验${coverage.checked||0}/${coverage.total||0}只 · 待准备${coverage.queued||0}只 · 失败${coverage.failed||0}只 · 自动准备${state.enabled?'已开启':'已暂停'}${state.active_code?' · 当前'+state.active_code:''}。${state.message||''}${!state.quiet_time?'；交易时段优先最新行情，历史等待休市':''}${state.auto_retry_exhausted?'；本版本今日自动失败已达3批，等待明日或手动检查':state.next_retry_at&&state.state!=='checked'?'；下一次检查不早于'+new Date(state.next_retry_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}):''}`;
    field('prepare').disabled=dirty||state.state==='running';
    field('history-toggle').textContent=state.enabled?'暂停自动准备':'开启自动准备';
    const gaps=state.gap_review||{},rows=gaps.stocks||[],current=rows.filter(s=>s.current&&s.missing_dates?.length);
    const candidate=current.reduce((n,s)=>n+(s.dates||[]).filter(d=>d.state==='candidate_available').length,0);
    field('gap-summary').textContent=`疑似缺口${gaps.suspect_stocks??'待检查'}只 · 已核查${current.filter(s=>s.checked_at).length}只 · 找到候选${candidate}个日期 · 今日来源尝试${gaps.budget?.attempts||0}/${gaps.budget?.limit||12}次。${gaps.state==='running'?'正在核查 '+(gaps.active_code||''):gaps.message||'点击核查后查看逐股日期与来源证据。'}`;
    field('review-gaps').disabled=dirty||state.state==='running'||gaps.state==='running';
    field('prepare').disabled=field('prepare').disabled||gaps.state==='running';
    const details=field('gap-details');details.replaceChildren();
    const gapLabels={candidate_review:'找到候选，等待核实',absence_observed:'交叉来源也有缺失，原因未确认',unresolved:'来源未取到有效证据',queued:'等待下一批',stale:'缓存已变化，旧证据待复查',baseline_invalid:'历史基线需先准备'};
    for(const stock of rows.filter(s=>s.missing_dates?.length||s.state==='baseline_invalid')){
      const item=document.createElement('article'),heading=document.createElement('h4');heading.textContent=`${stock.code} ${stock.name||''} · ${gapLabels[stock.state]||stock.state}${stock.current?'':'（旧记录）'}`;item.append(heading);
      const baseline=document.createElement('p');baseline.textContent=`主历史：${stock.primary_source||'待确认'}；核查范围：${stock.window_start||'待检查'}—${stock.window_end||'待检查'}`;item.append(baseline);
      const dates=document.createElement('p');dates.textContent='缺失日期：'+(stock.missing_dates||[]).join('、');item.append(dates);
      if(stock.reason){const p=document.createElement('p');p.textContent=stock.reason;item.append(p);}
      for(const observation of stock.observations||[]){const p=document.createElement('p');
        p.textContent=`${observation.source}：${observation.state==='observed'?`找到${observation.found_dates.length}个缺失日期，仍缺${observation.absent_dates.length}个；重叠价格差异${observation.price_conflict_dates.length}个日期${observation.price_conflict_dates.length?'（'+observation.price_conflict_dates.join('、')+'）':''}；零成交量候选${observation.zero_volume_dates.length}个`:observation.reason||'未获得有效证据'}`;item.append(p);}
      if(stock.retryable){const p=document.createElement('p');p.textContent='部分来源待复查，不早于'+new Date(stock.next_retry_at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'});item.append(p);}
      details.append(item);
    }
  }
  function render(){
    const count=key=>draft.filter(stock=>dailyFocus&&key==='daily'?stock.priority===0:stock[key]).length;
    field('summary').textContent=`版本 v${library.version} · 管理库${draft.length}只 · ${dirty?'草稿未保存':'配置已保存，后续轮次使用'}${library.source_catalog_error?' · 来源分类暂不可用':''}`;
    const binding=library.strategy_collection;
    if(binding?.enabled){
      field('summary').textContent+=' · 当前报价/分钟跟随策略'+binding.targetCount+'只；下表为保留的手选配置';
      const note=scope.querySelector('[data-collection-copy="stock-note"]');if(note)note.textContent='当前采集跟随 '+(binding.accountName||binding.strategyId||'策略账户')+'（'+binding.targetCount+'只）。下表手选名单继续保存，停止策略跟随后恢复；日K优先顺序继续生效。';
    }
    for(const key of ['daily','quote','minute','audit']){const node=field('count-'+key);if(node)node.textContent=count(key)+' 只';}
    if(dailyFocus&&field('count-legacy-daily'))field('count-legacy-daily').textContent=draft.filter(stock=>stock.daily).length+' 只';
    renderPreparation();
    const query=field('search').value?.trim()||'',filter=field('filter').value||'all';
    const filtered=draft.filter(s=>(!query||s.code.includes(query)||s.name.includes(query)) &&
      (filter!=='inactive'||(dailyFocus?s.priority!==0:!s.daily&&!s.quote)) && (filter!=='active'||(dailyFocus?s.priority===0:s.daily||s.quote)) &&
      (filter!=='tdx'||s.source_categories?.includes('tdx')) && (filter!=='original'||s.source_categories?.includes('original')) &&
      (!['sh','sz','bj'].includes(filter)||stockMarket(s.code)===filter));
    const view=stockLibraryPage(filtered,page);page=view.page;
    field('page-info').textContent=`符合条件${view.total}只 · 第${page+1}/${view.pages}页 · 每页50只`;
    field('previous').disabled=page===0;field('next').disabled=page+1>=view.pages;
    const body=field('rows');body.replaceChildren();
    for(const stock of view.records){
      const tr=document.createElement('tr');
      const codeCell=document.createElement('td');codeCell.textContent=stock.code;tr.append(codeCell);
      const nameCell=document.createElement('td'),nameInput=document.createElement('input');nameInput.type='text';nameInput.value=stock.name;
      nameInput.setAttribute('aria-label',stock.code+'股票名称');nameInput.addEventListener('change',()=>{stock.name=nameInput.value.trim();changed();});nameCell.append(nameInput);tr.append(nameCell);
      for(const key of ['daily','quote','minute','audit']){
        const td=document.createElement('td'),input=document.createElement('input');input.type='checkbox';input.checked=dailyFocus&&key==='daily'?stock.priority===0:stock[key];
        input.disabled=dailyFocus&&key==='daily'?false:intradaySealed||!collectionCodeSupported(stock.code);
        if(input.disabled)input.title=intradaySealed?'分钟配置已封存，只读保留':'本表旧通道未适配该板块；不影响独立全市场日K的获取与发布';
        input.setAttribute('aria-label',`${stock.name}${dailyFocus&&key==='daily'?'日K优先自选':{daily:'观察日线',quote:'报价',minute:'分钟',audit:'核查'}[key]}`);
        input.addEventListener('change',()=>{if(dailyFocus&&key==='daily'){stock.priority=input.checked?0:1;changed();render();return;}if(intradaySealed||!collectionCodeSupported(stock.code))return;stock[key]=input.checked;if(key==='quote'&&!stock.quote){stock.minute=false;stock.audit=false;}
          if(key==='minute'){if(stock.minute)stock.quote=true;else stock.audit=false;}if(key==='audit'&&stock.audit){stock.minute=true;stock.quote=true;}
          changed();render();});td.append(input);tr.append(td);
      }
      const priority=document.createElement('td'),select=document.createElement('select');
      for(const [value,text]of [[0,'优先'],[1,'普通'],[2,'低优先']]){const option=document.createElement('option');option.value=String(value);option.textContent=text;select.append(option);}
      select.value=String(stock.priority);select.setAttribute('aria-label',stock.name+'采集优先级');select.addEventListener('change',()=>{stock.priority=Number(select.value);changed();if(dailyFocus)render();});priority.append(select);tr.append(priority);
      const availability=document.createElement('td'),info=stock.availability||{};
      const history=info.daily_history;
      const dailyText=history?.current?`历史校验${history.rows}条 · 截至${history.as_of}${history.fresh?' · 日线日期已达标':' · 日线待更新'}${history.missing_sessions?' · '+history.missing_sessions+'个交易日待核查':''}`:history?.state==='failed'?`历史准备失败：${(history.reason||'需检查来源').slice(0,80)}`:info.daily_cache?'日线有历史缓存，待校验':'日线待准备';
      availability.textContent=[stock.daily?dailyText:'',stock.quote?(info.quote_time?'报价有缓存':'报价待首次采集'):'',stock.minute?(info.minute_time?'分钟有缓存':'分钟待首次采集'):''].filter(Boolean).join(' · ')||'本表计划未选';
      if(!collectionCodeSupported(stock.code))availability.textContent='本表旧通道未适配';
      if(dailyFocus)availability.textContent=(info.daily_collection?`已发布日K · 截至${info.daily_collection.checked_through}`:'日K发布状态请查看明细')+(!intradaySealed&&stock.minute?' · '+(info.minute_time?'分钟截至 '+info.minute_time.replace('T',' ').slice(0,16):'分钟待首次采集'):'');
      availability.title=`仅本表计划：${availability.textContent}；历史准备：${history?.reason||history?.source||'未检查'}；报价源时间：${info.quote_time||'无'}；分钟源时间：${info.minute_time||'无'}；名单分类：${(stock.source_categories||[]).join('、')||'备用'}。全市场日K另行核验，请点明细查看发布回执。`;tr.append(availability);
      if(dailyFocus)availability.title=availability.textContent+'；日K以发布回执为准；分钟以来源时间和采集任务为准。';
      const action=document.createElement('td'),detail=document.createElement('button'),stop=document.createElement('button');detail.type='button';detail.textContent='详情';detail.setAttribute('aria-label','查看'+stock.code+' '+stock.name+'的数据明细');detail.addEventListener('click',()=>showDetail(stock));
      const selected=dailyFocus?stock.priority===0:stock.daily||stock.quote||stock.minute||stock.audit;
      stop.type='button';stop.textContent=dailyFocus?(selected?'取消优先':'普通'):(selected?'停选':'未选');stop.disabled=!selected;stop.title=dailyFocus?'仅取消日K优先顺序，保留历史与封存配置':'清空本表四项勾选，不影响全市场日K';stop.addEventListener('click',()=>{if(dailyFocus)stock.priority=1;else for(const key of ['daily','quote','minute','audit'])stock[key]=false;changed();render();});action.append(detail,stop);tr.append(action);body.append(tr);
    }
    field('restore-version').replaceChildren();
    for(const version of library.versions||[library.version]){const option=document.createElement('option');option.value=String(version);option.textContent=`v${version}`;field('restore-version').append(option);}
  }
  async function showDetail(stock){
    const dialog=field('detail');if(!dialog)return;detailCode=stock.code;const token=++detailRequest;
    field('detail-title').textContent=stock.code+' '+stock.name;
    field('detail-plan').textContent='本表计划：'+['daily','quote','minute','audit'].map(key=>({daily:'观察日线',quote:'报价',minute:'分钟',audit:'核查'})[key]+' '+(stock[key]?'已选':'未选')).join(' · ')+(dirty?'（含未保存草稿）':'');
    if(dailyFocus)field('detail-plan').textContent='日K优先自选：'+(stock.priority===0?'已选':'未选')+'；报价 '+(stock.quote?'已选':'未选')+' · 分钟 '+(stock.minute?'已选':'未选')+' · 核查 '+(stock.audit?'已选':'未选')+(intradaySealed?'（分钟配置封存）':'')+(dirty?'（含未保存草稿）':'');
    field('detail-daily').textContent='读取全市场日K发布回执…';
    const history=stock.availability?.daily_history;
    field('detail-history').textContent=history?.current?`本表旧历史准备：${history.rows}条，截至${history.as_of}；${history.fresh?'日期已达标':'日期待更新'}。`:'本表历史准备尚无已校验结果；这不代表全市场日K没有数据。';
    field('detail-channel').textContent=collectionCodeSupported(stock.code)?'本表开关只影响观察及分时计划；报价、分钟与全市场日K的范围分别管理。':'本表旧观察/分时通道未适配该板块；全市场日K是独立通道，以发布回执和数据目录为准。';
    if(dailyFocus)field('detail-channel').textContent='日K优先自选影响核验顺序；报价、分钟和核查开关控制各自采集范围。分钟需要报价，核查需要分钟。';
    if(!dialog.open)dialog.showModal?.();
    try{
      const response=await fetch('/paper/api/daily-universe?'+new URLSearchParams({q:stock.code,limit:'30'}));const result=await response.json();if(!response.ok)throw Error(result.error||'发布状态暂不可读');if(token!==detailRequest)return;
      const row=result.records?.find(row=>row.code===stock.code),receipt=row?.dailyCollection;
      field('detail-daily').textContent=receipt?`全市场日K：已有发布回执 · 核验截至 ${receipt.checkedThrough} · ${receipt.rows} 根日K。具体新鲜度请结合当前目标交易日。`:row?.hasLocalHistory?'全市场日K：暂无该股发布回执；本机存在历史文件，实际日期和校验状态请到数据目录查看。':'全市场日K：暂无发布回执或已发现历史文件，请查看采集任务与异常清单。';
    }catch(error){if(token===detailRequest)field('detail-daily').textContent='全市场日K发布状态读取失败：'+error.message+'；本表勾选不能代替发布状态。';}
  }
  async function request(body){const response=await fetch('/market-data-api/stock-library',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:undefined);
    const result=await response.json();if(!response.ok)throw new Error(result.error||result.message||'股票池操作失败');return result;}
  async function refresh(force=false){
    if(loading||dirty&&!force)return;loading=true;const revision=editRevision;
    try{
      const [result,binding]=await Promise.all([request(),fetch('/paper/api/strategy-collection/status',{cache:'no-store'}).then(async r=>r.ok?await r.json():null).catch(()=>null)]);
      result.strategy_collection=binding;
      if(typeof result.focus?.intraday_sealed==='boolean'){intradaySealed=result.focus.intraday_sealed;applyCollectionFocus(scope,intradaySealed);}
      // An in-flight background read must not replace edits made after it started.
      if(revision!==editRevision){if(library){library.history_preparation=result.history_preparation;renderPreparation();}return;}
      library=result;draft=library.stocks.map(stock=>({...stock}));dirty=false;preview=null;field('changes').replaceChildren();field('apply').disabled=true;field('preview').textContent='预览变更';render();message(force?'已重新读取配置；后续修改需预览后保存。':'');
    }catch(error){message(error.message);}finally{loading=false;}
  }
  async function showPreview(stocks=draft,reason='save'){
    const revision=editRevision;
    try{const checked=await request({action:'preview',stocks,expected_version:library.version});if(revision!==editRevision){message('预览期间有新的修改，请重新预览后保存。');return;}preview={stocks:checked.stocks,reason};
      const list=field('changes');list.replaceChildren();
      for(const change of checked.changes.slice(0,100)){const line=document.createElement('p');const types={daily:'日线',quote:'报价',minute:'分钟',audit:'核查',name:'名称',priority:'优先级',removed_from_library:'移出管理库'};
        const display=value=>typeof value==='boolean'?(value?'已选':'未选'):value??'无';
        line.textContent=`${change.code} ${change.name}：${change.fields.map(key=>`${types[key]||key} ${display(change.before?.[key])} → ${display(change.after?.[key])}`).join('；')}`;list.append(line);}
      if(checked.changes.length>100){const rest=document.createElement('p');rest.textContent=`共${checked.changes.length}只变更，展示前100只；保存会包含全部变更。`;list.append(rest);}
      field('apply').disabled=!checked.changes.length;field('preview').textContent=`预览完成：${checked.changes.length}只变更`;
      message(`保存后生成v${checked.next_version}：日线${checked.counts.daily}只、报价${checked.counts.quote}只、分钟${checked.counts.minute}只。当前采集轮不改变；停采股票的历史保留。`);
    }catch(error){preview=null;field('apply').disabled=true;message(error.message);}
  }
  field('search').addEventListener('input',()=>{page=0;if(library)render();});field('filter').addEventListener('change',()=>{page=0;if(library)render();});
  field('previous').addEventListener('click',()=>{page--;if(library)render();});
  field('next').addEventListener('click',()=>{page++;if(library)render();});
  field('reload').addEventListener('click',()=>refresh(true));
  field('detail-close')?.addEventListener('click',()=>{detailRequest++;field('detail')?.close?.();});
  field('detail-inventory')?.addEventListener('click',()=>{if(!detailCode)return;field('detail')?.close?.();window.dispatchEvent(new CustomEvent('collection:stock',{detail:{code:detailCode}}));});
  field('prepare').addEventListener('click',async()=>{
    if(!library||dirty)return;field('prepare').disabled=true;
    try{const result=await request({action:'prepare-history',expected_version:library.version});await refresh(true);message(result.accepted?'历史准备已启动；只处理已保存名单，进度见上方。':result.reason);}catch(error){message(error.message);field('prepare').disabled=false;}
  });
  field('history-toggle').addEventListener('click',async()=>{
    if(!library?.history_preparation)return;
    try{const state=await request({action:'history-automatic',enabled:!library.history_preparation.enabled});library.history_preparation=state;renderPreparation();message(state.enabled?'已开启自动历史准备，休市且任务空闲时执行。':'已暂停后续自动历史准备；当前一批可完成。');}catch(error){message(error.message);}
  });
  field('review-gaps').addEventListener('click',async()=>{
    if(!library||dirty)return;field('review-gaps').disabled=true;
    try{const result=await request({action:'review-daily-gaps',expected_version:library.version});await refresh(true);message(result.accepted?'已启动缺口交叉核查，结果仅作为证据，主历史保留。':result.reason);}catch(error){message(error.message);field('review-gaps').disabled=false;}
  });
  field('preview').addEventListener('click',()=>showPreview());
  field('apply').addEventListener('click',async()=>{if(!preview)return;field('apply').disabled=true;const revision=editRevision,submitted=preview;
    try{const saved=await request({action:'save',expected_version:library.version,stocks:submitted.stocks});
      if(editRevision!==revision){
        if(Number.isInteger(saved.library?.version)){library.version=saved.library.version;library.versions=[...new Set([...(library.versions||[]),library.version])];}
        preview=null;field('apply').disabled=true;render();message('上一版预览已保存；保存期间的新编辑仍是未保存草稿，请重新预览。');return;
      }
      await refresh(true);message('已保存，新配置供下一轮采集使用；新增股票等待首次采集，历史数据保留。');
    }catch(error){message(error.message);}});
  field('add').addEventListener('click',()=>{
    if(!library)return;
    const rows=field('import').value.trim().split(/\r?\n/).filter(Boolean),newStocks=[],codes=new Set(draft.map(s=>s.code));
    try{if(draft.length+rows.length>STOCK_LIBRARY_LIMIT)throw new Error(`管理库最多${STOCK_LIBRARY_LIMIT}只，请减少本批数量`);
      for(const line of rows){const [code,name]=line.trim().split(/[,，\t ]+/);if(!stockMarket(code)||!name)throw new Error('每行填写“6位代码,名称”，支持沪深北A股证券收录');
      if(codes.has(code))throw new Error(`${code}已在管理库，请直接修改其采集开关`);codes.add(code);
      newStocks.push({code,name,daily:false,quote:false,minute:false,audit:false,priority:1});}
      draft.push(...newStocks);changed();render();field('import').value='';message(`已加入${newStocks.length}只到草稿；默认不采集，请按需打开开关并预览保存。`);
    }catch(error){message(error.message);}
  });
  field('restore').addEventListener('click',async()=>{
    try{const result=await request({action:'restore',version:Number(field('restore-version').value),expected_version:library.version});await refresh(true);message(result.changed?'已恢复名单并生成新版本，下一轮使用；历史未删除。':'所选版本与当前配置相同。');}catch(error){message(error.message);}
  });
  setInterval(()=>{if(!document.hidden&&isVisible()){
    if(!dirty)refresh();
    else request().then(result=>{library.history_preparation=result.history_preparation;renderPreparation();}).catch(()=>{});
  }},15000);
  if(isVisible())refresh();return{refresh};
}
