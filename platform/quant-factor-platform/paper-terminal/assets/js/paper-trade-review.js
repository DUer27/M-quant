// Read-only trade review inside the strategy workspace.
(() => {
  'use strict';
  const endpoint='/paper/api/desk/auto-review';
  const instances=new WeakMap();
  const empty='—';
  const array=value=>Array.isArray(value)?value:[];
  const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const normalize=value=>String(value??'').normalize('NFKC').toLowerCase().trim();
  const num=(n,d=2)=>Number.isFinite(n)?n.toLocaleString('zh-CN',{minimumFractionDigits:d,maximumFractionDigits:d}):empty;
  const money=n=>Number.isFinite(n)?num(n)+' 元':empty;
  const shares=n=>Number.isFinite(n)?num(n,0)+' 股':empty;
  const px=n=>Number.isFinite(n)?n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:4}):empty;
  const stamp=t=>t?(/^\d{4}-\d{2}-\d{2}$/.test(t)?esc(t):Number.isFinite(Date.parse(t))?esc(new Date(t).toLocaleString('sv-SE',{timeZone:'Asia/Shanghai',hour12:false})):empty):empty;
  const date=t=>t?(/^\d{4}-\d{2}-\d{2}$/.test(t)?t:Number.isFinite(Date.parse(t))?new Date(t).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'}):''):'';
  const tag=(text,tone)=>'<span class="ptr-tag" data-tone="'+esc(tone||'neutral')+'">'+esc(text)+'</span>';
  const signed=n=>Number.isFinite(n)?'<span class="'+(n>0?'sw-up':n<0?'sw-down':'')+'">'+(n>0?'+':'')+money(n)+'</span>':empty;
  const section=(title,body,wide)=>'<section class="ptr-section'+(wide?' ptr-wide':'')+'"><h4>'+esc(title)+'</h4><div>'+body+'</div></section>';
  const table=(header,data)=>'<div class="sw-scroll ptr-receipt" tabindex="0" role="region" aria-label="模拟成交明细"><table><thead><tr>'+header.map(h=>'<th scope="col">'+esc(h)+'</th>').join('')+'</tr></thead><tbody>'+data.map(row=>'<tr>'+row.map(cell=>'<td>'+cell+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
  const filters={all:'全部案例',profit:'盈利案例',loss:'亏损案例',risk:'预算超限',open:'持仓中'};
  const labels={selected:'选中买入',buy:'买入候选',sell:'卖出候选',order:'委托',filled:'成交',held:'收盘持仓',skipped:'未触发'};
  const side=value=>value==='sell'?tag('卖出','sell'):value==='buy'?tag('买入','buy'):empty;
  const closed=item=>item.status==='closed'||item.closed===true;
  const statusTone=status=>({passed:'pass',selected:'buy',candidate:'buy',filled:'pass',held:'neutral',warning:'warning',failed:'fail',missing:'warning',skipped:'neutral',error:'fail',gain:'gain',loss:'loss'})[status]||'neutral';
  const content=state=>state.host.querySelector('[data-ptr="content"]');

  function setStatus(state,message,error){
    const el=state.host.querySelector('[data-ptr="status"]');if(!el)return;
    el.textContent=message||'';el.classList.toggle('ptr-error',!!error);
  }
  function queryParams(state,extra){
    const params=new URLSearchParams(Object.assign({mode:state.mode,account_id:state.accountId},extra||{}));
    return endpoint+'?'+params.toString();
  }
  async function read(state,extra,controller){
    const timer=setTimeout(()=>controller.abort('timeout'),20000);
    try{
      const res=await fetch(queryParams(state,extra),{method:'GET',cache:'no-store',signal:controller.signal});
      if(res.status===401||res.headers?.get('content-type')?.includes('text/html'))throw Error('请重新登录平台后刷新复盘。');
      const data=await res.json().catch(()=>null);
      if(res.status===404&&!extra.case_id&&!extra.code)throw Error('当前服务未加载复盘接口，请重启 M-quant 并刷新页面。');
      if(!res.ok)throw Error(data?.error||data?.message||'读取复盘失败，请重试。');
      return data;
    }catch(error){if(controller.signal.reason==='timeout')throw Error('复盘读取超时，请点击“刷新复盘”重试。');throw error;}
    finally{clearTimeout(timer);}
  }
  function stockMatches(item,query){
    const terms=normalize(query).split(/\s+/).filter(Boolean);
    return terms.every(term=>{
      const bare=term.match(/^(?:sh|sz|bj)?(\d{6})(?:\.(?:sh|sz|bj))?$/)?.[1];
      if(bare)return normalize(item.code).replace(/^(?:sh|sz|bj)/,'').replace(/\.(?:sh|sz|bj)$/,'')===bare;
      return [item.code,item.name].some(field=>normalize(field).includes(term));
    });
  }
  const category=(item,key)=>key==='all'||key==='open'&&!closed(item)||key==='profit'&&closed(item)&&item.netPnl>0||
    key==='loss'&&closed(item)&&item.netPnl<0||key==='risk'&&item.riskExceeded===true;

  const field=(state,name)=>state.host.querySelector(`[data-ptr="${name}"]`);
  function makeShell(state){
    const {host,monitor}=state;
    host.innerHTML=`<section class="sw-card ptr-panel" aria-label="${monitor?'逐日行情与信号记录':'交易案例复盘'}">
      <div class="sw-row"><h3>${monitor?'逐日行情与信号记录':'交易案例复盘'}</h3><div class="sw-tools">
      ${monitor?'<button type="button" data-ptr="open" class="sw-pick">查看该股复盘 →</button>':''}
      <button type="button" data-ptr="reload" class="sw-text">刷新${monitor?'信号':'复盘'}</button></div></div>
      <p>${monitor?'按交易日核对入选、候选、委托和成交。点击监控表中的“查看信号”可定位股票。':'按首次买入到全部卖出划分案例，未平仓的持仓单列。数据来自当前模拟账户。'}</p>
      <div class="ptr-controls${monitor?' ptr-monitor':''}">
      <label>搜索股票名称或代码<input type="search" data-ptr="query" placeholder="输入名称或完整代码" autocomplete="off"></label>
      <label>股票<select data-ptr="security" aria-label="选择股票查看逐日信号"></select></label>
      ${monitor?'':'<label>交易案例<select data-ptr="choice" aria-label="选择交易案例"></select></label>'}</div>
      ${monitor?'':`<div class="ptr-filters" role="group" aria-label="交易案例分类">${Object.entries(filters).map(([key,label])=>`<button type="button" data-ptr="filter" data-filter="${key}" aria-pressed="${key==='all'}">${label} <span>0</span></button>`).join('')}</div>`}
      <div class="ptr-date-controls"><label>行情开始日期<input type="date" data-ptr="start"></label><label>行情结束日期<input type="date" data-ptr="end"></label>
      <button type="button" data-ptr="range">应用日期范围</button><button type="button" data-ptr="reset" class="sw-text">恢复默认</button>
      ${monitor?'':'<small>日期只筛选行情图和逐日记录，盈亏按完整案例核算。</small>'}</div>
      <div class="ptr-status" data-ptr="status" role="status" aria-live="polite"></div><div class="ptr-content" data-ptr="content"></div></section>`;
  }
  function factList(items){
    return '<ul class="ptr-rows">'+array(items).map(row=>{
      const label={passed:'通过',selected:'入选',warning:'注意',failed:'未通过',skipped:'未触发'}[row.status];
      const value=row.value??'未留存';
      const amount=/^(净盈亏|平仓收益率|已实现盈亏|未实现盈亏|按当前报价合计盈亏)$/.test(row.label)?parseFloat(value):NaN;
      const emphasis=Number.isFinite(amount)&&amount!==0?(amount>0?'gain':'loss'):
        /^(次日开盘测算数量|首笔实际成交|入选或买入理由|最近的卖出原因|本案例剩余股数|测算含费金额)$/.test(row.label)&&value!=='未留存'?'key':'';
      return `<li${emphasis?` data-emphasis="${emphasis}"`:''}><span>${esc(row.label)}</span><b${value==='未留存'?' class="ptr-muted"':''}>${esc(value)}</b>${label&&label!==value?tag(label,statusTone(row.status)):''}</li>`;
    }).join('')+'</ul>';
  }
  function facts(part){
    return (part?.note?`<p class="ptr-muted">${esc(part.note)}</p>`:'')+factList(part?.items);
  }
  function signalCards(items){
    return array(items).map(row=>{
      const direction=row.side||(['buy','sell'].includes(row.kind)?row.kind:'');
      const tone=row.kind==='selected'?'selected':row.kind==='skipped'?'neutral':direction||'neutral';
      const title=row.kind==='selected'?'选中入池':row.label||labels[row.kind]||row.kind;
      const info=[row.rank!=null?'排名 '+row.rank:null,row.weight!=null?'目标权重 '+num(Number(row.weight)*100)+'%':null,
        row.score!=null?'评分 '+num(row.score):null,row.cap!=null?'保护价 '+px(row.cap):null,row.reserve!=null?'预留 '+money(row.reserve):null].filter(Boolean);
      const values=Object.entries(row.values||{}).map(([key,value])=>({label:key,value:typeof value==='number'?num(value,4):value}));
      const checks=array(row.checks);
      const extra=checks.length||values.length?`<details><summary>选股条件与因子</summary>${factList([...checks,...values])}</details>`:'';
      return `<article class="ptr-signal" data-kind="${esc(row.kind)}" data-side="${esc(direction)}"><div>${tag(title,tone)}
        ${row.qty!=null?`<b>${shares(row.qty)}</b>`:''}${row.price!=null?`<b>${px(row.price)} 元</b>`:''}
        ${row.time?`<time>${stamp(row.time)}</time>`:''}</div>${row.reason?`<p>${esc(row.reason)}</p>`:''}
        ${info.length?`<small>${esc(info.join(' · '))}</small>`:''}${extra}</article>`;
    }).join('')||'<span class="ptr-muted">无留存信号</span>';
  }
  function dailyRows(daily){
    const list=array(daily?.rows);
    if(!list.length)return '<div class="sw-empty">所选时段没有行情或信号记录，可恢复默认日期后再查看。</div>';
    const body=list.map(row=>{
      const signals=array(row.signals);
      const tone=signals.some(s=>s.kind==='selected')?'selected':signals.find(s=>['buy','sell'].includes(s.kind))?.kind;
      const quote=row.quote?`${px(row.quote.price)} 元 · ${esc(row.quote.source||'扫描报价')}<small>${stamp(row.quote.time)}</small>`:empty;
      return `<tr${tone?` data-tone="${tone}"`:''}><th scope="row">${esc(row.date)}</th>
        <td><div class="ptr-day-signals">${signalCards(signals)}</div></td>
        <td>${px(row.open)} / ${px(row.close)}<small>高 ${px(row.high)} · 低 ${px(row.low)}</small></td>
        <td>${px(row.ma20)} / ${px(row.ma60)}</td><td>${num(row.volume,2)}</td>
        <td>${quote}${row.source?`<small>日线 · ${esc(row.source)}</small>`:''}</td></tr>`;
    }).join('');
    return `<div class="sw-scroll ptr-daily" tabindex="0" role="region" aria-label="逐日行情与信号记录"><table><thead><tr>
      <th>日期</th><th>信号与交易事件</th><th>开盘 / 收盘</th><th>20 日线 / 60 日线</th><th>成交量（手）</th><th>扫描报价与来源</th>
      </tr></thead><tbody>${body}</tbody></table></div><p class="ptr-muted">${esc(daily.note)}</p>`;
  }
  const chartRows=daily=>array(daily?.rows).filter(row=>Number.isFinite(row.close)).sort((a,b)=>a.date.localeCompare(b.date));
  function chart(daily,detail){
    const rows=chartRows(daily);
    if(rows.length<2)return '<div class="sw-empty">此范围内不足两根本地日线，可在逐日记录中核对报价与成交。</div>';
    const series=[['close','收盘','#176db9'],['ma20','20 日均线','#7958b9'],['ma60','60 日均线','#b27b24']].filter(([key])=>rows.some(row=>Number.isFinite(row[key])));
    const byDay=new Map(rows.map((row,i)=>[row.date,i]));
    const fills=array(detail?.holding?.records).filter(t=>byDay.has(t.date)&&Number.isFinite(t.price)&&['buy','sell'].includes(t.side));
    const values=rows.flatMap(row=>series.map(([key])=>row[key])).concat(fills.map(t=>t.price)).filter(Number.isFinite);
    const min=Math.min(...values),max=Math.max(...values),pad=(max-min||1)*.08;
    const x=i=>(10+980*i/(rows.length-1)).toFixed(2),y=value=>(225-210*(value-min+pad)/(max-min+2*pad)).toFixed(2);
    const lines=series.map(([key,,color])=>{
      let pen='M';
      const path=rows.map((row,i)=>{
        if(!Number.isFinite(row[key])){pen='M';return '';}
        const point=pen+x(i)+','+y(row[key]);pen='L';return point;
      }).join(' ');
      return `<path data-line="${key}" d="${path.trim()}" fill="none" stroke="${color}" stroke-width="${key==='close'?2.5:1.6}" vector-effect="non-scaling-stroke"/>`;
    }).join('');
    const marks=fills.map(row=>`<circle cx="${x(byDay.get(row.date))}" cy="${y(row.price)}" r="6" stroke="white" stroke-width="1.5" fill="${row.side==='buy'?'#c13446':'#087b5e'}"><title>${esc(row.date)} ${esc(row.label)} ${px(row.price)} 元</title></circle>`).join('');
    return `<div class="ptr-chart"><div class="ptr-chart-labels"><span>${esc(rows[0].date)}</span><span>价格范围 ${px(min)} – ${px(max)} 元</span><span>${esc(rows.at(-1).date)}</span></div>
      <svg viewBox="0 0 1000 240" preserveAspectRatio="none" role="img" aria-label="逐日收盘与均线"><path d="M0 20H1000 M0 120H1000 M0 220H1000" stroke="#dce8f3" stroke-dasharray="5 5" fill="none"/>
        ${lines}<line data-ptr="guide" x1="990" x2="990" y1="0" y2="240" stroke="#7893ab" stroke-dasharray="5 5"/>${marks}</svg>
      <div class="ptr-legend">${series.map(([,label,color])=>`<span><i style="border-color:${color}"></i>${label}</span>`).join('')}
      ${fills.length?'<span data-series="buy"><i></i>买入成交</span><span data-series="sell"><i></i>卖出成交</span>':''}</div>
      <label class="ptr-chart-range">逐日查看<input type="range" min="0" max="${rows.length-1}" value="${rows.length-1}" data-ptr="cursor" aria-label="逐日行情游标"></label>
      <output class="ptr-price-readout" data-ptr="readout"></output></div>`;
  }
  function bindCursor(state,daily){
    const input=content(state).querySelector('[data-ptr="cursor"]');if(!input)return;
    const rows=chartRows(daily),output=field(state,'readout'),guide=field(state,'guide');
    const update=()=>{
      const index=Number(input.value),row=rows[index];if(!row)return;
      for(const attr of ['x1','x2'])guide?.setAttribute(attr,String(10+980*index/(rows.length-1)));
      output.textContent=`${row.date} · 开 ${px(row.open)} / 高 ${px(row.high)} / 低 ${px(row.low)} / 收 ${px(row.close)} · 20 日线 ${px(row.ma20)} · 60 日线 ${px(row.ma60)} · ${num(row.volume)} 手`+
        array(row.signals).map(signal=>' · '+signal.label+(signal.reason?' '+signal.reason:'')).join('');
    };
    input.addEventListener('input',update);update();
  }
  function renderRecords(records,audit=false){
    const list=array(records);if(!list.length)return '';
    const headers=audit?['成交时间','方向','报价来源','交叉核对与可成交量']:['成交时间','方向','数量 × 成交价','报价来源','策略原因'];
    return table(headers,list.map(row=>[
      stamp(row.time||row.date),side(row.side),...(audit?[esc(row.value||empty),esc(row.reason||'未留存额外核对信息')]:
        [esc(row.value||empty),esc(row.source||'未记录'),esc(row.reason||'未保存策略理由')])
    ]));
  }
  function caseBanner(item){
    const isClosed=closed(item),tone=item.netPnl>0?'gain':item.netPnl<0?'loss':'neutral';
    return '<div class="ptr-banner"><div><strong>'+esc(item.name||item.code)+' · '+esc(item.code)+'</strong><p>'+esc(date(item.openedOn)||empty)+' → '+(isClosed?esc(date(item.closedOn)||empty):'持仓中')+' · '+shares(item.buyQty)+' 买 / '+shares(item.sellQty)+' 卖 / '+shares(item.remainingQty)+' 持有</p>'+(!isClosed?'<small>已实现 '+signed(item.realizedPnl)+' · 未实现 '+signed(item.unrealizedPnl)+' · 估值 '+(item.markPrice==null?'未留存':px(item.markPrice)+' 元 / '+stamp(item.markTime))+'</small>':'')+'</div>'+tag(isClosed?(item.netPnl>0?'盈利案例':item.netPnl<0?'亏损案例':'盈亏持平'):'持仓中',tone)+(item.riskExceeded?tag('超出留存预算','warning'):!item.riskCheckAvailable?tag('预算核对信息不完整','warning'):'')+(isClosed?'<strong class="'+(item.netPnl>0?'sw-up':item.netPnl<0?'sw-down':'')+'">'+signed(item.netPnl)+'</strong>':item.totalPnl==null?'':'<strong>按当前报价 '+signed(item.totalPnl)+'</strong>')+'</div>';
  }

  function renderDetail(state,data){
    const detail=data.detail,daily=detail.daily;
    content(state).innerHTML=caseBanner(detail)+'<div class="ptr-sections">'+
      section('① 收盘选股条件与当时信号',facts(detail.entry))+
      section('② 次日开盘测算数量与实际成交',facts(detail.sizing))+
      section('③ 持仓与离场',facts(detail.holding))+
      section('④ 逐项核算盈亏',facts(detail.pnl))+
      section('逐笔模拟成交',renderRecords(detail.holding?.records),true)+
      `<details class="ptr-section ptr-wide"><summary>行情抽查范围与成交假设</summary><div>${facts(detail.assumptions)}${renderRecords(detail.assumptions?.records,true)}</div></details>`+
      section('日线与买卖标记',chart(daily,detail),true)+
      section('逐日行情与信号记录',dailyRows(daily),true)+'</div>';
    bindCursor(state,daily);
    setStatus(state,`${closed(detail)?'已平仓':'持仓中'} · ${array(daily?.rows).length} 个交易日记录`);
  }
  function renderDaily(state,data){
    const {daily}=data;
    content(state).innerHTML=`<div class="sw-row"><h3>${esc(daily.name||daily.code)} · ${esc(daily.code)}</h3>
      <div class="ptr-legend">${tag('选中入池','selected')}${tag('买入','buy')}${tag('卖出','sell')}</div></div>`+
      dailyRows(daily)+(chartRows(daily).length>=2?section('收盘价与均线',chart(daily),true):'');
    bindCursor(state,daily);
    setStatus(state,(state.monitor?'':'该股暂无成交案例 · ')+array(daily.rows).length+' 个交易日记录');
  }
  function showEmpty(state,message){
    state.detailController?.abort();
    state.lastRequested='';
    setStatus(state,'');
    content(state).innerHTML=`<div class="sw-empty">${esc(message)}</div>`;
  }
  function selection(state,force=false){
    const securities=state.securities.filter(item=>stockMatches(item,state.query));
    const sec=field(state,'security');
    const options=securities.map(item=>`<option value="${esc(item.code)}">${esc(item.name||item.code)} · ${esc(item.code)}</option>`).join('');
    sec.innerHTML=options?((state.monitor?'':'<option value="">全部股票</option>')+options):'<option value="">无匹配股票</option>';
    sec.disabled=!securities.length;
    if(state.monitor){
      if(!state.scopeCode)state.scopeCode=securities[0]?.code||'';
      field(state,'open').disabled=!securities.some(item=>item.code===state.scopeCode);
    }
    sec.value=state.scopeCode;
    if(!securities.length)sec.value='';
    const pool=state.cases.filter(item=>stockMatches(item,state.query)&&(!state.scopeCode||item.code===state.scopeCode));
    const filtered=pool.filter(item=>category(item,state.filter));
    const next=state.monitor?null:filtered.find(item=>item.id===state.selectedId)||filtered[0];
    if(!state.monitor){
      for(const button of state.host.querySelectorAll('[data-ptr="filter"]')){
        const key=button.dataset.filter,count=pool.filter(item=>category(item,key)).length;
        button.setAttribute('aria-pressed',String(key===state.filter));
        button.querySelector('span').textContent=String(count);
        button.disabled=key!=='all'&&!count;
      }
      const select=field(state,'choice');
      select.innerHTML=filtered.map(item=>{
        const ending=closed(item)?' 至 '+esc(date(item.closedOn)||empty)+' · '+(item.netPnl>0?'+':'')+money(item.netPnl):' · 持仓中';
        return `<option value="${esc(item.id)}">${esc(item.name||item.code)} ${esc(item.code)} · ${esc(date(item.openedOn)||empty)}${ending}</option>`;
      }).join('')||'<option value="">暂无可选案例</option>';
      select.disabled=!filtered.length;
      select.value=next?.id||'';
    }
    state.selectedId=next?.id||'';
    const code=next?.code||state.scopeCode||securities[0]?.code;
    if(state.scopeCode&&!securities.some(item=>item.code===state.scopeCode)){
      showEmpty(state,`${state.scopeCode} 尚无留存记录，请等待扫描或选择其他股票。`);return;
    }
    if(!code){showEmpty(state,state.query?'没有匹配的股票，请检查名称或代码。':'当前账户暂无模拟成交或逐日信号，等待首次扫描。');return;}
    if(!state.monitor&&state.filter!=='all'&&!next){showEmpty(state,'当前分类没有符合条件的案例，请切换至全部案例。');return;}
    const key=[state.selectedId,code,state.start,state.end].join('|');
    const changed=state.lastRequested!==key;
    if(changed||force){state.lastRequested=key;loadDetail(state,code,changed);}
  }
  const active=controller=>!controller.signal.aborted||controller.signal.reason==='timeout';
  async function loadIndex(state){
    state.indexController?.abort();
    const controller=new AbortController();state.indexController=controller;
    state.loading=true;state.loadedAt=Date.now();
    const revision=state.revision;
    setStatus(state,'正在读取当前模拟账户的记录…');
    try{
      const data=await read(state,{},controller);if(controller.signal.aborted)return;
      if(data.accountId!==state.accountId)throw Error('当前账户已切换，请刷新状态。');
      state.securities=array(data.securities);state.cases=array(data.cases);state.loaded=true;
      state.loadedRevision=revision;selection(state,true);
    }catch(error){
      if(!active(controller)||state.indexController!==controller)return;
      showEmpty(state,'无法读取当前模拟账户，请刷新重试。');setStatus(state,error.message,true);
    }finally{if(controller===state.indexController)state.loading=false;}
  }
  async function loadDetail(state,code,changed){
    state.detailController?.abort();
    const controller=new AbortController();state.detailController=controller;
    if(changed)content(state).innerHTML='';
    setStatus(state,'正在读取 '+code+' 的信号、成交和行情…');
    try{
      const params=state.selectedId?{case_id:state.selectedId}:{code};
      if(state.start)params.start=state.start;
      if(state.end)params.end=state.end;
      const data=await read(state,params,controller);if(controller.signal.aborted)return;
      if(data.accountId&&data.accountId!==state.accountId)throw Error('当前账户已切换，请刷新状态。');
      const daily=content(state).querySelector('.ptr-daily');
      const audit=content(state).querySelector('details.ptr-section');
      const cursor=content(state).querySelector('[data-ptr="cursor"]');
      if(data.detail)renderDetail(state,data);
      else if(data.daily)renderDaily(state,data);
      else throw Error('该股票没有可显示的逐日记录。');
      if(!changed){
        const next=content(state).querySelector('.ptr-daily');
        if(next&&daily){next.scrollTop=daily.scrollTop;next.scrollLeft=daily.scrollLeft;}
        if(audit?.open)content(state).querySelector('details.ptr-section')?.setAttribute('open','');
        const range=field(state,'cursor');
        if(cursor&&range&&cursor.value!==cursor.max){range.value=cursor.value;range.dispatchEvent(new Event('input'));}
      }
    }catch(error){
      if(!active(controller)||state.detailController!==controller)return;
      state.lastRequested='';content(state).innerHTML='';setStatus(state,error.message,true);
    }
  }
  function selectStock(host,code){
    const state=instances.get(host);if(!state)return;
    field(state,'query').value=state.query='';
    state.scopeCode=code;state.selectedId='';state.filter='all';
    if(state.securities.some(item=>item.code===code))selection(state);
    else loadIndex(state);
  }
  function listen(state){
    const {host}=state;
    host.addEventListener('click',event=>{
      const button=event.target.closest('button[data-ptr]');if(!button||button.disabled)return;
      const action=button.dataset.ptr;
      if(action==='reload')return loadIndex(state);
      if(action==='open'){state.linkedCode=state.scopeCode;state.openCase?.();return;}
      if(action==='range'||action==='reset'){
        const start=field(state,'start'),end=field(state,'end');
        if(action==='reset')start.value=end.value='';
        if(start.value&&end.value&&start.value>end.value){setStatus(state,'开始日期不能晚于结束日期。',true);return;}
        state.start=start.value;state.end=end.value;selection(state,true);return;
      }
      if(action==='filter'){state.filter=button.dataset.filter;selection(state);}
    });
    host.addEventListener('change',event=>{
      if(event.target.matches('[data-ptr="choice"]')){state.selectedId=event.target.value;selection(state);}
      if(event.target.matches('[data-ptr="security"]')){
        state.scopeCode=event.target.value;state.selectedId='';state.filter='all';selection(state);
      }
    });
    host.addEventListener('input',event=>{
      if(!event.target.matches('[data-ptr="query"]'))return;
      state.query=event.target.value;state.scopeCode='';state.selectedId='';state.filter='all';selection(state);
    });
  }
  function mount(host,options={}){
    if(!host)return;
    let state=instances.get(host);
    if(!state){state={host};instances.set(host,state);listen(state);}
    const {mode='strategy',accountId='',revision,monitor=false,openCase}=options;
    const switched=state.mode!==mode||state.accountId!==accountId;
    state.revision=revision;state.openCase=openCase;
    if(switched||state.monitor!==monitor){
      state.indexController?.abort();state.detailController?.abort();
      const linkedCode=!switched&&state.linkedCode||'';
      Object.assign(state,{mode,accountId,monitor,scopeCode:linkedCode,linkedCode:'',query:'',selectedId:'',filter:'all',
        start:'',end:'',lastRequested:'',loaded:false,loadedAt:0,cases:[],securities:[]});
      makeShell(state);loadIndex(state);
      if(linkedCode)host.scrollIntoView?.({block:'start'});
    }else if(!state.loading&&(!state.loaded||state.loadedRevision!==revision)&&Date.now()-state.loadedAt>=20000){
      loadIndex(state);
    }
  }
  window.PaperTradeReview={mount,selectStock};
})();
