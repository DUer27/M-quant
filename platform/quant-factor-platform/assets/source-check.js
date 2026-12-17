const providers = [
  ['eastmoney', '东方财富', ['daily', 'quote', 'minute']],
  ['tencent', '腾讯', ['daily', 'quote']],
  ['sina', '新浪', ['daily', 'quote', 'minute']],
];
const labels = {
  available: '可用', close: '收盘快照', break: '午间快照', sample: '有样本',
  stale: '时间滞后', lagging: '未到目标日', partial: '部分返回或滞后',
  calendar: '交易日待确认', invalid: '校验未通过', limited: '接口受限', cooldown: '冷却中',
  unconfigured: '未选股票', network: '连接失败', timeout: '请求超时', error: '检查失败',
  proxy: '代理连接失败', dependency: '缺少采集依赖', health_unknown: '无法读取冷却记录', unsupported: '未接入', pending: '待检查',
};
function tone(state) {
  if (state === 'available') return 'ok';
  if (['close','break','sample'].includes(state)) return 'info';
  if (['stale','lagging','partial','limited','cooldown','calendar'].includes(state)) return 'warn';
  if (['network','timeout','error','invalid','proxy','health_unknown','dependency'].includes(state)) return 'bad';
  return 'muted';
}
const stamp = value => String(value || '').slice(0, 19).replace('T', ' ');
function details(kind, item) {
  const parts = [];
  if (item.latest) parts.push(stamp(item.latest));
  if (kind === 'quote' && item.total) parts.push(item.matched == null
    ? `返回 ${item.count}/${item.total} 只` : `时间符合 ${item.matched}/${item.total} 只`);
  else if (item.count) parts.push(`${item.count}${item.total ? '/' + item.total : ''} 条`);
  if (item.possible_gaps) parts.push(`疑缺 ${item.possible_gaps} 个分钟标签`);
  if (item.http) parts.push(`HTTP ${item.http}`);
  if (item.blocked_until) parts.push('可重试于 ' + new Date(item.blocked_until * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }));
  else if (Number.isFinite(item.ms)) parts.push(`${item.ms}\u00a0ms`);
  if (item.previous_success_at) parts.push('上次成功 ' + stamp(item.previous_success_at));
  return parts.join(' · ');
}

export function mountSourceCheck(field) {
  const button = field('check'), rows = field('check-rows'), status = field('check-status');
  let busy = false, timer, last = null;
  function render(data, notice = '') {
    if (busy) return;
    clearTimeout(timer);
    last = data;
    const report = data?.report, retry = data?.retry_seconds || 0;
    button.disabled = !data || data.active || retry > 0;
    button.textContent = data?.active ? '检查中…' : retry ? '等待下次检查' : '检查三家行情源';
    if (retry && !data.active) {
      timer = setTimeout(() => render({ ...data, retry_seconds: 0 }), retry * 1000);
      timer.unref?.();
    }
    const info = report ? `上次检查 ${stamp(report.finished_at)}（北京时间）` : '尚无检查结果';
    const next = retry && new Date(report.retry_at * 1000).toLocaleTimeString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false});
    status.textContent = [notice || data?.error, data ? info : '请重启本地平台服务以加载行情源检查。',
      data?.stale && `${data.stale}，请重新检查`, next && `${next} 后可再次检查`].filter(Boolean).join(' · ');
    status.className = data?.stale || data?.error || notice ? 'check-warning' : '';
    rows.replaceChildren();
    for (const [key, label, channels] of providers) {
      const row = document.createElement('tr'), title = document.createElement('th');
      title.scope = 'row'; title.textContent = label; row.append(title);
      for (const kind of ['daily', 'quote', 'minute']) {
        const item = report?.providers?.[key]?.[kind] || { state: channels.includes(kind) ? 'pending' : 'unsupported' };
        const cell = document.createElement('td'), badge = document.createElement('span');
        cell.setAttribute('data-channel', {daily:'前复权日线', quote:'报价', minute:'1 分钟观察'}[kind]);
        badge.className = 'check-badge check-' + (data?.stale ? 'muted' : tone(item.state));
        badge.textContent = labels[item.state] || '未知状态';
        cell.append(badge);
        const standby = key === 'eastmoney' && kind === 'quote';
        const detail = [standby && '模拟盘备用', standby && item.code && '抽查代码 ' + item.code,
          details(kind, item)].filter(Boolean).join(' · ');
        if (detail) { const note = document.createElement('small'); note.textContent = detail; cell.append(note); }
        row.append(cell);
      }
      rows.append(row);
    }
    const states = Object.values(report?.providers || {}).flatMap(provider => Object.values(provider).map(item => item.state));
    const advice = [];
    if (states.includes('lagging')) advice.push('滞后日线不替代目标日，更新时会尝试其他来源。');
    if (states.includes('proxy')) advice.push('请检查本机代理连接，稍后再试。');
    if (states.includes('network') || states.includes('timeout')) advice.push('连接异常的通道请稍后复查。');
    if (states.includes('calendar')) advice.push('请更新交易日历后复查。');
    if (states.includes('unconfigured')) advice.push('未选股票的通道可在「股票范围」里配置。');
    if (states.includes('dependency')) advice.push('请检查本机 Python 和 AKShare 依赖。');
    field('check-note').textContent = report
      ? `日线抽查 ${report.daily_code || '未配置'}，目标日 ${report.daily_date || '待确认'}（${report.daily_cutoff} 切换）。手选报价池 ${report.quote_count} 只，分钟抽查 ${report.minute_code || '未配置'}。行情时间取各源最新记录。分钟标签间断仅作提示，不补值。${advice.join('')}`
      : '日线和分钟各抽查 1 只，新浪和腾讯报价最多抽查 100 只，东方财富备用报价抽查 1 只。';
  }
  button.addEventListener('click', async () => {
    if (busy || button.disabled) return;
    busy = true; button.disabled = true; button.textContent = '检查中…';
    status.textContent = '正在向三家来源请求样本，表中保留上次结果。';
    try {
      const response = await fetch('/market-data-api/source-check', { method: 'POST' });
      if (!response.ok) throw new Error();
      const data = await response.json();
      busy = false; render(data);
    } catch {
      busy = false; render(last, '未能完成检查，请核对平台连接和登录状态。');
    }
  });
  return render;
}
