import {collectionCount as count,collectionDailyView,collectionIssueKind} from './collection-model.js';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function mountCollectionWorkspace({root,isVisible=()=>true,readDaily=()=>true,readOverview=()=>false,fetcher=fetch,setPoll=setInterval}={}){
  if(!root?.querySelector('[data-workspace="connection"]'))return;
  const field=name=>root.querySelector(`[data-workspace="${name}"]`),set=(name,value)=>{const node=field(name);if(node)node.textContent=value;};
  let reading=false;
  function acceptDaily(status){
    const v=collectionDailyView(status),checked=v.checked||'待确认',target=v.target||'待确认',publishedDate=v.publishedDate||'未发布';
    const dateLabel=v.usingSaved?'已保存核验':v.running?'本轮核验目标':'最近核验';
    set('daily-state',v.state);set('daily-summary',v.running?`已检查 ${count(v.coverage.processed)} / ${count(v.total)} 只 · 通过 ${count(v.fresh)} 只 · 已发现异常 ${count(v.held)} 只`:`核验通过 ${count(v.fresh)} / ${count(v.total)} 只 · 待处理 ${count(v.held)} 只`);
    set('daily-dates',`${dateLabel}：${checked}；当前目标：${target}${v.previous?'（尚待更新）':''}`);
    set('daily-progress',v.usingSaved?`当前复核${v.taskRunning?'进行中':'等待恢复'}：已检查 ${count(v.taskCoverage.processed)} / ${count(v.taskCoverage.total)} 只；上方为已保存的完整轮次结果。`:'核验结果与采集进度分别保存，重新复核不会清空已有历史。');
    const backup=status.daily_bundle;
    set('daily-backup',backup?.state==='saved'?`自动数据包：${backup.target} · ${count(backup.stocks)}只 · ${(backup.bytes/1048576).toFixed(2)} MiB；随仓库推送分发。`:backup?.state==='building'?'自动数据包：正在归档已完成核验的数据。':backup?.state==='failed'?'自动数据包：'+backup.message:'自动数据包：等待首次归档，已有行情文件保留。');
    set('publication-state',count(v.published)+' 只已发布');set('publication-summary',`发布数据日 ${publishedDate} · 首屏最多100只，其余可搜索载入`);
    set('stock-scope',`全市场日K范围：${count(v.pool)}只；已发布 ${count(v.published)}只（${publishedDate}）。日K自选影响下轮核验顺序；分时配置暂存。`);
    set('focus-pool',count(v.pool)+' 只');
    const policy=status.fetch_policy,next=status.next_fetch_policy;
    set('focus-policy',policy?.applied?`${policy.effective_workers} 并发${policy.state==='canary'?' · 小批验证':policy.state==='fallback'?' · 已回退':''}`:next?'下轮 2 → '+next.requested_workers+' 并发':'当前任务保持原设置');
    set('focus-policy-note',policy?.applied?`已实测 ${count(policy.canary_verified)} 只；全局请求间隔不低于 ${policy.global_interval_seconds} 秒。`:'当前日更不中断；新策略先验证20只，再评估升档，来源报错即回退。');
    set('asset-target',count(v.pool)+' 只');set('asset-published',count(v.published)+' 只');set('asset-held',count(v.held)+' 只');
    set('asset-dates',`当前目标交易日 ${target} · ${dateLabel} ${checked} · 最近发布数据日 ${publishedDate}`);
    const rows=v.issues,gaps=rows.filter(row=>collectionIssueKind(row,checked)==='日期缺口'),conflicts=rows.filter(row=>collectionIssueKind(row,checked)==='来源差异');
    set('quality-date',`${dateLabel}数据日 ${checked} · 当前目标 ${target} · ${v.state}`);
    set('quality-fresh',count(v.fresh)+' 只');set('quality-held',count(v.held)+' 只');set('quality-gaps',count(gaps.length)+' 只');set('quality-conflicts',count(conflicts.length)+' 只');
    set('quality-note',`下方为接口保留的最近${rows.length}项记录（最多20项）；待处理总数以上方计数为准。日期缺口、来源差异与请求失败分别处理，历史可读不等于本轮已通过。`);
    const body=field('quality-rows');if(body)body.innerHTML=rows.length?rows.map(row=>{
      const kind=collectionIssueKind(row,checked),evidence=[row.reason,...(row.provider_errors||[]),...(row.conflicts||[]).map(c=>(c.date||'')+' '+(c.reason||'')),row.evidence?'证据：'+row.evidence:''].filter(Boolean);
      return `<tr><td><strong>${esc(row.code)}</strong><br><small>${esc(row.name)}</small></td><td><span class="collection-badge">${esc(kind)}</span></td><td>${esc(row.data_date||'无有效记录')}</td><td><details><summary>查看原因与依据</summary>${evidence.map(text=>'<p>'+esc(text)+'</p>').join('')}</details></td></tr>`;
    }).join(''):`<tr><td colspan="4" class="collection-empty">${v.running?'本轮仍在核验，已检查记录中暂未列出异常；未检查股票不能当作通过。':'最近轮次没有列出的异常；是否已达到当前目标仍以核验日期和状态为准。'}</td></tr>`;
  }
  async function request(path){const response=await fetcher(path,{cache:'no-store',signal:AbortSignal.timeout(10000)});if(!response.ok)throw Error(response.status===401?'登录已失效':'状态暂不可读');return response.json();}
  async function refresh(){
    if(reading||!isVisible())return;reading=true;
    const jobs=[['health','/market-data-api/service/health']];if(readDaily())jobs.push(['daily','/market-data-api/all-market']);
    if(readOverview())jobs.push(['intraday','/market-data-api/intraday/status?light=1'],['center','/market-center/api/status']);
    try{
      const results=await Promise.allSettled(jobs.map(([,path])=>request(path)));
      results.forEach((result,index)=>{
        const name=jobs[index][0];if(result.status!=='fulfilled'){if(name==='health')set('connection',result.reason.message);if(name==='intraday')set('intraday-state','分路状态暂不可读');if(name==='center')set('center-state','共享报价状态暂不可读');if(name==='daily')set('quality-note',result.reason.message+'；保留此前显示，请核对最近读取时间。');return;}
        const data=result.value;if(name==='daily')acceptDaily(data);if(name==='health')set('connection',data.ok?'后台连接正常':'后台状态需检查');
        if(name==='intraday'){const context=({non_trading_day:'休市日',after_hours:'收盘后',pre_market:'盘前',trading:'交易时段',morning:'上午交易时段',afternoon:'下午交易时段',lunch_break:'午间休市'})[data.current_context]||'以后台时段判定为准';set('intraday-state',data.automatic_enabled?'分路自动采集已开启':'分路自动采集已暂停');set('intraday-summary',`当前时段：${context}；报价与分钟的覆盖和源时刻请在对应任务中分别查看。`);}
        if(name==='center'){set('center-state',data.collection?.running?'共享自动采集中':data.collection?.active?'共享单轮执行中':'共享自动任务未运行');set('center-summary',`共享目标 ${count(data.collection?.targetCount)}只；接收方 ${Array.isArray(data.consumers)?count(data.consumers.length):'—'}个。缓存覆盖不等于当前新鲜报价。`);}
      });
      set('read-time','状态读取 '+new Date().toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}));
    }finally{reading=false;}
  }
  const timer=setPoll(refresh,15000);timer?.unref?.();return{refresh,acceptDaily};
}
