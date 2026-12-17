(()=>{'use strict';const $=id=>document.getElementById(id),base='/market-center/api/';let state=null,awaitingRound=false,previousSection=null,registry=null,busy=false,reading=false,masterOffset=0,quoteOffset=0,masterTotal=0,quoteTotal=0,configShown=false,dirty=false,serial=0;
const draftKey='mquant.market-center.universe.v1';
const exchangeNames={SH:'上海',SZ:'深圳',BJ:'北京'};
function pickerLabel(id,button){
  const exchange=$(id).value;
  $(button).textContent=exchange?'载入'+exchangeNames[exchange]+'市场':'载入全市场';
}
function savedDraft(){
  try{
    const d=JSON.parse(window.sessionStorage.getItem(draftKey));
    if(d && typeof d.codes==='string' && typeof d.note==='string' && d.codes.length<150000 && d.revision===state.revision) return d;
  }catch{}
}
function clearDraft(){
  try{window.sessionStorage.removeItem(draftKey);}catch{}
}
function codesFromInput(){
  return $('targetCodes').value.split(/[,，\s]+/).filter(Boolean);
}
function describeTargets(codes,edited){
  $('targetSummary').textContent=(edited?'待提交 ':'中心名单 ')+codes.length+' 只 · '+Math.ceil(codes.length/200)+' 个分片';
}
function showTargets(){
  const draft=!configShown?savedDraft():null;
  configShown=true;
  if(draft){
    dirty=true;
    $('targetCodes').value=draft.codes;
    $('targetExchange').value=draft.exchange;
    pickerLabel('targetExchange','loadUniverse');
    $('universeNote').textContent=draft.note;
    $('masterUniverseNote').textContent=draft.note;
    describeTargets(codesFromInput(),true);
  } else {
    const codes=state.collection.codes;
    $('targetCodes').value=codes.join(',');
    $('universeNote').textContent='载入只修改下方名单。请核对范围后点击单轮或自动采集。';
    describeTargets(codes,false);
  }
}
function checkCodes(codes){
  if(!codes.length)throw Error('请先填写代码或从主表载入名单。');
  if(codes.length>10000)throw Error('每轮最多 10,000 只，请按交易所拆分名单。');
  const invalid=codes.find(code=>!/^(?:(?:00|30|60)\d{4}|(?:688|689|920)\d{3})$/.test(code));
  if(invalid)throw Error('暂不支持代码 '+invalid.slice(0,20)+'，请检查六位代码及市场范围。');
  if(new Set(codes).size!==codes.length)throw Error('名单中有重复股票代码，请先去重。');
}
async function loadUniverse(exchange){
  if(busy)return;
  busy=true;controls();
  try{
    const result=await request('universe'+(exchange?'?exchange='+exchange:''));
    if(!result.codes?.length)throw Error('所选范围没有可采集的股票，请先核对已导入的交易所名录。');
    checkCodes(result.codes);
    const codes=result.codes.join(','), counts=result.byExchange||{};
    const note='已载入 '+result.codes.length+' 只（沪 '+(counts.SH||0)+' · 深 '+(counts.SZ||0)+' · 北 '+(counts.BJ||0)+'），跳过 '+(result.excluded||0)+' 只。未启动采集。';
    $('targetCodes').value=codes;
    $('targetExchange').value=exchange;
    pickerLabel('targetExchange','loadUniverse');
    dirty=true;
    describeTargets(result.codes,true);
    $('universeNote').textContent=note;
    $('masterUniverseNote').textContent=note+' 请在共享报价任务中确认范围并执行。';
    try{window.sessionStorage.setItem(draftKey,JSON.stringify({exchange,codes,note,revision:state.revision}));}catch{}
    notice(note);
  } catch(e){notice(e.message,true);}
  finally{busy=false;controls();}
}
function renderProgress(p,provider,snapshot){
  $('roundProgress').hidden=!p?.total;
  if(!p?.total)return;
  const label=({running:'本轮采集中',done:'本轮已完成',paused:'本轮已暂停',failed:'本轮异常'})[p.phase]||'本轮进度';
  $('progressText').textContent=label+' · '+p.processed+' / '+p.total+' 只';
  $('progressMeta').textContent='分片 '+p.completed+' / '+p.chunks+' · 用时 '+((p.elapsedMs||0)/1000).toFixed(1)+' 秒';
  $('progressBar').max=p.total;
  $('progressBar').value=p.processed;
  $('progressCovered').textContent=p.covered;
  $('progressDual').textContent=p.dual;
  $('progressFailed').textContent=p.failed;
  $('progressFailed').className=p.failed?'bad':'';
  $('currentFreshLabel').textContent=snapshot?'主源休市快照':'当前主源新鲜';
  $('currentFresh').textContent=(snapshot?provider.targetSnapshots:provider.targetFresh)+' / '+state.collection.targetCount;
  const issues=(p.errors||[]).slice(0,12);
  $('progressErrors').hidden=!issues.length;
  $('progressErrorList').innerHTML=issues.map(item=>'<li>'+esc(item.code)+' '+esc(item.reason)+'</li>').join('');
}
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),date=v=>v?new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'—',notice=(v,bad=false)=>{$('message').textContent=v;$('message').className=bad?'bad':'';};
async function request(path,body){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);try{const r=await fetch(base+path,{cache:'no-store',signal:controller.signal,...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})}),v=await r.json();if(!r.ok)throw Error(v.error||'请求未完成');return v;}finally{clearTimeout(timer);}}
function table(id,headers,rows){$(id).innerHTML=rows.length?'<table><thead><tr>'+headers.map(h=>'<th>'+esc(h)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(row=>'<tr>'+row.map(v=>'<td>'+v+'</td>').join('')+'</tr>').join('')+'</tbody></table>':'<p class="hint">暂无记录</p>';}
function controls(){
  const busyTargets=busy||!state||state.collection.running||state.collection.active;
  for(const id of ['loadUniverse','loadMasterUniverse','resetTargets','targetCodes','targetExchange'])$(id).disabled=busyTargets;
  for(const id of ['start','once','pause','sync','registryFetch'])$(id).disabled=busy||!state;$('start').disabled ||= !!state?.focus?.intraday_sealed||!!state?.collection.running||!!state?.collection.active;if(state?.focus?.intraday_sealed)$('start').textContent='自动采集已封存';$('once').disabled ||= !!state?.collection.running||!!state?.collection.active;$('pause').disabled ||= !state?.collection.running&&!state?.collection.active;$('registryImport').disabled=busy||!registry?.candidate||registry.candidate.state!=='staged';$('registryRollback').disabled=busy||!registry?.latestImport||registry.latestImport.state!=='imported';$('masterPrev').disabled=masterOffset===0;$('masterNext').disabled=masterOffset+50>=masterTotal;$('quotePrev').disabled=quoteOffset===0;$('quoteNext').disabled=quoteOffset+50>=quoteTotal;}
function renderRegistry(){if(!registry)return;const c=registry.candidate,i=registry.latestImport;$('registryState').textContent=c?(c.state==='staged'?'已有待导入候选':c.state==='imported'?'候选已导入':'候选已回退'):'尚未获取候选';$('registryCoverage').textContent=c?'现行沪 '+c.coverage.SH+' / 深 '+c.coverage.SZ+' / 北 '+c.coverage.BJ+'；退市登记 '+c.delistedCount+' 条（候选）':i?'上次导入 沪 '+i.coverage.SH+' / 深 '+i.coverage.SZ+' / 北 '+i.coverage.BJ+'；退市登记 '+i.delistedCount+' 条':'';$('registryNotes').textContent=(c?.notes||[]).join('；')+(i?'；最近导入 '+date(i.at)+' · '+i.state:'')+(registry.lastError?'；最近获取失败：'+registry.lastError:'');controls();}
function render(){if(!state)return;const p=state.providers.find(p=>p.provider==='sina'),snapshot=!!state.session?.snapshotKind;$('masterCount').textContent=state.masterCount;$('targetCount').textContent=state.collection.targetCount;$('freshLabel').textContent=snapshot?'主源休市快照 / 目标':'主源新鲜覆盖 / 目标';$('freshCount').textContent=(snapshot?p.targetSnapshots:p.targetFresh)+' / '+state.collection.targetCount;$('coverage').textContent=p.saved+' / '+state.masterCount;$('accepted').textContent=state.collection.lastRound?.accepted??'—';$('consumers').textContent=state.consumers.length;$('scope').textContent=state.masterScope;$('collectionState').textContent=state.collection.running?'自动采集中':state.collection.active?'单轮获取中':'未运行';
$('collectionNote').textContent=[state.collection.notice,'自动采集轮间隔 '+state.collection.effectiveIntervalMs/1000+' 秒',state.collection.lastError].filter(Boolean).join(' · ');
if(!configShown)showTargets();
renderProgress(state.collection.progress,p,snapshot);
$('providerSummary').innerHTML=state.providers.map(p=>'<span>'+esc(({sina:'新浪',tencent:'腾讯',eastmoney:'东方财富（模拟盘备用）'})[p.provider]||p.provider)+' · 目标新鲜 '+p.targetFresh+'/'+state.collection.targetCount+' · 休市快照 '+(p.targetSnapshots||0)+' · 过期缓存 '+p.stale+'</span>').join('');table('consumerTable',['消费者','已转发批次','最近接收','异常'],state.consumers.map(c=>[esc(c.id),c.delivered,esc(date(c.lastAt)),esc(c.lastError||'无')]));$('capabilities').textContent=JSON.stringify({capabilities:state.capabilities,storage:state.storage,configurationRevision:state.revision},null,2);renderRegistry();controls();}
async function loadMaster(){const result=await request('master?'+new URLSearchParams({query:$('masterQuery').value,exchange:$('exchange').value,offset:masterOffset,limit:50}));masterTotal=result.total;table('masterTable',['证券 / 名称','交易所 / 板块','上市 / 退市日期','收录状态 / 来源','当前模拟支持'],result.records.map(r=>[esc(r.id)+'<small>'+esc(r.name)+'</small>',esc(r.exchange)+' / '+esc(({main:'主板',star:'科创板',chinext:'创业板',beijing:'北交所'})[r.board]),esc(r.listingDate||'未知')+' / '+esc(r.delistingDate||'未知'),esc(({listed:'已上市（来源声明）',delisted:'已退市（来源声明）',unknown:'待核对'})[r.listingStatus]||r.listingStatus)+'<small>'+esc(({'existing-stock-library':'原股票库导入','manual-unverified':'手工待核对','quote-observed':'报价观测'})[r.metadataSource]||r.metadataSource)+'</small>',/^(688|689|920)/.test(r.code)?'仅供行情观察':r.simulationSupport==='snapshot-model-only'?'仅报价估算模型':'适配器或规则待适配']));$('masterPage').textContent=(masterTotal?masterOffset+1:0)+'—'+Math.min(masterOffset+50,masterTotal)+' / '+masterTotal;controls();}
async function loadQuotes(){const result=await request('quotes?'+new URLSearchParams({provider:$('quoteProvider').value,query:$('quoteQuery').value,offset:quoteOffset,limit:50}));quoteTotal=result.total;table('quoteTable',['证券 / 名称','最新价','累计成交量（股）','源时间','源时间滞后','质量'],result.records.map(q=>[esc(q.securityId)+'<small>'+esc(q.name)+'</small>',Number(q.last).toFixed(2),q.volume_shares.toLocaleString('zh-CN'),esc(date(q.source_time)),q.ageSeconds+'秒','<span class="'+(q.snapshotKind?'snapshot':q.fresh?'ok':'bad')+'">'+(q.snapshotKind==='close'?'休市收盘快照':q.snapshotKind==='break'?'午间休市快照':q.fresh?'新鲜观察报价':'已过期')+'</span><small>非成交资格证明</small>']));$('quotePage').textContent=(quoteTotal?quoteOffset+1:0)+'—'+Math.min(quoteOffset+50,quoteTotal)+' / '+quoteTotal;controls();}
async function loadHistory(){const r=await request('history');table('batchTable',['接收时间','新增 / 重复','拒绝数量','逐来源接受 / 重复 / 拒绝','本地批量落盘耗时','异常原因'],r.batches.map(b=>[esc(date(b.at)),b.accepted+' / '+b.duplicates,b.rejected.length,esc(b.providerResults?.length?b.providerResults.map(p=>p.provider+' '+p.accepted+' / '+p.duplicates+' / '+p.rejected).join('；'):'旧批次未记录逐来源明细'),b.durationMs+'毫秒',esc(b.rejected.slice(0,4).map(r=>r.code+' '+r.reason).join('；')||b.providers.filter(p=>p.error).map(p=>p.provider+' '+p.error).join('；')||'无')]));}
async function refresh({quiet=false,force=false}={}){
  if(reading&&!force)return;
  const ticket=++serial;
  reading=true;
  try{
    const section=document.body?.dataset?.centerSection;
    const [next,nextRegistry]=await Promise.all([request('status'),!section||section==='registry'?request('registry'):Promise.resolve(registry)]);
    if(ticket!==serial)return;
    const revisionChanged=state?.revision!==next.revision;
    const sectionChanged=section!==previousSection;
    previousSection=section;
    const lastPhase=state?.collection.progress?.phase, didQueue=awaitingRound;
    if(next.collection.progress?.phase==='running'||!next.collection.active)awaitingRound=false;
    state=next;registry=nextRegistry;
    if(revisionChanged&&configShown&&!dirty)showTargets();
    render();
    await Promise.all([(!section||section==='registry')&&(!quiet||force||revisionChanged||sectionChanged||!masterTotal)?loadMaster():null,!section||section==='quotes'?loadQuotes():null,!section||section==='batches'?loadHistory():null]);
    if(!quiet)notice('当前分区已刷新，只读缓存，未触发取数');
    else if((lastPhase==='running'||didQueue)&&state.collection.progress && state.collection.progress.phase!=='running')notice($('progressText').textContent+' · 缺失 '+state.collection.progress.failed+' 只',state.collection.progress.phase==='failed');
  }catch(e){if(ticket===serial)notice(e.message,true);}finally{if(ticket===serial)reading=false;}
}
async function edit(fn){if(busy)return;busy=true;controls();try{await fn();await refresh({quiet:true,force:true});}catch(e){notice(e.message+'；结果不明时先刷新核对，请勿盲目重试。',true);}finally{busy=false;controls();}}
$('reload').onclick=()=>refresh();$('searchMaster').onclick=()=>{masterOffset=0;loadMaster().catch(e=>notice(e.message,true));};$('searchQuotes').onclick=()=>{quoteOffset=0;loadQuotes().catch(e=>notice(e.message,true));};$('quoteProvider').onchange=$('searchQuotes').onclick;
for(const [id,kind,direction]of [['masterPrev','master',-1],['masterNext','master',1],['quotePrev','quote',-1],['quoteNext','quote',1]])$(id).onclick=()=>{if(kind==='master'){masterOffset=Math.max(0,masterOffset+direction*50);loadMaster().catch(e=>notice(e.message,true));}else{quoteOffset=Math.max(0,quoteOffset+direction*50);loadQuotes().catch(e=>notice(e.message,true));}};
$('targetExchange').onchange=()=>pickerLabel('targetExchange','loadUniverse');
$('exchange').onchange=()=>pickerLabel('exchange','loadMasterUniverse');
$('loadUniverse').onclick=()=>loadUniverse($('targetExchange').value);
$('loadMasterUniverse').onclick=()=>loadUniverse($('exchange').value);
$('resetTargets').onclick=()=>{
  clearDraft();dirty=false;showTargets();
  $('masterUniverseNote').textContent='已恢复中心名单。载入范围只按交易所选择，忽略搜索条件。';
  notice('已恢复中心名单。');
};
$('targetCodes').oninput=()=>{
  dirty=true;clearDraft();describeTargets(codesFromInput(),true);
  $('universeNote').textContent='已手工修改名单。请核对后再执行采集。';
};
for(const id of ['start','once','pause'])$(id).onclick=()=>edit(async()=>{
  const codes=codesFromInput();
  if(id!=='pause')checkCodes(codes);
  const current=await request('status');
  if(id!=='pause'&&(current.collection.running||current.collection.active))throw Error('中心已有采集任务，请先核对进度。');
  const result=await request(id,{expected_revision:current.revision,...(id==='pause'?{}:{codes})});
  if(id!=='pause'&&!result.error){
    clearDraft();dirty=false;configShown=false;
  }
  awaitingRound=!!result.queued;
  const update=result.center?.collection||result.collection;
  notice(result.queued?'已提交后台采集任务，可查看进度或暂停。':result.error||update?.lastError||update?.notice||'中心操作已完成',!!(result.error||update?.lastError));
});
$('sync').onclick=()=>edit(async()=>{const r=await request('master-sync',{});notice('原股票库已合并：新增 '+r.inserted+'，原采集开关保持不变');});
$('registryFetch').onclick=()=>edit(async()=>{notice('正在读取交易所当前名单和退市记录；候选校验完成前不改主表');registry=await request('registry-fetch',{});renderRegistry();notice('完整候选已通过覆盖和字段校验，请先审阅再导入');});
$('registryImport').onclick=()=>edit(async()=>{if(!registry?.candidate)throw Error('请先获取候选');const current=await request('status'),r=await request('registry-import',{candidate_id:registry.candidate.candidateId,expected_revision:current.revision});registry=await request('registry');notice('名录快照已导入：现行股票 '+r.currentCount+'，退市登记 '+r.delistedCount+'，本次新增 '+r.inserted+'；可按快照编号回退');});
$('registryRollback').onclick=()=>edit(async()=>{const current=await request('status'),snapshot=registry?.latestImport;if(!snapshot?.id)throw Error('没有可回退的导入快照');const r=await request('registry-rollback',{import_id:snapshot.id,expected_revision:current.revision});registry=await request('registry');notice('已回退名录元数据；新证券保留为待核对，报价历史未删除。');});
$('masterForm').onsubmit=e=>{e.preventDefault();edit(async()=>{const current=await request('status');await request('master-upsert',{expected_revision:current.revision,records:[{code:$('newCode').value,name:$('newName').value,exchange:$('newExchange').value,listingDate:$('listingDate').value||null}]});notice('已保存到独立主表，未知信息仍标为待核对');});};
const embedded=!!window.parent&&window.parent!==window;let hostVisible=true;
if(embedded){document.documentElement.classList.add('embedded');const sections=['registry','collector','quotes','consumers','batches'],initial=new URL(window.location.href).searchParams.get('section');if(sections.includes(initial))document.body.dataset.centerSection=initial;window.addEventListener('message',event=>{if(event.source!==window.parent||event.origin!==window.location.origin)return;if(event.data?.type==='market-center:section'&&sections.includes(event.data.section)){const changed=document.body.dataset.centerSection!==event.data.section;document.body.dataset.centerSection=event.data.section;if(changed&&hostVisible&&!busy)refresh({quiet:true});return;}if(event.data?.type!=='market-center:visibility')return;const changed=!hostVisible&&event.data.visible;hostVisible=!!event.data.visible;if(changed&&!busy)refresh({quiet:true});});if(typeof ResizeObserver==='function')new ResizeObserver(()=>window.parent.postMessage({type:'market-center:height',height:Math.ceil(document.body.getBoundingClientRect().height)},window.location.origin)).observe(document.body);window.parent.postMessage({type:'market-center:ready'},window.location.origin);}
window.MarketCenterUI={refresh,render};refresh();setInterval(()=>{if(!document.hidden&&hostVisible&&!busy)refresh({quiet:true});},3000);
})();
