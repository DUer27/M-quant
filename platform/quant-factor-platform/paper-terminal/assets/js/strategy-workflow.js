// A page change only reads state. All paper mutations require a separate user action.
(() => {
  'use strict';
  const root = document.getElementById('strategyWorkflow');
  if (!root) return;
  const pages = {screen:'策略中心',setup:'账户与风控',execution:'市场与因子',plan:'行情与监控',monitor:'自动交易',activity:'收益与复盘'};
  const modes = {strategy:'策略账户',ai:'AI 账户'};
  const sources = {demo:'离线演练',platform:'平台策略','market-screen':'市场筛选'};
  const names = {candidates:'交易信号',positions:'持仓',orders:'委托',trades:'成交',logs:'执行日志',pool:'候选池',skipped:'未触发'};
  const fields = [
    ['initialCash','初始资金','元',1000000,1000,100000000,0.01],
    ['intervalSec','扫描间隔','秒',30,5,3600,1],
    ['maxPositions','持仓上限','只',5,1,10,1],
    ['budgetPct','单股买入预算','%',10,1,20,1]
  ];
  const page = () => Object.hasOwn(pages,root.dataset.page) ? root.dataset.page : 'screen';
  const route = key => root.dispatchEvent(new CustomEvent('workflow-route',{detail:key}));
  const visible = () => !document.hidden && root.getClientRects().length>0;
  const esc = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '—';
  const pct = n => Number.isFinite(n) ? number(n)+'%' : '—';
  const signed = (n,fn=number) => `<span class="${n>0?'sw-up':n<0?'sw-down':''}">${n>0?'+':''}${fn(n)}</span>`;
  const time = (date,full=false) => !date || !Number.isFinite(Date.parse(date)) ? '—' :
    new Date(date).toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',...(full?{month:'2-digit',day:'2-digit'}:{})});
  const status = (tone,label) => `<span class="sw-status" data-tone="${tone}"><i></i>${esc(label)}</span>`;
  const small = label => label ? `<small>${esc(label)}</small>` : '';
  const button = (action,label,style='',disabled=false,id='') =>
    `<button type="button" data-cmd="${action}" data-key="${esc(id)}" class="${style}"${disabled?' disabled':''}>${esc(label)}</button>`;
  const link = (key,label,style='') => button('route',label,style,false,key);
  const metric = (label,value,info) => `<div><small>${esc(label)}</small><strong>${value}</strong>${small(info)}</div>`;
  const panel = (title,body,tools='') => `<div class="sw-card"><div class="sw-row"><h3>${esc(title)}</h3>${tools}</div>${body}</div>`;
  const note = (msg,warning=false) => `<p class="sw-note${warning?' sw-warn':''}">${esc(msg)}</p>`;
  const table = (heads,rows,empty) => !rows.length ? `<div class="sw-empty">${esc(empty)}</div>` :
    `<div class="sw-scroll" tabindex="0"><table><thead><tr>${heads.map(h=>`<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(c=>`<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  const open = order => ['待成交','部分成交'].includes(order.status);
  const broken = l => !l.account.integrity?.ok && l.account.available || ['已阻止','账本异常'].includes(l.status);
  const fixed = l => l.source==='bound';
  const quotePair = q => [q?.quoteSource,q?.crossCheckProvider].filter(Boolean)
    .map(name=>({sina:'新浪',tencent:'腾讯',eastmoney:'东方财富',tdx:'通达信'})[name]||name).join('＋');
  const tencentOnly = l => l.source==='dynamic' && l.quoteMode==='tencent-only';
  const locked = l => l.running || l.account.orders?.some(open) || broken(l);
  const side = item => item.side==='sell' ? '<b class="sw-down">卖出</b>' : '<b class="sw-up">买入</b>';
  const stock = item => `<b>${esc(item.name||item.code)}</b>${small(item.name && item.name!==item.code ? item.code : null)}`;
  const selected = () => state.lanes[mode];
  const unavailable = item => !item?.canCreate || (!!catalogError && item.source!=='demo');
  const $ = key => document.getElementById('sw'+key);
  let state, catalog=[], catalogError='', catalogAt=0, fetchedAt, failure='', mode='strategy', filter='all', draft=null;
  let busy=false, reading=false, generation=0, archive=false, tab='candidates', factorTab='pool';
  let query='', typed='', detailId='', searching=false, pendingSearch=false;
  let binOpen=false,confirmId='',chosenId='',accountFeedback='',creating=false;
  let reportId='',reviewMessage='',reviewError='';
  const cache = new Map();
  function show(key,markup) {
    if(cache.get(key)===markup)return;
    const host=$(key), scroll=host.querySelector('.sw-scroll');
    const scrollLeft=scroll?.scrollLeft,scrollTop=scroll?.scrollTop;
    const el=document.activeElement, focus=host.contains(el)?el.dataset:null;
    const caret=focus && el.id==='swQuery'?[el.selectionStart,el.selectionEnd]:null;
    host.innerHTML=markup;
    cache.set(key,markup);
    if(scroll){
      const next=host.querySelector('.sw-scroll');
      if(next){next.scrollTop=scrollTop;next.scrollLeft=scrollLeft;}
    }
    if(focus?.cmd)Array.from(host.querySelectorAll('button')).find(b=>b.dataset.cmd===focus.cmd && b.dataset.key===focus.key)?.focus({preventScroll:true});
    if(caret&&$('Query')){$('Query').focus({preventScroll:true});$('Query').setSelectionRange(...caret);}
  }
  root.innerHTML=`
    <div class="sw-toolbar">
      <div id="swModes" class="sw-switch" role="group" aria-label="独立模拟账户"></div>
      <div id="swIdentity"></div>
      <div class="sw-tools"><span id="swFetched"></span><button type="button" data-cmd="refresh" class="sw-text">刷新状态</button><span id="swHistory"></span></div>
    </div>
    <div id="swSaved" role="status" hidden></div>
    <div id="swArchive"></div>
    <nav id="swSteps" aria-label="自动模拟盘流程"></nav>
    <div id="swNotice" aria-live="polite" role="status">正在核对策略和账户…</div>
    <div id="swControls"></div>
    <div id="swContent"></div>
    <div id="swReviewWarning" class="sw-note sw-warn" role="status" hidden></div>
    <div id="swTradeReview" hidden></div>
    <form id="swForm" class="sw-card" hidden>
      <div id="swDraft"></div>
      <label class="sw-name">新账户名称<input id="swAccountName" maxlength="40" autocomplete="off" placeholder="选填，可用来区分同一策略的不同账户"></label>
      <div class="sw-fields">${fields.map(([key,title,unit,initial,min,max,step])=>`
        <label>${title}（${unit}）<input id="sw${key}" type="number" value="${initial}" min="${min}" max="${max}" step="${step}" required>
          <small>${min.toLocaleString('zh-CN')} – ${max.toLocaleString('zh-CN')} ${unit}</small>
        </label>`).join('')}</div>
      <div id="swEstimate"></div>
      <div class="sw-actions"><button id="swCreate" type="submit" class="sw-primary">确认创建模拟账户</button>
      ${button('cancel','返回策略中心')}</div>
    </form>
    <div id="swEvidence"></div>`;
  function accountStatus(l) {
    if(failure)return ['bad','状态未知'];
    if(broken(l)||l.account.halted||l.status==='扫描暂停')return ['bad',l.account.halted?'风控暂停':l.status||'核对失败'];
    if(!l.account.available)return ['idle','未创建'];
    if(!l.running)return ['bad','未运行'];
    if(l.status==='等待行情'&&l.sync?.status==='行情源异常')return ['bad','行情源异常'];
    if(/等待|仅记录|未通过/.test(l.status) && l.status!=='等待确认')return ['wait',l.status];
    return ['ok',l.autoBuy&&l.autoSell?'自动买卖':l.autoBuy?'自动买入':l.autoSell?'自动卖出':'扫描中'];
  }
  function drawTop(l) {
    const a=l.account, item=catalog.find(t=>t.id===l.strategyId);
    show('Modes',Object.entries(modes).map(([key,label])=>`<button data-cmd="mode" type="button" data-key="${key}" aria-pressed="${key===mode}">${label}${status(...accountStatus(state.lanes[key]))}</button>`).join(''));
    const title=a.accountName||l.strategyName||item?.name||l.strategyId;
    show('Identity',a.available?`<b>${esc(title)}</b> · ${esc(a.id.slice(0,8))}${small((l.source==='demo'?'合成行情':fixed(l)?'原绑定账户':'动态股票池')+(l.strategyName&&l.strategyName!==title?' · '+l.strategyName:'')+' · 权益 '+number(a.total)+' 元')}`:small(mode==='ai'?'独立资金 · 本地分钟模型':'独立资金 · 策略目标组合'));
    $('Fetched').textContent='更新于 '+time(fetchedAt);
    const saved=(l.accounts||[]).filter(p=>p.id!==a.id),deleted=l.deleted||[];
    const options=binOpen?deleted:saved;
    const target=options.find(p=>p.id===chosenId)||options[0];
    if(target&&archive)chosenId=target.id;
    if(confirmId&&target?.id!==confirmId)confirmId='';
    const blocked=busy||!!failure||!target?.integrity?.ok;
    const confirming=target&&confirmId===target.id;
    const label=p=>p.accountName||p.strategyId||(p.source==='virtual'?'离线演练':'历史账户');
    show('History',button('history',archive?'收起列表':'历史账户 '+saved.length,'sw-text')+
      button('new','＋ 新建账户','sw-primary',busy||!!failure));
    if(l.running&&accountFeedback.includes('自动运行已暂停'))accountFeedback='';
    $('Saved').textContent=accountFeedback;$('Saved').hidden=!accountFeedback;
    let markup='';
    if(archive){
      const tabs=button('saved','已保存 '+saved.length,binOpen?'':'sw-selected')+button('bin','回收站 '+deleted.length,binOpen?'sw-selected':'');
      const list=options.map(p=>'<option value="'+esc(p.id)+'"'+(target===p?' selected':'')+'>'+esc(label(p))+' · '+esc(p.id.slice(0,8))+' · '+time(p.deletedAt||p.updatedAt,true)+'</option>').join('');
      const actions=binOpen?button('recover','还原到已保存','sw-primary',blocked):
        (confirming?button('keep','取消'):button('restore','恢复并暂停','sw-primary',blocked||locked(l)))+
        button('recycle',confirming?'确认移入回收站':'删除账户','desk-danger',blocked||!!target?.openOrders);
      const detail=target?('策略 '+(target.strategyId||'—')+' · 初始资金 '+number(target.initialCash)+' 元 · 持仓 '+(target.holdings??'—')+' 只 · 成交 '+(target.trades??'—')+' 笔'):'';
      const hint=!target?(binOpen?'回收站为空':'暂无其他账户，创建新账户后可在这里切换。'):
        !target.integrity?.ok?'账本异常，请先核对。':binOpen?'还原后只放回历史账户。':
        confirming?'将「'+label(target)+'」移入回收站，账本可还原。':target.openOrders?'有未完成委托，暂时无法删除。':
        locked(l)?'切换前请暂停并撤销余单。':'切换后保存当前账户，目标账户暂停运行。';
      markup='<div class="sw-history"><div class="sw-actions">'+tabs+'</div>'+
        (target?'<div class="sw-actions"><select id="swChoose" aria-label="历史账户">'+list+'</select>'+actions+'</div>'+small(detail):'')+small(hint)+'</div>';
    }
    show('Archive',markup);
    const no=['idle','待配置'], pool=l.pool||[], synced=l.sync?.status==='已同步';
    const steps=[
      draft?['ok','已选择']:a.available?(item?.status==='blocked'?['bad','未准入']:item?.status==='waiting'?['wait','等待条件']:['ok','已绑定']):catalogError?['bad','读取失败']:['idle','待选择'],
      !a.available?no:broken(l)?['bad','账本异常']:['ok','已创建'],
      !a.available?no:pool.length?['ok',pool.length+' 只候选']:l.scanCount?['wait','等待信号']:['idle','待扫描'],
      !a.available?no:!l.running?['bad','未运行']:synced?['ok','已同步']:[l.sync?.status==='行情源异常'?'bad':'wait',l.sync?.status||'等待行情'],
      !a.available?no:accountStatus(l),
      !a.available?no:a.trades?.length?['ok',a.trades.length+' 笔成交']:['idle','暂无成交']
    ];
    show('Steps',Object.entries(pages).map(([key,title],i)=>`<button type="button" data-cmd="route" data-key="${key}"${page()===key?' aria-current="step"':''}>
      <span class="sw-index">${i+1}</span><span><b>${title}</b>${status(...(failure?['bad','状态未知']:steps[i]))}</span></button>`).join(''));
  }
  function admission(s) {
    if(detailId!==s.id)return small(s.reason);
    const issues=s.checks?.length?s.checks:[s.reason];
    const record=[s.gateStatus,s.action,Number.isInteger(s.targets)?s.targets+' 只目标':''].filter(Boolean);
    return `<ul class="sw-checks">${issues.map(v=>`<li>${esc(v)}</li>`).join('')}</ul>${small(record.join(' · '))}`;
  }
  function studyButtons(s,l,report=false) {
    const watch=s.research.watching,disabled=busy||searching||!!failure;
    return `<div class="sw-actions sw-review-actions">
      ${s.canCreate?button('select','配置模拟账户','sw-pick',unavailable(s)||locked(l)||disabled,s.id):''}
      ${s.localId?button('select','配置本地量价模拟','sw-pick',locked(l)||disabled,s.localId):''}
      ${button(watch?'unwatch':'watch',watch?'暂停观察':'开启观察','',disabled,s.id)}
      ${report?button('check','准入检测','sw-primary',disabled,s.id):button('report','复核报告','sw-text',false,s.id)}
    </div>`;
  }
  function reportView(s,l) {
    const {report:r,history,local,audits,watching}=s.research;
    const badge=status(s.watch?'watch':s.status==='ready'?'ok':s.status==='waiting'?'wait':'bad',s.level);
    const checks=r.checks.map(c=>`<li>${status(c.ok===null?'idle':c.ok?'ok':'bad',c.name)}<span>${esc(c.detail)}</span></li>`).join('');
    const overview=panel('复核报告 · '+s.name,`
      <div class="sw-row"><div>${badge} ${esc(s.reason)}${small(s.version+' · 检测时间 '+time(r.checkedAt,true))}</div>${studyButtons(s,l,true)}</div>
      <ul class="sw-review-list">${checks}</ul>
      ${local?note('本地版本按沪深300复权日线计算，次一交易日按目标组合调仓。检测通过只代表具备模拟条件，原策略业绩审计另列。'):''}
      ${r.signalId?small('信号编号 '+r.signalId):''}
      ${locked(l)?note('当前账户运行中或存在余单，请暂停并核对后再配置。',true):''}`,button('report','← 返回策略列表','sw-text'));
    const picks=r.study||r;
    const title=r.study?'研究选股 · 仅记录 · '+picks.day:local?'当期选股 · '+r.day:'来源组合 · '+r.next;
    const selections=picks.selected.length?panel(title,table(['排名','股票','因子值','得分',r.study?'用途':'目标权重'],picks.selected.map(x=>[
      esc(x.rank),stock(x),`<div class="sw-reason">${esc(x.values?'加权K线 '+x.values.weighted_kline_score.toFixed(3)+' · 趋势 '+x.values.trend_context.toFixed(3)+' · 派发风险 '+x.values.distribution_risk.toFixed(3):x.reason)}</div>`,
      number(x.score),r.study?'仅记录':pct(100*x.target_weight)]))+
      (r.excluded?.length?small('以下标的暂不支持模拟撮合，保留现金，不递补。'+r.excluded.map(x=>x.code+' '+(x.name||'')).join('、')):'')+
      (r.study?small('研究信号编号 '+r.study.signalId):'')):'';
    const observations=panel('独立观察记录',`<p>每分钟检查来源更新，按日保存最近 250 条，展示最近 10 条。开启或暂停观察不会改变模拟账户的运行状态。</p>`+
      table(['数据日期','目标日期','达标数','当时结论','观察名单'],history.map(h=>[esc(h.day),esc(h.next||'—'),esc(h.matched??'—'),`<div class="sw-reason">${esc(h.reason)}</div>`,
        h.positions?.length?`<details><summary>${h.positions.length} 只</summary><div class="sw-reason">${esc(h.positions.map(p=>p.code).join('、'))}</div></details>`:'—']),
        watching?'等待首次观察结果。':'开启观察后会在这里记录信号或等待原因。'),status(watching?'watch':'idle',watching?'观察中':'未开启'));
    const audit=audits.length?panel('原策略历史审计',audits.map(x=>`<div><b>${esc(x.layer)}</b>${small('审计日期 '+(x.asOf||'—')+' · 样本截至 '+(x.lastDate||'—'))}
      <p>${esc(x.reason)}</p>${small(x.failed.join(' · '))}</div>`).join('')):'';
    return overview+selections+observations+audit;
  }
  function strategyRow(s,l,labels) {
    const tone=s.watch?'watch':({ready:'ok',waiting:'wait',blocked:'bad'})[s.status]||'idle';
    const grade=s.level||(s.source==='demo'?'演练':labels[s.status]);
    const watch=s.research?.watching?status('watch','观察中'):'';
    const action=s.research?studyButtons(s,l):s.canCreate?button('select',s.localLcr?'配置模拟账户':'配置账户 →','sw-pick',unavailable(s)||locked(l)||!!failure||searching,s.id):
      `<button type="button" data-cmd="reason" data-key="${esc(s.id)}" aria-expanded="${detailId===s.id}">${detailId===s.id?'收起原因':'查看原因'}</button>`;
    return [`<b>${esc(s.name)}</b>${small(sources[s.source]+' · '+s.version)}`,
      `<div class="sw-reason sw-factors">${esc((s.factors||[]).join(' · ')||'由策略提供目标组合')}
        ${s.dataNote?`<small class="sw-data-note">${status(s.synced?'ok':'wait',s.dataNote)}</small>`:''}</div>`,
      `<div class="sw-reason">${status(tone,grade)} ${watch}${admission(s)}</div>`,
      esc(s.source==='demo'?'模拟时钟':s.signalDate||'—'),action];
  }
  function strategies(l) {
    const report=catalog.find(s=>s.id===reportId&&s.research);
    if(report)return reportView(report,l);
    const enhanced=catalog.some(s=>s.research);
    const labels=enhanced?{all:'全部策略',ready:'模拟级',research:'研究级',watching:'观察中',demo:'离线演练'}:
      {all:'全部策略',ready:'可用',waiting:'等待条件',blocked:'未准入'};
    const includes=(s,key)=>key==='all'||(enhanced?
      key==='watching'?s.research?.watching:key==='demo'?s.source==='demo':s.level===labels[key]:s.status===key);
    const terms=query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
    const matches=catalog.filter(s=>{
      const text=[s.name,s.id,s.version,sources[s.source],labels[s.status],s.reason,s.gateStatus,s.action,s.level,s.research?.watching?'观察中':'',
        ...s.research?.report?.checks?.map(x=>x.detail)||[],
        ...s.factors||[],...s.factorIds||[],...s.checks||[]].join(' ').normalize('NFKC').toLowerCase();
      return terms.every(term=>text.includes(term));
    });
    const order=s=>s.source==='demo'&&enhanced?3:({ready:0,waiting:1,blocked:2})[s.status];
    const rows=matches.filter(s=>includes(s,filter)).sort((a,b)=>
      order(a)-order(b)||Number(!!b.research?.local)-Number(!!a.research?.local));
    const tabs=Object.entries(labels).map(([key,title])=>`<button type="button" data-cmd="filter" data-key="${key}" aria-pressed="${filter===key}">${title} <span>${matches.filter(s=>includes(s,key)).length}</span></button>`).join('');
    const count=searching?'正在核对策略准入…':catalogError?'目录不完整':(query?'匹配 '+matches.length+' / '+catalog.length+' 条':'共 '+catalog.length+' 条')+' · '+time(new Date(catalogAt).toISOString())+' 更新';
    const search=`<form class="sw-search" id="swSearch" role="search">
      <input id="swQuery" type="search" aria-label="策略关键词" placeholder="策略名称、编号、因子或未准入原因" maxlength="100" autocomplete="off" value="${esc(typed)}">
      <button type="submit" class="sw-primary"${searching?' disabled':''}>检索策略</button>
      ${enhanced?button('check','准入检测','sw-pick',searching||busy||!!failure):''}
      ${button('clear-search','重置','sw-text')}<span role="status">${esc(count)}</span></form>`;
    const summary=mode==='ai'?'AI 账户在策略允许的股票中按分钟样本评分。样本不足时等待。':'策略账户按目标组合、排名和仓位限制生成模拟买卖信号。';
    return panel('选择策略',`<p>${esc(summary)} ${enhanced?'研究级可独立观察，模拟级可配置账户。准入检测会复核全部策略。':'选择后先配置账户，扫描时再生成股票池。'}</p>
      ${catalogError?note('策略目录读取不完整。'+catalogError,true):''}${locked(l)?note('先暂停当前账户并撤销余单，再新建账户。历史账本会保留。',true):''}
      ${search}<div class="sw-tabs">${tabs}</div>
      ${table(['策略名称','因子与筛选条件','准入状态','信号日期','操作'],rows.map(s=>strategyRow(s,l,labels)),
        catalogError?'请重新检索策略。':query&&!matches.length?'没有匹配的策略，请更换关键词或重置。':catalog.length?'这个分类下暂无策略。':'当前未读取到可用策略。')}`,
      l.account.available?link('setup','查看当前账户'):'');
  }
  function estimate() {
    const per=$('initialCash').valueAsNumber*$('budgetPct').valueAsNumber/100;
    const estimate=fields.every(([name])=>$(`${name}`).validity.valid);
    show('Estimate',estimate?note(`按初始资金估算，单股买入预算为 ${number(per)} 元，含费用。实际数量还受可用余额、策略目标及账户风控限制。`):'');
  }
  function drawSetup(l) {
    const item=catalog.find(s=>s.id===draft?.id&&s.version===draft?.version);
    show('Draft',`<h3>${esc(draft.name)} · ${modes[mode]}</h3>
      <p>${draft.source==='demo'?'仅使用 SIM 虚拟股票与合成行情。':'先创建空仓账户，待有效信号产生后自动更新股票池。'}创建后默认暂停。${l.account.available?'原账户将转入历史列表，持仓和记录保留。':''}</p>
      ${catalogError&&draft.source!=='demo'?note(catalogError,true):!item?note('策略目录已改变，请重新选择。',true):item.status!=='ready'?note(item.reason,true):''}
      ${locked(l)?note('请先暂停并撤销余单。',true):''}`);
    $('Create').disabled=unavailable(item)||busy||!!failure||locked(l);
    estimate();
  }
  const guide = () => panel('先配置独立模拟账户',`<p>选择策略后系统会预填资金、预算和扫描间隔。没有可用行情时，可用离线演练验证流程。</p>${link('screen','前往策略中心 →','sw-primary')}`);
  function config(l) {
    const a=l.account;
    return panel('账户与风控',`<div class="sw-metrics">
      ${metric('初始资金（元）',number(a.initialCash),'可用 '+ number(a.availableCash))}
      ${metric('扫描间隔',esc(l.intervalSec)+' 秒','独立调度')}
      ${metric('持仓上限',esc(l.maxPositions)+' 只','含待买委托')}
      ${metric('单股预算',pct(l.budgetPct),'包含费用')}</div>
      <p>${a.source==='virtual'?'使用合成行情。':tencentOnly(l)?'使用腾讯单源报价，未做跨来源核对。':'等待策略提供合规目标与双源行情。'}按可卖数量执行减仓，未成交部分可能失效。</p>
      <div class="sw-actions">${link('execution','查看市场与因子 →','sw-pick')}${link('screen','另选策略并新建账户')}</div>`,status(a.integrity?.ok?'ok':'bad',a.integrity?.ok?'账本已核对':'请检查账本'));
  }
  function controls(l) {
    const a=l.account, demo=l.source==='demo', bad=!!failure||broken(l)||a.halted, pending=a.orders.some(open);
    const record=l.permission==='仅记录', stop=l.running||pending||l.autoBuy||l.autoSell;
    const reason=fixed(l)?'此账户仍使用原先绑定的股票池。可查看账本或暂停。请在策略中心新建动态账户。':
      a.haltReason||l.detail||'请核对账户后启动。';
    const controls=[];
    if(stop)controls.push(button('pause',pending?'暂停并撤销余单':'暂停执行','sw-stop',!!failure));
    if(!fixed(l)){
      if(!l.running){
        controls.push(button('auto','启动自动模拟买卖','sw-primary',bad||record));
        controls.push(button('observe','仅开启扫描','',bad));
      }
      if(!l.autoBuy&&!l.autoSell)controls.push(button('scan','扫描一次','',bad));
      if(demo){
        controls.push(button('advance','推进撮合','',bad));
        controls.push(button('next-day','下一交易日','',bad||pending));
      }
    }
    const hint=fixed(l)?'':record?'信号当前仅记录，不能提交模拟委托。':!l.running?
      '自动模式会按信号买入、减仓或卖出。仅扫描时逐笔确认。':
      l.autoBuy||l.autoSell?'关闭页面后后台仍会运行。暂停将撤销余单并保留已成交部分。':'仅扫描模式，需在「自动交易」逐笔确认。';
    return `<div class="sw-run"><div class="sw-row"><div>${status(...accountStatus(l))}<b>${esc(reason)}</b></div>
      <div class="sw-actions">${controls.join('')}</div></div>
      ${small([tencentOnly(l)?'腾讯单源报价，未做跨来源核对。':'',hint,demo?'模拟时间 '+time(a.clock,true):'',demo&&pending?'完成撮合或撤销余单后可切换交易日。':''].filter(Boolean).join(' '))}</div>`;
  }
  function records(l,key,showTabs=true) {
    const a=l.account, rows={pool:l.pool||[],skipped:l.skipped,candidates:l.candidates,orders:a.orders,
      trades:a.trades,positions:a.positions.filter(p=>p.qty>0),logs:l.logs};
    const items=rows[key]||[];
    const tabs=(page()==='execution'?['pool','skipped']:['candidates','positions','orders','trades','logs']).map(t=>
      `<button type="button" data-cmd="tab" data-key="${t}" aria-pressed="${t===key}">${names[t]} <span>${rows[t]?.length||0}</span></button>`).join('');
    function contents(){
      switch(key){
        case 'pool':return table(['排名','股票','目标权重','因子与入选依据'],items.map(c=>[
          esc(c.rank||'—'),stock(c),pct(c.weight*100),`<div class="sw-reason">${esc(c.reason||'由策略目标组合选入')}</div>`]),'有效策略信号到达后，将在这里列出候选和入选依据。');
        case 'skipped':return table(['股票','模型评分','未触发原因'],items.map(c=>[stock(c),number(c.score),esc(c.reason)]),'暂无被跳过的股票。');
        case 'candidates':return table(['股票','方向','参考价','股数','触发依据','处理'],items.map(c=>{
          const disabled=!!failure||fixed(l)||broken(l)||a.halted||l.permission==='仅记录';
          const sell=c.side==='sell';
          return [stock(c),side(c),number(c.price),esc(c.qty),`<div class="sw-reason">${esc(c.reason)}${small(c.error)}</div>`,
            c.status==='pending'?button(sell?'sell':'buy',sell?'确认卖出':'确认买入','sw-pick',disabled,c.id)+button('skip','跳过','sw-text',disabled,c.id):
              esc(({submitted:'已委托',skipped:'已跳过',error:'失败'})[c.status]||c.status)];
        }),'本轮暂无交易信号。可在「市场与因子」查看未触发的原因。');
        case 'positions':return table(['股票','持仓 / 可卖（股）','成本价','持仓市值','持仓盈亏'],items.map(p=>[stock(p),esc(p.qty)+' / '+esc(p.sellable),number(p.cost),number(p.marketValue),signed(p.unrealized)]),'暂无持仓。');
        case 'orders':return table(['提交时间','股票','方向','保护价','已成 / 委托（股）','状态'],[...items].reverse().map(o=>[
          time(o.submittedAt,true),stock(o),side(o),number(o.cap),esc(o.filled)+' / '+esc(o.qty),`<div class="sw-reason">${esc(o.status)}${small(o.note)}${small(o.signalId)}</div>`]),'暂无模拟委托。');
        case 'trades':return table(['成交时间','股票','方向','成交价','股数','费用','信号编号'],[...items].reverse().map(t=>[
          time(t.sourceTime,true),stock(t),side(t),number(t.price)+small(quotePair(t)),esc(t.qty),number(t.fees?.total),`<div class="sw-reason">${esc(t.signalId||'—')}</div>`]),'暂无模拟成交。委托需要后续行情撮合。');
        case 'logs':return table(['时间','执行记录'],items.map(v=>[time(v.at,true),esc(v.message)]),'暂无执行记录。');
      }
    }
    return (showTabs?`<div class="sw-tabs">${tabs}</div>`:'')+contents();
  }
  function factors(l) {
    const strategy=catalog.find(c=>c.id===l.strategyId);
    return panel('市场与因子',`<p>${esc(strategy?.factors?.join(' · ')||'按策略目标组合与账户风控筛选')}</p>
      ${mode==='ai'?note('本地逻辑回归用已完成分钟的涨幅与相对成交量评分。评分超过 50 分才进入买入筛选。') : ''}
      <div class="sw-metrics">
        ${metric('信号日期',esc(l.pool?.length?l.signalDate||'—':'—'))}
        ${metric('候选股票',String(l.pool?.length||0)+' 只')}
        ${metric('已扫描',esc(l.scanCount)+' 次','上次 '+time(l.lastScanAt))}
        ${metric('下次扫描',time(l.nextScanAt),l.running?'间隔 '+l.intervalSec+' 秒':'未开启定时扫描')}</div>
      ${records(l,factorTab)}`,link('plan','查看行情与监控 →','sw-text'));
  }
  function quoteHealth(l) {
    const h=l.sync?.health;
    if(!h||!l.running||l.sync.status==='等待开盘')return '';
    const info=h.providers.map(p=>p.name+' '+p.count+'/'+h.total+(p.issue?' · '+p.issue:'')+
      (p.retryAt?'（'+time(p.retryAt,true)+' 后重试）':''));
    const result=tencentOnly(l)?'单源校验通过':'双源通过';
    return '<p>'+esc(info.join(' ｜ '))+' ｜ '+result+' '+esc(h.verified)+'/'+esc(h.total)+' · '+time(h.at,true)+'</p>'+
      (h.outage?note('当前没有新鲜报价，自动重试中。暂停新委托和撮合，持仓保留。',true):
       h.verified<h.total?note('本轮未通过全池核验，不能提交新模拟委托。参考价仅供观察，不参与估值或撮合。',true):'');
  }
  function quotes(l) {
    const a=l.account, sync=l.sync||{}, sources=new Map();
    const add=(code,label)=>{if(!sources.has(code))sources.set(code,new Set());sources.get(code).add(label);};
    (l.pool||[]).forEach(c=>add(c.code,'候选'));
    a.positions.filter(p=>p.qty>0).forEach(c=>add(c.code,'持仓'));
    a.orders.filter(open).forEach(c=>add(c.code,'待成交'));
    (sync.codes||[]).forEach(c=>{if(!sources.has(c))add(c,'订阅');});
    const quotes=new Map(a.quotes.map(q=>[q.code,q]));
    const model=l.source==='demo'?'合成行情 · 离线演练':tencentOnly(l)?'腾讯单源报价 · 低频模拟撮合':'新浪＋腾讯优先，缺报时尝试东方财富 · 两路核验后模拟撮合';
    return panel('行情与监控',`<p>${model} · ${esc(sync.status||'等待同步')} · 最近同步 ${time(sync.at,true)}</p>
      ${quoteHealth(l)}
      ${table(['股票','监控原因','已核验价','买一 / 卖一','核验报价时间','参考价（仅观察）','校验','逐日记录'],[...sources].map(([code,labels])=>{
        const q=quotes.get(code),ref=l.observations?.[code];
        const issue=(l.running&&sync.status!=='等待开盘'&&sync.health?.problems?.[code])||q?.problem;
        const label=ref?.name?{code,name:ref.name}:q||{code};
        return [stock(label),esc([...labels].join(' · ')),number(q?.last),number(q?.bid)+' / '+number(q?.ask),time(q?.sourceTime,true)+small(quotePair(q)),
          ref?number(ref.last)+small(ref.provider+' · '+time(ref.sourceTime)):'—',
          issue?status('wait',issue):q?.sourceTime?status('ok',q.crossCheckProvider==='eastmoney'?'东财补位通过':'已收到'):status('idle','等待报价'),
          button('daily','查看信号','sw-text',false,code)];
      }),'暂无监控标的。入选股票、已有持仓和未完成委托将持续跟踪。')}`,link('monitor','查看自动交易 →','sw-text'));
  }
  function trading(l) {
    const a=l.account;
    return panel('自动交易',`${quoteHealth(l)}<div class="sw-metrics">
      ${metric('账户权益（元）',number(a.total))}
      ${metric('可用资金（元）',number(a.availableCash))}
      ${metric('持仓市值（元）',number(a.mv))}
      ${metric('委托预留（元）',number(a.reservedCash))}</div>
      ${records(l,tab)}`,link('activity','查看收益与复盘 →','sw-text'));
  }
  let hover=null, chartData=null;
  function equityEvents(points,account) {
    // A displayed interval may contain multiple raw samples. Count each event once.
    const bins=points.map(()=>({fills:[],orders:[]}));
    const dates=points.map(p=>Date.parse(p.time));
    function add(item,stamp,key){
      const at=Date.parse(stamp);
      if(!Number.isFinite(at)||at<dates[0]||at>dates.at(-1))return;
      let lo=0,hi=dates.length-1;
      while(lo<hi){
        const mid=(lo+hi)>>1;
        if(dates[mid]<at)lo=mid+1;else hi=mid;
      }
      bins[lo][key].push(item);
    }
    for(const t of account.trades||[])add(t,t.sourceTime,'fills');
    for(const o of account.orders||[])add(o,o.submittedAt,'orders');
    return bins;
  }
  function equityTip(data,i){
    const {points,events,initialCash}=data;
    const p=points[i],prev=points[i-1];
    const change=prev?Math.round((p.total-prev.total)*100)/100:null;
    const rate=prev?.total?100*change/prev.total:null;
    const fine=n=>Math.abs(n).toFixed(6)+'%';
    const ratio=n=>(n<0?'−':'')+fine(n);
    const {fills,orders}=events[i];
    const describe=x=>(x.side==='buy'?'买入':'卖出')+' '+x.code+' · '+x.qty+' 股';
    const lines=[];
    if(fills.length){
      const fees=fills.reduce((sum,x)=>sum+(x.fees?.total||0),0);
      lines.push('模拟成交 '+fills.length+' 笔 · 费用 '+number(fees)+' 元');
      for(const t of fills.slice(0,2))lines.push(describe(t)+' × '+number(t.price)+' 元');
      if(fills.length>2)lines.push('其余 '+(fills.length-2)+' 笔见下方成交记录');
    }else lines.push(!prev?'当前曲线起点':change===0?'行情更新，权益持平':'持仓市值变动，区间内无成交');
    if(orders.length)lines.push('提交委托 '+orders.length+' 笔 · '+describe(orders[0])+(orders.length>1?' 等':''));
    return `<header>${time(p.time,true)}<b>权益 · 元</b></header><strong>${number(p.total)}</strong>
      ${prev?`<div>上一点 · ${time(prev.time)} <b>${number(prev.total)} 元</b></div>`:''}
      <div>较上一点 <b>${prev?signed(change)+' 元':''}${rate===null?' —':'　'+signed(rate,ratio)}</b></div>
      <div>累计盈亏 <b>${signed(Math.round((p.total-initialCash)*100)/100)} 元</b></div>
      <footer>${lines.map(esc).join('<br>')}</footer>`;
  }
  function bindEquityChart(l){
    const plot=$('EquityPlot');
    if(!plot||!chartData){hover=null;return;}
    const data=chartData;
    const guide=$('EquityGuide'),tip=$('EquityTip');
    const last=data.points.length-1;
    function hide(){hover=null;guide.hidden=tip.hidden=true;}
    function display(i){
      const x=100*i/last;
      guide.style.left=x+'%';
      guide.style.setProperty('--mark',data.y(data.points[i].total)/1.6+'%');
      guide.hidden=tip.hidden=false;
      tip.innerHTML=equityTip(data,i);
      const w=plot.clientWidth,px=w*x/100,tw=tip.offsetWidth;
      tip.style.left=Math.max(0,Math.min(w-tw,px+tw+14<=w?px+14:px-tw-14))+'px';
      plot.setAttribute('aria-valuenow',String(i+1));
      plot.setAttribute('aria-valuetext',tip.textContent);
    }
    function move(e){
      const box=plot.getBoundingClientRect();
      const i=Math.max(0,Math.min(last,Math.round((e.clientX-box.left)*last/box.width)));
      if(hover?.i===i&&!tip.hidden)return;
      hover={id:l.account.id,i,x:e.clientX};
      display(i);
    }
    plot.onpointermove=plot.onpointerdown=move;
    plot.onpointerleave=plot.onpointercancel=hide;
    plot.onblur=hide;
    plot.onkeydown=e=>{
      if(e.key==='Escape')return hide();
      const pos=hover?.i??last;
      const keys={ArrowLeft:Math.max(0,pos-1),ArrowRight:Math.min(last,pos+1),Home:0,End:last};
      if(!Object.hasOwn(keys,e.key))return;
      e.preventDefault();
      hover={id:l.account.id,i:keys[e.key],keyboard:true};
      display(hover.i);
    };
    if(hover?.id===l.account.id&&(plot.matches(':hover')||hover.keyboard)){
      if(hover.keyboard)plot.focus({preventScroll:true});
      if(hover.keyboard)display(Math.min(last,hover.i));
      else {
        const x=hover.x;
        hover=null;
        move({clientX:x});
      }
    }else hide();
  }
  function curve(series,account) {
    const points=(series||[]).filter(p=>Number.isFinite(p.total));
    if(points.length<2)return '<div class="sw-empty">记录两次及以上权益后显示曲线。</div>';
    const values=points.map(p=>p.total), max=Math.max(...values),min=Math.min(...values);
    const y=value=>max===min?80:12+136*(max-value)/(max-min);
    const events=equityEvents(points,account);
    chartData={points,events,initialCash:account.initialCash,y};
    const marks=events.map((v,i)=>v.fills.length?
      `<i class="sw-fill-mark" style="left:${100*i/(points.length-1)}%;top:${y(points[i].total)/1.6}%"></i>`:'').join('');
    const line=points.map(({total},i)=>`${(1000*i/(points.length-1)).toFixed(1)},${y(total).toFixed(1)}`).join(' ');
    return `<div class="sw-chart">
      <div>${number(max)}<br><span>最高</span></div>
      <div id="swEquityPlot" tabindex="0" role="slider" aria-label="账户权益，左右方向键查看各点" aria-valuemin="1" aria-valuemax="${points.length}" aria-valuenow="${points.length}">
      <svg viewBox="0 0 1000 160" preserveAspectRatio="none" role="img" aria-label="模拟权益曲线，起始 ${number(points[0].total)} 元，最近 ${number(points.at(-1).total)} 元">
        <defs><linearGradient id="swFade" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#378cde" stop-opacity=".23"/><stop offset="1" stop-color="#378cde" stop-opacity=".02"/></linearGradient></defs>
        <path d="M0 12H1000 M0 80H1000 M0 148H1000" fill="none" stroke="#d3e3f3" stroke-dasharray="5,4"/>
        <polygon fill="url(#swFade)" points="0,160 ${line} 1000,160"/>
        <polyline fill="none" stroke="#146eb4" stroke-width="2.4" vector-effect="non-scaling-stroke" points="${line}"/>
      </svg>${marks}
      <div id="swEquityGuide" hidden><i></i></div>
      <div id="swEquityTip" role="tooltip" hidden></div>
      </div><div>${number(min)}<br><span>最低</span></div>
      <div class="sw-axis"><span>${time(points[0].time,true)}</span><span>${time(points.at(-1).time,true)}</span></div>
    </div>`;
  }
  function review(l) {
    const a=l.account, summary=l.summary||{};
    const cards=panel('账户权益（元）',`<div class="sw-metrics">
      ${metric('当前权益',number(a.total),'初始 '+number(a.initialCash))}
      ${metric('当日盈亏',signed(a.dayPnl))}
      ${metric('累计收益',signed(summary.returnPct,pct),'累计盈亏 '+number(a.pnl))}
      ${metric('最大回撤',pct(summary.drawdownPct))}</div>${curve(summary.curve,a)}`);
    const comparison=table(['账户','策略','累计收益','现金占比','最大回撤','胜率','成交笔数'],Object.entries(modes).map(([key,title])=>{
      const row=state.lanes[key], s=row.summary||{};
      return [button('mode',title,'sw-text',false,key),esc(row.account.available?(row.strategyName||row.strategyId||'—'):'未创建'),
        signed(s.returnPct,pct),pct(s.cashPct),pct(s.drawdownPct),pct(s.winRate),esc(row.account.trades?.length??'—')];
    }));
    return cards+'<details class="sw-card"><summary>独立账户对比与模拟成交记录</summary>'+comparison+
      small('账户创建时间和数据来源可能不同。胜率按完整平仓周期计算。')+records(l,'trades',false)+'</details>';
  }
  function draw() {
    root.setAttribute('aria-busy',String(busy));
    $('Notice').textContent=failure||(busy?(reviewMessage||'正在处理，请稍候…'):!state?'正在核对策略和账户…':page()==='screen'?reviewError||reviewMessage:'');
    $('Notice').classList.toggle('sw-error',!!failure||!!reviewError&&page()==='screen');
    if(!state)return;
    const l=selected(),a=l.account,key=page(), setup=key==='setup'&&draft;
    drawTop(l);
    $('Form').hidden=!setup;
    if(setup)drawSetup(l);
    const tools=a.available&&!setup&&(l.running||a.orders.some(open)||['setup','execution','plan','monitor'].includes(key));
    show('Controls',tools?controls(l):'');
    let content='';
    if(key==='screen')content=(creating?note('新建'+modes[mode]+' · 请选择一项策略。确认创建前，当前账户继续保留。'):'')+strategies(l);
    else if(!setup){
      if(!a.available)content=guide();
      else content=({setup:config,execution:factors,plan:quotes,monitor:trading,activity:review})[key](l);
    }
    show('Content',content);
    // Keep stock selection and keyboard focus outside the live quote/equity redraw.
    const showReview=a.available&&(key==='plan'||key==='activity');
    $('TradeReview').hidden=!showReview;
    $('ReviewWarning').hidden=!showReview||!l.signalHistoryWarning;
    $('ReviewWarning').textContent=l.signalHistoryWarning||'';
    if(showReview)globalThis.PaperTradeReview?.mount($('TradeReview'),{
      mode,accountId:a.id,revision:[a.revision,l.lastScanAt,l.scanCount].join('|'),monitor:key==='plan',
      openCase:()=>route('activity')
    });
    if(key==='activity'&&a.available)bindEquityChart(l);
    else hover=chartData=null;
    const evidence=[
      '账户 '+a.id,'策略 '+l.strategyId+' · '+(l.strategyVersion||a.accountSetup?.strategyVersion||'—'),
      l.model?.name&&[l.model.name,l.model.version].join(' · '),
      l.signalId&&'信号 '+l.signalId,l.sourceHash&&'来源摘要 '+l.sourceHash,l.expiresAt&&'到期 '+time(l.expiresAt,true),
      tencentOnly(l)?'当前报价来源为腾讯单源':a.sourceBinding&&'账户绑定 '+a.sourceBinding,a.model
    ];
    show('Evidence',a.available&&!setup&&['execution','plan','monitor','activity'].includes(key)?
      `<details><summary>策略与信号来源</summary>${evidence.filter(Boolean).map(s=>`<p>${esc(s)}</p>`).join('')}</details>`:'');
  }
  async function request(path,body,refreshCatalog=false) {
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),path==='research'?100000:15000);
    try{
      const opts=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
      const res=await fetch('/paper/api/desk/auto-'+path+(refreshCatalog?'?refresh=1':''),{...opts,signal:controller.signal,cache:'no-store'});
      if(res.status===401||res.headers?.get('content-type')?.includes('text/html'))throw Error('请重新登录平台。');
      if(res.status===404)throw Error('当前服务尚未加载新接口，请重启 M-quant 后刷新。');
      const data=await res.json();
      if(!res.ok)throw Error(data.error||data.message||'请求失败。');
      if(path==='catalog'||path==='research'){
        if(!Array.isArray(data.strategies))throw Error('策略目录格式异常。');
      } else if(data.brokerExecutionAllowed!==false || !data.lanes?.strategy?.account || !data.lanes?.ai?.account)throw Error('无法核对独立模拟账户。');
      return data;
    }finally{clearTimeout(timer);}
  }
  function reset() {
    draft=null;archive=binOpen=creating=false;confirmId=chosenId=accountFeedback='';tab='candidates';factorTab='pool';
  }
  async function refresh(force=false,search=false) {
    if(!visible()||busy)return;
    if(reading){if(search)pendingSearch=true;return;}
    reading=true;
    if(search){searching=true;draw();}
    const token=++generation;
    try{
      const [latest,items]=await Promise.all([request('state'),force||Date.now()-catalogAt>60000?
        request('catalog',undefined,search).catch(error=>({error:error.message})):null]);
      if(token!==generation)return;
      if(state&&selected().account.id!==latest.lanes[mode].account.id)reset();
      state=latest;
      fetchedAt=new Date().toISOString();
      if(items){
        catalogError=items.error||'';
        catalog=items.strategies||[];
        catalogAt=Date.now();
      }
      failure='';
    }catch(error){
      if(token===generation)failure=error.message+' 已暂停页面操作，请刷新核对后台状态。';
    }finally{
      reading=false;
      searching=false;
      if(pendingSearch){pendingSearch=false;return refresh(true,true);}
      if(token===generation)draw();
    }
  }
  async function study(cmd,key){
    if(busy||failure||searching||page()!=='screen')return;
    const s=catalog.find(x=>x.id===key&&x.research);
    if(!s&&(key||cmd!=='check'))return;
    const body={action:cmd==='unwatch'?'pause':cmd};
    if(s)Object.assign(body,{strategy_id:s.id,strategy_version:s.version});
    generation++;busy=true;reviewError='';
    reviewMessage=cmd==='unwatch'?'正在暂停独立观察…':'正在核验日线、因子和模拟条件…';
    draw();
    try{
      const items=await request('research',body);
      catalogError=items.error||'';catalog=items.strategies;catalogAt=Date.now();
      if(catalogError)throw Error(catalogError);
      const n=catalog.filter(x=>x.level==='模拟级').length;
      reviewMessage=s?s.name+(cmd==='watch'?' 已开启独立观察。':cmd==='unwatch'?' 已暂停观察，保留已有记录。':' 已完成复核。'):
        '已复核 '+catalog.filter(x=>x.research).length+' 个策略版本，'+n+' 个达到模拟级。';
    }catch(e){
      reviewError=e.message+' 请刷新核对复核状态。';reviewMessage='';catalogError=e.message;catalogAt=0;
    }finally{busy=false;draw();}
  }
  async function submit(action,params={}) {
    if(!state||busy||failure)return;
    const l=selected();
    const body={mode,action,request_id:crypto.randomUUID(),account_id:l.account.id??null,revision:l.revision,...params};
    generation++;
    busy=true;
    draw();
    try{
      state=await request('action',body);
      fetchedAt=new Date().toISOString();
      if(action==='create'||action==='restore'){
        const current=selected().account;
        reset();
        accountFeedback=(l.account.available?'原账户 '+l.account.id.slice(0,8)+' 已保存到历史账户，持仓与记录保留。':'')+
          (action==='create'?'已创建':'已切换到')+'「'+(current.accountName||selected().strategyName||modes[mode])+'」 '+current.id.slice(0,8)+'，自动运行已暂停。';
        route('execution');root.scrollIntoView?.({block:'start'});
      }
      if(action==='recycle'||action==='recover'){
        confirmId=chosenId='';binOpen=false;
        accountFeedback='账户 '+params.target_id.slice(0,8)+(action==='recover'?' 已还原到历史账户。':' 已移入回收站，可随时还原。');
      }
      if(action==='scan'||action==='start'){tab='candidates';factorTab='pool';if(page()==='setup')route('execution');}
      if(action==='advance'&&page()==='monitor')tab=selected().account.trades.length?'trades':'orders';
      if(action==='buy'||action==='sell')tab=selected().candidates.some(c=>c.status==='pending')?'candidates':'orders';
    }catch(error){
      failure=error.message+' 请刷新核对状态，本次请求不会自动重发。';
    }finally{busy=false;draw();}
  }
  const resetList=()=>{
    detailId='';
    const box=$('Content').querySelector('.sw-scroll');
    if(box)box.scrollTop=0;
  };
  root.addEventListener('input',event=>{
    if(event.target.id==='swQuery')typed=event.target.value;
  });
  root.addEventListener('submit',event=>{
    if(event.target.id!=='swSearch')return;
    event.preventDefault();
    if(busy||searching||page()!=='screen')return;
    typed=$('Query').value;
    query=typed.trim();
    resetList();
    return refresh(true,true);
  });
  root.addEventListener('change',event=>{
    if(event.target.id!=='swChoose')return;
    chosenId=event.target.value;confirmId='';draw();
  });
  function resetFields(){
    $('AccountName').value='';
    for(const [name,,,initial] of fields)$(name).value=String(initial);
  }
  function canDiscard(){
    const dirty=draft&&($('AccountName').value||fields.some(([key,,,initial])=>$(key).valueAsNumber!==initial));
    return !dirty||!globalThis.confirm||globalThis.confirm('放弃尚未创建的账户草稿？已保存的账户不受影响。');
  }
  $('Form').addEventListener('input',estimate);
  $('Form').addEventListener('submit',event=>{
    event.preventDefault();
    if(!draft||!state||$('Create').disabled||!$('Form').reportValidity()||page()!=='setup')return;
    const name=$('AccountName').value?.trim();
    return submit('create',{...(name?{account_name:name}:{}),source:draft.source==='demo'?'demo':'dynamic',strategy_id:draft.id,
      ...(draft.research||draft.localLcr?{strategy_version:draft.version}:{}),
      ...Object.fromEntries(fields.map(([key])=>[key,$(key).valueAsNumber]))});
  });
  root.addEventListener('click',event=>{
    const el=event.target.closest('button[data-cmd]');
    if(!el||el.disabled||busy)return;
    const {cmd,key}=el.dataset;
    reviewMessage=reviewError='';
    if(cmd==='refresh')return refresh(true);
    if(!state)return;
    const l=selected();
    if(['new','mode','cancel','restore','route'].includes(cmd)&&!canDiscard())return;
    if(cmd==='new'&&locked(l)){
      accountFeedback='';reviewError='请先暂停扫描并撤销余单，再新建账户。';if(page()!=='screen')route('screen');else draw();return;
    }
    if(cmd==='new'){
      reset();resetFields();creating=true;typed=query=reportId='';filter='all';resetList();
      if(page()==='screen')draw();else route('screen');
      $('Content').scrollIntoView?.({block:'start'});return;
    }
    if(cmd==='daily'&&page()==='plan'){
      globalThis.PaperTradeReview?.selectStock($('TradeReview'),key);
      $('TradeReview').scrollIntoView?.({block:'start'});
      return;
    }
    if(cmd==='route'||cmd==='cancel'){
      creating=false;reportId='';
      draft=null;
      return route(cmd==='cancel'?'screen':key);
    }
    if(['check','watch','unwatch'].includes(cmd))return study(cmd,key);
    if(cmd==='report'){reportId=key||'';resetList();draw();return;}
    if(cmd==='mode' && Object.hasOwn(modes,key) && mode!==key){
      mode=key;reset();
    }else if(cmd==='filter'){filter=key;resetList();}
    else if(cmd==='clear-search'){typed=query='';$('Query').value='';filter='all';resetList();draw();$('Query')?.focus?.();return;}
    else if(cmd==='reason')detailId=detailId===key?'':key;
    else if(['history','saved','bin','keep'].includes(cmd)){
      if(cmd==='history')archive=!archive;
      if(cmd!=='keep'){chosenId='';binOpen=cmd==='bin';}
      confirmId='';
    }
    else if(cmd==='tab'){
      if(page()==='execution')factorTab=key;else tab=key;
    }else if(cmd==='select'){
      draft=catalog.find(t=>t.id===key&&t.canCreate);
      if(unavailable(draft)||locked(l)||failure)return;
      resetFields();accountFeedback='';
      archive=false;
      return route('setup');
    }else if(!failure){
      if(archive&&['restore','recycle','recover'].includes(cmd)){
        const id=$('Choose')?.value;
        const target=(binOpen?l.deleted:l.accounts)?.find(p=>p.id===id);
        if(!target?.integrity?.ok||id===l.account.id||binOpen!==(cmd==='recover'))return;
        if(cmd==='restore')return !locked(l)&&submit(cmd,{restore_id:id,target_revision:target.revision});
        if(cmd==='recycle'&&confirmId!==id){chosenId=confirmId=id;draw();return;}
        return submit(cmd,{target_id:id,target_revision:target.revision,bin_revision:l.binRevision});
      }
      if(cmd==='pause')return submit('pause');
      if(fixed(l))return;
      if(cmd==='auto'||cmd==='observe')return submit('start',{autoBuy:cmd==='auto',autoSell:cmd==='auto'});
      if(['advance','scan','next-day'].includes(cmd))return submit(cmd);
      if(['buy','sell','skip'].includes(cmd)&&l.candidates.some(c=>c.id===key&&c.status==='pending'&&(cmd==='skip'||cmd===(c.side||'buy'))))
        return submit(cmd,{candidate_id:key});
    }
    draw();
  });
  new MutationObserver(()=>{if(visible()){draw();refresh();}}).observe(root,{attributes:true,attributeFilter:['hidden','data-page']});
  document.addEventListener('visibilitychange',()=>refresh());
  setInterval(()=>refresh(),5000);
  refresh();
})();
