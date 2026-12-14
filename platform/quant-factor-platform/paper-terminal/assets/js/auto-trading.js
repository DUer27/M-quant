// Independent paper accounts. Rendering and polling never start a scan or submit an order.
(() => {
  'use strict';
  const root = document.getElementById('autoTrading');
  if (!root) return;
  const $ = id => document.getElementById('auto' + id);
  const modes = {strategy:'策略账户', ai:'AI 账户'};
  const tabs = {candidates:'候选', skipped:'跳过', orders:'委托', positions:'持仓', trades:'成交', logs:'日志'};
  const fields = ['intervalSec', 'maxPositions', 'budgetPct'];
  const money = n => Number.isFinite(n) ? n.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '—';
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
  const time = (v, withDate=false) => {
    if (!v || !Number.isFinite(Date.parse(v))) return '—';
    const date = new Date(v);
    return date.toLocaleString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false,
      ...(withDate ? {month:'2-digit',day:'2-digit'} : {}), hour:'2-digit',minute:'2-digit',second:'2-digit'});
  };
  const markup = new Map();
  function html(id, value) {
    if (markup.get(id) !== value) {
      $(id).innerHTML = value;
      markup.set(id, value);
    }
  }
  const select = (id, selected) => $(id).setAttribute('aria-pressed', String(selected));
  const selected = () => state.lanes[mode];
  const visible = () => !document.hidden && root.getClientRects().length > 0;
  const hasOpenOrder = a => a.orders?.some(o=>['待成交','部分成交'].includes(o.status));
  const cannotSwitch = lane => lane.running || hasOpenOrder(lane.account) || lane.status==='已阻止' || lane.status==='账本异常';
  let state, mode = 'strategy', source = 'demo', tab = 'candidates';
  let editing = false, dirty = false, stale = true, busy = false, reading = false, generation = 0;
  const laneButtons = Object.keys(modes).map(k =>
    '<button type="button" id="auto'+k+'" data-lane="'+k+'" class="at-account"></button>').join('');
  const tabButtons = Object.entries(tabs).map(([k,v]) =>
    '<button type="button" id="auto'+k+'" data-view="'+k+'">'+v+'</button>').join('');

  root.setAttribute('aria-labelledby','autoHeading');
  root.innerHTML = `
    <div class="at-head">
      <h2 id="autoHeading">自动模拟交易</h2>
      <span>独立资金与持仓 · 仅限模拟</span>
      <button type="button" class="at-link" data-do="refresh" id="autoRefresh">刷新</button>
    </div>
    <p id="autoNotice" class="at-notice" role="status">正在读取模拟账户…</p>
    <div id="autoBody" hidden>
      <div class="at-accounts" role="group" aria-label="独立模拟账户">${laneButtons}</div>
      <div class="at-line at-summary">
        <span id="autoIdentity"></span>
        <button type="button" class="at-link" id="autoNew" data-do="new">＋ 新建账户</button>
        <button type="button" class="at-link" id="autoHistory" data-do="history">切换历史账户</button>
      </div>
      <div class="at-line at-sub" id="autoArchives" hidden>
        <select id="autoArchive" aria-label="可恢复的独立模拟账户"></select>
        <button type="button" data-do="restore" id="autoRestore">恢复并暂停</button>
      </div>
      <div id="autoSetup" hidden>
        <div class="at-line at-setup">
          <div class="at-segment" role="group" aria-label="账户来源">
            <button type="button" id="autoDemo" data-origin="demo">离线演练</button>
            <button type="button" id="autoBound" data-origin="bound">绑定策略</button>
          </div>
          <label>初始资金（元）<input id="autoCapital" required type="number" inputmode="decimal" min="1000" max="100000000" step="0.01" value="1000000"></label>
          <button type="button" class="at-primary" id="autoCreate" data-do="create">创建账户</button>
          <button type="button" id="autoCancel" data-do="cancel">取消</button>
        </div>
        <p class="at-help" id="autoOrigin"></p>
      </div>
      <div id="autoDesk" hidden>
        <div class="at-line at-actions">
          <button type="button" class="at-primary" id="autoRun" data-do="run">开启扫描</button>
          <button type="button" class="at-stop" id="autoRevoke" data-do="pause" title="撤销余单并关闭自动买入，保留已有成交" hidden>撤销余单</button>
          <button type="button" id="autoScan" data-do="scan">扫描一次</button>
          <button type="button" id="autoAdvance" data-do="advance">推进撮合</button>
          <button type="button" role="switch" aria-checked="false" id="autoBuy" data-do="toggle"><i aria-hidden="true"></i>自动买入</button>
          <button type="button" class="at-link" data-do="settings" id="autoSettings" aria-controls="autoPreferences" aria-expanded="false">扫描设置</button>
        </div>
        <div class="at-line at-sub" id="autoPreferences" hidden>
          <label>间隔（秒）<input id="autointervalSec" type="number" required min="5" max="3600" step="1"></label>
          <label>最多持仓（只）<input id="automaxPositions" type="number" required min="1" max="10" step="1"></label>
          <label>单股预算（%）<input id="autobudgetPct" type="number" required min="1" max="20" step="1"></label>
          <button type="button" class="at-primary" id="autoApply" data-do="configure">应用设置</button>
          <button type="button" data-do="reset">取消</button>
        </div>
        <div class="at-line at-schedule" id="autoSchedule"></div>
        <p id="autoDetail" class="at-help" role="status"></p>
        <div role="group" aria-label="模拟交易明细" class="at-tabs">${tabButtons}</div>
        <div id="autoTable" tabindex="0" role="region" aria-label="模拟交易明细"></div>
        <details class="at-evidence">
          <summary>策略与信号来源</summary>
          <div id="autoEvidence"></div>
        </details>
      </div>
    </div>`;

  function notice(message='', error=false) {
    $('Notice').textContent = message;
    $('Notice').hidden = !message;
    $('Notice').classList.toggle('at-error', error);
  }

  function drawAccount(k) {
    const lane = state.lanes[k], a = lane.account;
    select(k, mode === k);
    const status = lane.status || (a.available ? '已暂停' : '未创建');
    const error = a.halted || ['已阻止','账本异常','扫描暂停'].includes(status);
    const running = lane.running ? '运行中' : '未运行';
    const label = stale ? '状态未知' : a.halted ? '风控暂停' : !a.available || error || status==='已暂停' ? status : running+' · '+status;
    const tone = stale || error ? 'bad' : lane.running ? 'on' : '';
    const info = a.available
      ? '<span>权益 <strong>¥'+money(a.total)+'</strong></span><span>可用 '+money(a.availableCash)+'</span>'
      : '<span>' + (k === 'ai' ? '用分钟样本训练本地模型' : '按策略信号筛选买入候选') + '</span>';
    html(k, '<span class="at-label"><b>'+modes[k]+'</b><span class="at-status" data-state="'+tone+'">'+esc(label)+'</span></span>'+
      '<span class="at-balance">'+info+'</span>');
  }

  function drawSetup(lane) {
    const binding = source === 'bound', main = state.source || {};
    select('Demo', !binding);
    select('Bound', binding);
    $('Cancel').hidden = !lane.account.available;
    $('Create').textContent = '创建'+modes[mode];
    $('Create').disabled = busy || stale || cannotSwitch(lane) || (binding && !main.available);
    $('Origin').textContent = binding
      ? main.available
        ? '复制主账户策略 '+main.strategyId+' 与股票池，独立记账。'+(main.action==='RECORD_ONLY' ? '当前信号仅记录。' : '需已有合规行情和有效信号。')
        : main.reason || '请先在第 2 步创建已绑定策略的实际报价模拟账户。'
      : '使用 5 只 SIM 虚拟股票和合成行情。创建后点击「扫描一次」查看候选，无需接入行情。';
  }

  function table(headers, rows, empty) {
    if (!rows.length) return '<p class="at-empty">'+esc(empty)+'</p>';
    return '<table><thead><tr>'+headers.map(h=>'<th scope="col">'+h+'</th>').join('')+'</tr></thead><tbody>'+
      rows.map(r=>'<tr>'+r.map(cell=>'<td>'+cell+'</td>').join('')+'</tr>').join('')+'</tbody></table>';
  }
  const small = text => text ? '<small>'+esc(text)+'</small>' : '';
  const stock = c => '<b>'+esc(c.code)+'</b>'+small(c.name);
  const side = c => c.side === 'buy' ? '买入' : '卖出';
  function drawTable(lane, canBuy) {
    const a = lane.account;
    const lists = {candidates:lane.candidates, skipped:lane.skipped, orders:a.orders,
      positions:(a.positions||[]).filter(p=>p.qty>0), trades:a.trades, logs:lane.logs};
    for (const [k,title] of Object.entries(tabs)) {
      select(k, k===tab);
      const count = lists[k]?.length || 0;
      html(k, title+'<span>'+count+'</span>');
    }
    const rows = lists[tab] || [];
    switch (tab) {
      case 'candidates': {
        const status = {pending:'待确认',submitted:'已委托',skipped:'已跳过',error:'提交失败'};
        html('Table', table(['股票','参考价','股数','入选依据','处理'],rows.map(c=>{
          const reason = c.reason || (Number.isFinite(c.score) ? '模型评分 '+c.score.toFixed(1) : '—');
          const actions = '<button type="button" data-do="buy" data-id="'+esc(c.id)+'"'+(canBuy?'':' disabled')+'>确认买入</button>'+
            '<button type="button" data-do="skip" data-id="'+esc(c.id)+'"'+(busy||stale?' disabled':'')+'>跳过</button>';
          return [stock(c),money(c.price),esc(c.qty),'<div class="at-reason">'+esc(reason)+small(c.error)+'</div>',
            c.status==='pending' ? actions : esc(status[c.status]||c.status)];
        }),lane.skipped?.length ? '本轮没有候选，点击「跳过」查看各股原因。' : lane.scanCount ? '本轮没有待确认的候选。' : '扫描后将在这里显示股票、建议股数和入选依据。'));
        break;
      }
      case 'skipped':
        html('Table',table(['股票','跳过原因'],rows.map(c=>[stock(c),'<div class="at-reason">'+esc(c.reason)+'</div>']),'本轮没有被筛除的股票。'));
        break;
      case 'orders':
        html('Table',table(['提交 / 股票','方向','保护价','已成 / 委托股数','状态与说明'],rows.map(o=>[
          stock(o)+small(time(o.submittedAt,true)),side(o),money(o.cap),esc(o.filled)+' / '+esc(o.qty),
          '<div class="at-reason">'+esc(o.status)+small(o.note)+small(o.signalId)+'</div>']),'尚无模拟委托。'));
        break;
      case 'positions':
        html('Table',table(['股票','持有 / 可卖','成本价','市值','浮动盈亏'],rows.map(p=>[
          stock(p),esc(p.qty)+' / '+esc(p.sellable),money(p.cost),money(p.marketValue),money(p.unrealized)]),'暂无持仓。'));
        break;
      case 'trades':
        html('Table',table(['成交 / 股票','方向','成交价','股数','费用','信号编号'],[...rows].reverse().map(t=>[
          stock(t)+small(time(t.sourceTime,true)),side(t),money(t.price),esc(t.qty),money(t.fees?.total),'<div class="at-reason">'+esc(t.signalId||'—')+'</div>']),'委托提交后，下一笔符合条件的行情才能撮合。'));
        break;
      case 'logs':
        html('Table',table(['时间','事件'],rows.map(l=>[time(l.at,true),'<div class="at-reason">'+esc(l.message)+'</div>']),'暂无操作记录。'));
        break;
    }
  }

  function editSettings(open) {
    $('Preferences').hidden = !open;
    $('Settings').setAttribute('aria-expanded', String(open));
    dirty = false;
  }

  function drawDesk(lane) {
    const a = lane.account, demo = lane.source === 'demo', locked = busy || stale;
    const blocked = locked || a.halted || a.integrity?.ok === false || lane.status==='已阻止';
    const record = lane.permission === '仅记录' || a.accountSetup?.action === 'RECORD_ONLY';
    const pending = hasOpenOrder(a);
    $('Revoke').hidden = lane.running || !pending;
    $('Revoke').disabled = locked;
    $('Run').textContent = lane.running ? (pending ? '停止并撤余单' : '停止扫描') : '开启扫描';
    $('Run').title = lane.running ? '停止扫描，关闭自动买入并撤销余单' : '立即扫描，随后按设置的间隔运行';
    $('Run').classList.toggle('at-stop',lane.running);
    $('Run').disabled = lane.running ? locked : blocked;
    $('Scan').disabled = blocked;
    $('Advance').hidden = !demo;
    $('Advance').disabled = blocked;
    $('Buy').disabled = locked || (!lane.autoBuy && (blocked || record));
    $('Buy').setAttribute('aria-checked',String(lane.autoBuy));
    $('Buy').title = record ? '仅记录模式不可买入' : '开启后，扫描可直接提交模拟委托';
    $('Apply').disabled = locked;
    $('Settings').disabled = busy;
    for (const k of fields) {
      if (!dirty && document.activeElement !== $(k)) $(k).value = lane[k];
      $(k).disabled = busy;
    }
    html('Schedule', [
      '<b>'+esc(lane.permission)+'</b>',
      '每 '+esc(lane.intervalSec)+' 秒 · 最多 '+esc(lane.maxPositions)+' 只 · 单股 '+esc(lane.budgetPct)+'%',
      '已扫 '+esc(lane.scanCount||0)+' 次',
      '上次 '+time(lane.lastScanAt),
      '下次 '+time(lane.nextScanAt)
    ].map(s=>'<span>'+s+'</span>').join(''));
    const guide = record ? '仅记录信号，不提交模拟委托。' : pending && demo
      ? '点击「推进撮合」送入下一批合成行情。'
      : !lane.scanCount && !lane.detail ? '点击「扫描一次」或「开启扫描」。'
        : lane.autoBuy && !lane.running ? '已启用自动买入，点击「开启扫描」后将持续运行。' : '';
    $('Detail').textContent = [a.haltReason || lane.detail, guide].filter(Boolean).join(' ');
    const model = lane.model;
    const evidence = [
      '账户 '+a.id+' · 初始资金 '+money(a.initialCash)+' 元',
      '策略 '+(lane.strategyId||'—')+' · 版本 '+(lane.strategyVersion||'—'),
      '信号 '+(lane.signalId||'—')+' · 到期时间 '+time(lane.expiresAt,true),
      lane.sourceHash && '来源摘要 '+lane.sourceHash,
      model && (model.name+' · '+model.version),
      mode==='ai' && '在本地用分钟量价训练逻辑回归，按分数排序。'+(demo?'本轮为合成样本。':'样本不足时跳过。'),
      demo ? '模拟时钟 '+time(a.clock,true)+' · SIM 合成行情' : '来源 '+(a.sourceBinding||'—')
    ];
    html('Evidence',evidence.filter(Boolean).map(v=>'<p>'+esc(v)+'</p>').join(''));
    drawTable(lane, !blocked && !record);
  }

  function render() {
    $('Refresh').disabled = busy || reading;
    root.setAttribute('aria-busy', String(busy));
    if (!state) return;
    $('Body').hidden = false;
    for (const k of Object.keys(modes)) {
      drawAccount(k);
      $(k).disabled = busy;
    }
    const lane = selected(), a = lane.account, setup = editing || !a.available;
    const options = (lane.accounts||[]).filter(h=>h.id!==a.id && h.integrity?.ok);
    $('New').hidden = setup;
    const switchLocked = cannotSwitch(lane);
    $('New').disabled = switchLocked || stale || busy;
    $('History').hidden = !options.length || editing;
    $('History').disabled = switchLocked || stale || busy;
    $('History').title = $('New').title = switchLocked ? '请先停止扫描并撤销余单' : '';
    if (!options.length || editing || switchLocked) $('Archives').hidden = true;
    $('Restore').disabled = switchLocked || stale || busy;
    const choice = $('Archive').value;
    html('Archive',options.map(h=>'<option value="'+esc(h.id)+'">'+esc(h.accountName||(h.source==='virtual'?'离线演练':'绑定策略'))+' · '+esc(h.id.slice(0,8))+' · '+time(h.updatedAt,true)+'</option>').join(''));
    if (options.some(h=>h.id===choice)) $('Archive').value = choice;
    $('Identity').textContent = setup ? (editing ? '原账户记录会保留，创建后切换到新账户。' : '为'+modes[mode]+'选择数据来源。')
      : (lane.source==='demo' ? '离线演练 · 合成行情' : '绑定策略 · '+(lane.strategyId||'—'))+
        ' · '+a.id.slice(0,8)+' · 持仓市值 '+money(a.mv)+' 元';
    $('Setup').hidden = !setup;
    const managed=lane.source==='dynamic'||lane.autoSell||lane.candidates?.some(c=>c.side==='sell');
    $('Desk').hidden = setup || managed;
    if(managed&&!setup)$('Identity').textContent='请点击顶部「返回自动模拟交易」管理这个独立账户的买卖与持仓。';
    if (setup && cannotSwitch(lane)) $('Identity').textContent = lane.detail;
    if (setup) drawSetup(lane);
    else if(!managed) drawDesk(lane);
  }

  function changeAccount() {
    editing = false;
    tab = 'candidates';
    source = 'demo';
    $('Archives').hidden = true;
    $('Capital').value = '1000000';
    $('Notice').hidden = true;
    editSettings(false);
  }

  async function request(body) {
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(), 10000);
    try {
      const options = body ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : {};
      const res = await fetch('/paper/api/desk/auto-'+(body?'action':'state'), {...options, cache:'no-store', signal:controller.signal});
      if (res.status===401 || res.headers?.get('content-type')?.includes('text/html') && res.ok) throw Error('登录已过期，请重新登录平台。');
      if (res.status===404) throw Error('当前服务尚未加载自动模拟交易接口。请重启 M-quant 服务后刷新页面。');
      const result = await res.json();
      if (!res.ok) throw Error(result.error || result.message || '请求未完成');
      if (!result?.lanes?.strategy?.account || !result.lanes.ai?.account || result.brokerExecutionAllowed!==false) {
        throw Error('模拟账户状态无法核实，请刷新。');
      }
      return result;
    } finally { clearTimeout(timer); }
  }

  async function refresh(manual=false) {
    if (!visible() || busy || reading) return;
    const ticket = ++generation;
    reading = true;
    $('Refresh').disabled = true;
    try {
      const latest = await request();
      if (ticket !== generation) return;
      if (state && selected().account.id !== latest.lanes[mode].account.id) changeAccount();
      if (stale || manual) notice();
      state = latest;
      stale = false;
    } catch (err) {
      if (ticket !== generation) return;
      stale = true;
      notice('读取失败，暂时关闭操作。'+err.message, true);
    } finally {
      reading = false;
      if (ticket === generation) render();
      else $('Refresh').disabled = busy;
    }
  }

  async function submit(action, params={}) {
    const lane = selected();
    const body = {mode,action,request_id:crypto.randomUUID(),revision:lane.revision,account_id:lane.account.id||null,...params};
    generation++;
    busy = true;
    notice();
    render();
    let error;
    try {
      state = await request(body);
      if (action==='create' || action==='restore') changeAccount();
      if (action==='configure' && !dirty) editSettings(false);
      if (action==='scan' || action==='start') tab = 'candidates';
      if (action==='advance') tab = selected().account.trades.length ? 'trades' : 'orders';
      if (action==='buy' && selected().candidates.every(c=>c.status!=='pending')) tab = 'orders';
    } catch (err) {
      error = err.message;
      stale = true;
    } finally {
      busy = false;
      render();
    }
    if (error) {
      await refresh();
      notice(error+' 请核对最新状态与日志，系统不会自动重发请求。', true);
    }
  }

  root.addEventListener('input',e=>{
    if (fields.some(k=>e.target===$(k))) dirty = true;
  });
  root.addEventListener('click', async e=>{
    const button = e.target.closest('button');
    if (!button || button.disabled || busy) return;
    const {lane,view,origin,do:action,id} = button.dataset;
    if (action==='refresh') return refresh(true);
    if (!state) return;
    if (lane && Object.hasOwn(modes,lane)) {
      if (lane!==mode) {
        mode = lane;
        changeAccount();
      }
    } else if (view && Object.hasOwn(tabs,view)) {
      tab = view;
      $('Table').scrollTop = 0;
    } else if (origin) source = origin;
    else if (action==='history') $('Archives').hidden = !$('Archives').hidden;
    else if (action==='new' || action==='cancel') editing = action==='new';
    else if (action==='settings') editSettings($('Preferences').hidden);
    else if (action==='reset') editSettings(false);
    else if (!stale && action) {
      const current = selected();
      switch (action) {
        case 'create':
          if (!$('Capital').reportValidity()) return;
          return submit(action, {source,initialCash:Number($('Capital').value),...(source==='bound'?{source_id:state.source.id}:{})});
        case 'restore':
          if (!$('Archive').value) return;
          return submit(action,{restore_id:$('Archive').value});
        case 'run':
          return submit(current.running?'pause':'start');
        case 'toggle':
          return submit('configure',{autoBuy:!current.autoBuy,...Object.fromEntries(fields.map(k=>[k,current[k]]))});
        case 'configure':
          if (!fields.every(k=>$(k).reportValidity())) return;
          dirty = false;
          return submit(action,{autoBuy:current.autoBuy,...Object.fromEntries(fields.map(k=>[k,Number($(k).value)]))});
        case 'buy': case 'skip':
          if (!current.candidates.some(c=>c.id===id && c.status==='pending')) return;
          return submit(action,{candidate_id:id});
        case 'pause': case 'advance': case 'scan':
          return submit(action);
      }
    }
    render();
  });

  // The main desk reuses this view for steps 3 and 4, sometimes through parent-frame routing.
  const layout = document.getElementById('paperLayout');
  if (layout) new MutationObserver(()=>refresh()).observe(layout,{attributes:true,attributeFilter:['data-page']});
  document.addEventListener('visibilitychange',()=>refresh());
  setInterval(()=>refresh(),5000);
  refresh();
})();
