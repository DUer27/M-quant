const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const count=value=>Number(value||0).toLocaleString('zh-CN');
const localTime=value=>new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(value));
const columnLabels={time:'日期 / 时间',open:'开盘价',high:'最高价',low:'最低价',close:'收盘价',volume:'成交量（来源单位）',amount:'成交额（来源单位）',source:'数据来源',adjust:'复权口径'};
export function renderHistoryRows(rows){
  if(!rows.length)return '<tr><td colspan="7" class="history-empty">当前筛选没有已建档数据。请检查本机库存；这不代表对应年份没有市场交易。</td></tr>';
  return rows.map(row=>`<tr><td><strong>${esc(row.code)} ${esc(row.name)}</strong><small>${esc(row.location_label)}</small></td><td>${row.frequency==='1m'?'分钟候选':'日线'}<small>${esc(row.adjust_label)}</small></td><td>${esc(row.first_date||'—')}<br>${esc(row.last_date||'—')}</td><td>${count(row.filtered_rows??row.range_rows??row.rows)}<small>${row.filtered_rows===undefined?'管理范围内':'所选年份'} · 全数据集 ${count(row.rows)} 条</small></td><td>${esc(row.source||'来源未识别')}<small>${esc(row.unit_note||'单位待核验')}</small></td><td><span class="history-pill" data-tone="${row.issues?.length?'attention':'observed'}">${row.issues?.length?'存在待处理项目':'已发现真实记录'}</span><small>${esc(row.issues?.join('；')||'日历、历史状态与公司行动尚待完整核验')}；未放行回测</small></td><td><button type="button" data-history-dataset="${esc(row.id)}">查看记录</button></td></tr>`).join('');
}
export function renderBackfillSummary(data){
  const active=(data.active||[]).map(stock=>`${stock.code} ${stock.name}`).join('、');
  return `<strong>已处理 ${count(data.processed)} / ${count(data.total)} 只（${esc(data.percent||0)}%）</strong><span>已取得行情 ${count(data.downloaded)} 只 · ${count(data.rows)} 条 · 区间停牌状态 ${count(data.nontrading)} 只 · 失败 ${count(data.failed)} 只 · 断点复用 ${count(data.reused)} 只</span><span>2009年已取得 ${count(data.years?.['2009'])} 条 · 实际截止 ${esc(data.actual_end||'待交易日历确认')}${active?' · 当前 '+esc(active):''}</span><span>起止边界待核对 ${count(data.boundary_pending)} 只 · 备用来源补入 ${count(data.supplement_rows)} 条 · 异常隔离 ${count(data.quarantined_rows)} 条（来源与成交量单位分开保存）</span>${data.verification?`<span>已核对 ${count(data.verification.verified_files)} 个行情文件指纹 · 文件完整性问题 ${count(data.verification.integrity_errors)} 项</span>`:''}`;
}
export function renderBackfillReport(data){
  const list=(items,render)=>items?.length?items.map(row=>`<li>${render(row)}</li>`).join(''):'<li>无</li>';
  const identity=row=>`${esc(row.code)} ${esc(row.name)}`;
  return `<p>行情文件已核对 ${count(data.summary?.verified_files)} 个；完整性问题 ${count(data.integrity_issues?.length)} 项；异常隔离 ${count(data.summary?.quarantined_rows)} 条。</p>
    <h4>来源未返回记录 ${count(data.failed?.length)} 只</h4><ul>${list(data.failed,row=>`${identity(row)}：${esc((row.errors||[]).map(error=>error.reason).join('；'))}`)}</ul>
    <h4>区间停牌状态 ${count(data.nontrading?.length)} 只（平移报价未计入成交行情）</h4><ul>${list(data.nontrading,row=>`${identity(row)}：${esc(row.first_date)}—${esc(row.last_date)}，逐日来源状态 ${count(row.status_records)} 条。`)}</ul>
    <h4>已确认的非股票品种，原文件保留</h4><ul>${list(data.excluded,row=>`${identity(row)}：已按发行公告确认为可转债，排除出股票库存。`)}</ul>
    <h4>异常记录隔离</h4><ul>${list(data.quarantine,row=>`${identity(row)}：隔离 ${count(row.rows)} 条异常来源记录，其余真实日期保留。`)}</ul>
    <h4>文件完整性问题</h4><ul>${list(data.integrity_issues,row=>`${identity(row)}：${esc(row.reason)}`)}</ul>
    <h4>起止边界待核验 ${count(data.boundary_total)} 只（最多显示前100项）</h4><ul>${list(data.boundary_issues,row=>`${identity(row)}：真实区间 ${esc(row.first_date)}—${esc(row.last_date)}；预期起点 ${esc(row.expected_first||'待核验')}，需核验历史停牌/退市与来源深度。`)}</ul>`;
}
export function mountHistoryData({isVisible=()=>true}={}){
  const root=document.querySelector('#history-data-panel');if(!root)return;
  const scope=document.querySelector('#data-collection-view')||root;
  const field=name=>scope.querySelector(`[data-history="${name}"]`);
  let page=1,revision=null,loading=false,requestNumber=0,poll=null,backfillPoll=null,backfillLoading=false,lastBackfillState=null;
  for(let year=2009;year<=2026;year++){const option=document.createElement('option');option.value=String(year);option.textContent=String(year);field('year').append(option);}
  const message=(text,tone='')=>{field('message').textContent=text;field('message').dataset.tone=tone;};
  async function request(path='',body){const response=await fetch('/market-data-api/history-catalog'+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:undefined);const data=await response.json();if(!response.ok)throw Error(data.error||`请求失败（${response.status}）`);return data;}
  async function backfillRequest(action){const response=await fetch('/market-data-api/history-backfill',action?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action})}:undefined);const data=await response.json();if(!response.ok)throw Error(data.error||`请求失败（${response.status}）`);return data;}
  async function refreshBackfill(){
    if(!isVisible()){if(backfillPoll){clearInterval(backfillPoll);backfillPoll=null;}return;}
    try{const data=await backfillRequest();
      const terminalTransition=lastBackfillState&&lastBackfillState!==data.state&&['finished','partial'].includes(data.state);lastBackfillState=data.state;if(terminalTransition)setTimeout(refresh,500);
      field('backfill-state').textContent=({not_started:'尚未开始',preparing:'准备中',running:'正在下载',verifying:'文件指纹核验中',pausing:'正在暂停',paused:'已暂停',interrupted:'已中断，可继续',finished:'本轮下载结束，待历史状态核验',partial:'本轮结束，存在待处理项目',failed:'任务失败'})[data.state]||data.state;
      field('backfill-summary').innerHTML=renderBackfillSummary(data);field('backfill-progress').value=data.percent||0;
      field('backfill-note').textContent=`${data.message||''} ${data.note} 年度库存为最近一次已完成清单，下载计数实时更新。`;
      field('backfill-resume').disabled=Boolean(data.running)||backfillLoading;field('backfill-pause').disabled=!data.running||data.state==='pausing'||backfillLoading;
      field('backfill-errors').innerHTML=data.recent_failures?.length?data.recent_failures.map(row=>`<li>${esc(row.code)} ${esc(row.name)}：${esc((row.errors||[]).map(error=>`${error.source||'来源'} ${error.reason}`).join('；'))}</li>`).join(''):'<li>本轮暂无失败项目记录。</li>';
      if(!backfillPoll)backfillPoll=setInterval(()=>{if(!document.hidden)refreshBackfill();},5000);
    }catch(error){field('backfill-state').textContent='状态读取失败：'+error.message;}
  }
  function query(){return new URLSearchParams({year:field('year').value,frequency:field('frequency').value,adjust:field('adjust').value,q:field('search').value,page:String(page)});}
  async function refresh(){
    if(!isVisible())return;
    refreshBackfill();
    const requestId=++requestNumber;
    try{
      const data=await request('?'+query());if(requestId!==requestNumber)return;revision=data.config.version;
      if(document.activeElement!==field('start'))field('start').value=data.config.start.slice(0,4);
      if(document.activeElement!==field('end'))field('end').value=data.config.end.slice(0,4);
      field('cutoff').textContent=`当前检查上限 ${data.effective_end||'待核验'} · ${data.cutoff_note}`;
      field('cards').innerHTML=[['管理目标',`${data.config.start.slice(0,4)}—${data.config.end.slice(0,4)}`,'目标年份不代表实际覆盖'],['已建档股票',count(data.summary.stocks),'仅本次检查范围'],['库存记录',count(data.summary.rows),'不同来源和口径分别计数'],['正式回测准入','待核验','未将库存数量作为可回测证明']].map(([name,value,note])=>`<div class="history-card"><span>${name}</span><strong>${value}</strong><small>${note}</small></div>`).join('');
      field('years').innerHTML=data.years.map(year=>`<button type="button" data-history-year="${year.year}" ${year.state==='outside_target'?'disabled':''} aria-pressed="${field('year').value===String(year.year)}" data-state="${year.rows?'observed':'unknown'}"><strong>${year.year}</strong><span>${year.state==='outside_target'?'不在当前管理范围':year.rows?`${count(year.stocks)}只 · ${count(year.rows)}条`:(data.audit?'本次未发现记录':'尚未检查')}</span></button>`).join('');
      field('errors').innerHTML=data.audit?.errors.length?data.audit.errors.slice(0,50).map(error=>`<li>${esc(error.location)} ${esc(error.file||'')}：${esc(error.reason)}</li>`).join('')+(data.audit.errors.length>50?'<li>仅展示前50项，完整问题包含在导出清单中。</li>':''):'<li>本次没有报告文件级错误；这不代表历史交易日覆盖或回测条件已完整。</li>';
      field('rows').innerHTML=renderHistoryRows(data.datasets);
      field('page').textContent=`第 ${data.page} / ${data.pages} 页 · ${count(data.total)}个数据集`;
      field('previous').disabled=data.page<=1;field('next').disabled=data.page>=data.pages;
      const running=data.job.state==='running';field('audit').disabled=running||loading;field('backfill-audit').disabled=running||loading;field('cancel').disabled=!running;
      field('progress').hidden=!running;
      if(running)field('progress').innerHTML=`本机库存检查：${count(data.job.processed)} / ${count(data.job.total)}个文件 · ${esc(data.job.current||'正在发现文件')}<progress max="${Math.max(data.job.total,1)}" value="${data.job.processed}"></progress>`;
      field('requirements').innerHTML=data.requirements.map(item=>`<div class="history-requirement"><strong>${esc(item.label)}</strong><span>${esc(item.status)}</span></div>`).join('');
      field('storage').textContent=`${data.storage.description} 清单位置：${data.storage.catalog_path}`;
      const note=data.audit?data.note.replace(data.audit.completed_at,localTime(data.audit.completed_at)+'（北京时间）'):data.note;
      if(!loading)message((data.job.message||'')+' '+note+(data.audit?.scope_changed?' 股票管理库版本已变化，请重新检查。':''),data.job.state==='failed'?'error':'');
      if(running&&!poll)poll=setInterval(refresh,1500);if(!running&&poll){clearInterval(poll);poll=null;}
    }catch(error){if(requestId===requestNumber)message('目录读取失败：'+error.message,'error');}
  }
  async function action(body){loading=true;field('audit').disabled=true;let failure=null,success=null;try{const data=await request('',body);success=data.message;}catch(error){failure=error.message;}finally{loading=false;await refresh();if(failure)message(failure,'error');else if(success)message(success);}}
  field('refresh').addEventListener('click',refresh);
  for(const name of ['resume','pause'])field('backfill-'+name).addEventListener('click',async()=>{backfillLoading=true;field('backfill-resume').disabled=true;field('backfill-pause').disabled=true;try{const result=await backfillRequest(name);message(result.message);}catch(error){message(error.message,'error');}finally{backfillLoading=false;await refreshBackfill();}});
  field('backfill-audit').addEventListener('click',()=>action({action:'audit',scope:'local',expected_version:revision}));
  field('backfill-report').addEventListener('click',async()=>{try{const response=await fetch('/market-data-api/history-backfill/report');const data=await response.json();if(!response.ok)throw Error(data.error||'核验清单读取失败');field('backfill-review').hidden=false;field('backfill-review').open=true;field('backfill-review-content').innerHTML=renderBackfillReport(data);}catch(error){message(error.message,'error');}});
  field('target-form').addEventListener('submit',event=>{event.preventDefault();action({action:'configure',start:field('start').value+'-01-01',end:field('end').value+'-12-31',expected_version:revision});});
  field('audit').addEventListener('click',()=>action({action:'audit',scope:field('scope').value,expected_version:revision}));
  field('cancel').addEventListener('click',()=>action({action:'cancel'}));
  field('filter-form').addEventListener('submit',event=>{event.preventDefault();page=1;refresh();});
  for(const name of ['year','frequency','adjust'])field(name).addEventListener('change',()=>{page=1;refresh();});
  field('reset').addEventListener('click',()=>{field('year').value='all';field('frequency').value='all';field('adjust').value='all';field('search').value='';page=1;refresh();});
  field('years').addEventListener('click',event=>{const button=event.target.closest('[data-history-year]');if(button){field('year').value=button.dataset.historyYear;page=1;refresh();}});
  field('previous').addEventListener('click',()=>{page=Math.max(1,page-1);refresh();});field('next').addEventListener('click',()=>{page++;refresh();});
  field('rows').addEventListener('click',async event=>{const button=event.target.closest('[data-history-dataset]');if(!button)return;try{const data=await request('/preview?'+new URLSearchParams({id:button.dataset.historyDataset,year:field('year').value}));field('preview').open=true;field('preview-title').textContent=`${data.code} ${data.name} · 真实记录预览，最多50行 · ${data.note}`;const keys=data.columns;field('preview-rows').innerHTML=data.rows.length?`<table><thead><tr>${keys.map(key=>`<th>${esc(columnLabels[key]||key)}</th>`).join('')}</tr></thead><tbody>${data.rows.map(row=>`<tr>${keys.map(key=>`<td>${esc(key==='adjust'?({none:'不复权',qfq:'前复权',hfq:'后复权'})[row[key]]||row[key]:row[key])}</td>`).join('')}</tr>`).join('')}</tbody></table>`:'<p>所选年份没有可预览记录。</p>';}catch(error){message(error.message,'error');}});
  field('export').addEventListener('click',async()=>{try{const data=await request('/export?'+query());const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download='m-quant-history-coverage.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(error){message(error.message,'error');}});
  return {refresh,filterByCode(code){if(!/^\d{6}$/.test(code))return;field('search').value=code;page=1;return refresh();}};
}
