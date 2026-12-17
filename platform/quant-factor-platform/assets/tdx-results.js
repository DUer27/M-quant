export const tdxStateLabels = { not_connected: '尚未接入', not_started: '等待首次取数', running: '通达信取数中',
  sample_available: '已取得观察样本', partial: '部分取数成功', failed: '通达信取数失败', interrupted: '上次取数中断', configuration_changed: '名单已变化，旧结果仅供回看' };

export function renderTdxResults(root, collection) {
  const field = name => root.querySelector(`[data-sources="${name}"]`);
  const create = (tag, text) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; return node; };
  const table = (headings, rows) => {
    const wrap = create('div'); wrap.className = 'intraday-table-scroll';
    const node = create('table'), head = create('thead'), hr = create('tr'), body = create('tbody');
    headings.forEach(text => hr.append(create('th', text))); head.append(hr);
    for (const values of rows) { const row = create('tr'); values.forEach(text => row.append(create('td', text))); body.append(row); }
    node.append(head, body); wrap.append(node); return wrap;
  };
  const time = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '无';
  const data = collection?.report, state = collection?.state || 'not_started';
  const local = data?.transport === 'tq_local_http', denied = data?.capabilities?.minute === 'permission_denied';
  field('tdx-state').textContent = state === 'partial' && denied ? '部分接通 · 分钟需要L2权限' : tdxStateLabels[state] || state;
  const summary = [], coverage = data?.coverage;
  if (collection?.error) summary.push(collection.error);
  if (coverage) {
    const scope = collection.current_config === false ? '历史记录' : '本轮';
    const daily = coverage.daily === undefined ? '' : ' · 日线' + coverage.daily + '/' + coverage.total + '只';
    summary.push(`${scope}报价${coverage.quotes}/${coverage.total}只${daily} · 分钟${coverage.minutes}/${coverage.total}只`);
    if (data.elapsed_seconds !== undefined) summary.push(`耗时${data.elapsed_seconds}秒`);
    if (data.finished_at || data.started_at) summary.push((data.finished_at ? '结束于' : '开始于') + time(data.finished_at || data.started_at));
    if (!collection.error && data.note) summary.push(data.note);
    if (collection.current_config === false) summary.push('当前名单与本轮不一致，不视为新名单结果。');
  }
  field('tdx-summary').textContent = summary.join(' · ') || collection?.note || '在按来源取数中选择通达信并开始取数，随后可在此查看返回数据和失败原因。';
  const results = field('tdx-results'); results.replaceChildren();
  if (denied) results.append(create('p', '客户端明确返回：没有L2权限，无法获取小于日线的数据。本页保留报价/日线结果，分钟仍为空；未开通收费服务，未将其他来源分钟冒充通达信。'));
  if (data && !data.quotes?.length && !data.minutes?.length && !data.daily?.length) results.append(create('p', '本轮尚无有效报价或K线。'));
  if (collection?.cached_sample?.finished_at) results.append(create('p', '上次留存样本结束于' + time(collection.cached_sample.finished_at) + '，不计入本轮结果。'));
  if (data?.quotes?.length) {
    results.append(create('h4', '报价与盘口观察样本'));
    results.append(create('p', local ? '官方客户端快照：量为手、额为万元；盘口量仍为原始值。缺少刷新时刻时仅展示行情日期，不计算实时延迟。零价档位不视为有效盘口。' : '报价源时钟仅作原始字段展示，源日期和延迟尚未确认；数量保留原始单位，不冒充股数。'));
    results.append(table(['股票','最新价（元）','昨收（元）',local?'量（手）':'原始量',local?'额（万元）':'原始额','源日期/时钟','本机接收时间'], data.quotes.map(quote => [
      `${quote.code} ${quote.name}`, quote.last, quote.previous_close, quote.volume_raw, quote.amount_raw, [quote.source_date,quote.source_clock_raw].filter(Boolean).join(' ') || '未知', time(quote.received_at),
    ])));
    for (const quote of data.quotes) {
      const details = create('details'); details.append(create('summary', `${quote.code} ${quote.name} · 盘口${quote.book_depth !== undefined ? '有效'+quote.book_depth+'/5档' : ''}（量单位待核实）`));
      details.append(table(['档位','买价（元）','买量（原始值）','卖价（元）','卖量（原始值）'], quote.bids.map((bid, i) => [i + 1, bid.price, bid.volume_raw, quote.asks[i].price, quote.asks[i].volume_raw])));
      results.append(details);
    }
  }
  for (const series of data?.daily || []) {
    results.append(create('h4', `${series.code} ${series.name} · 日线截至${series.as_of} · 实际${series.count}条`));
    results.append(create('p', series.note || '来自本机客户端，实际历史范围取决于客户端已下载的数据。'));
    results.append(table(['日期','开','高','低','收','量（股）','额（元）'], series.rows.map(row=>[row.date,row.open,row.high,row.low,row.close,row.volume_shares,row.amount_yuan])));
  }
  for (const series of data?.minutes || []) {
    results.append(create('h4', `${series.code} ${series.name} · ${series.as_of} · ${series.count}根一分钟K线`));
    results.append(create('p', '下表展示最近12根原始OHLC；分钟闭合、量额单位仍待验证，策略准入关闭。历史日期不能当成今日实时行情。'));
    results.append(table(['源标签（北京时间）','开','高','低','收',local?'量（股）':'量（原始值）',local?'额（元）':'额（原始值）'], series.rows.slice(-12).map(row => [time(row.time),row.open,row.high,row.low,row.close,local?row.volume_shares:row.volume_raw,local?row.amount_yuan:row.amount_raw])));
  }
  const attempts = field('tdx-attempts'); attempts.replaceChildren();
  for (const attempt of data?.attempts || []) {
    const card = create('article'); card.className = 'source-category-card';
    card.append(create('h4', `${attempt.host}:${attempt.port} · ${attempt.handshake ? local ? '官方数据接口已响应' : '握手完成' : '尚无有效响应'}`));
    if (attempt.reason) card.append(create('p', `${attempt.error_type}：${attempt.reason}`));
    for (const check of attempt.checks || []) card.append(create('p', `${{quote:'批量报价',minute:'分钟K线',daily:'日线',info:'证券基础信息',more:'行情日期与交易状态'}[check.kind] || check.kind}${check.code ? ' '+check.code : ''}：${check.permission_denied ? '权限不足' : check.ok ? '返回并通过基础校验' : '失败'} · ${check.elapsed_seconds}秒 · ${check.reason || (check.symbol_errors || []).map(error => error.code + ' ' + error.reason).join('；')}`));
    for (const payload of attempt.payloads || []) card.append(create('p', `响应证据：${payload.kind} · ${payload.body_length}字节 · ${payload.body_prefix_hex}`));
    attempts.append(card);
  }
}
