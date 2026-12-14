import './quant-engineer-product-pool.js?v=20261214-python-v1';

const QUANT_ENGINEER_MARKET = '中国 A 股';
const QUANT_ENGINEER_UNIVERSE = '全部 A 股（沪市、深市、北交所）；排除 ST、退市风险股、上市不足一年';
const QUANT_ENGINEER_CONSTRAINTS = [
  '只研究中国 A 股；默认覆盖沪市、深市、北交所，排除 ST、退市风险股、上市不足一年。',
  '不编造收益、回测、实盘或未提供的数据。',
  '财报和公告按可得时间使用，禁止未来函数。',
  '先生成候选因子，再组合策略；默认分析基本面、技术、资金流、估值、情绪/拥挤度，所有因子未验证前不得视为有效。',
  '默认使用日频研究；不自动下单、不自动修改正式策略。',
];

const SAMPLE_MATERIAL = `某消费行业研究认为，收入增速与渠道库存周转是股价表现的重要线索。公司在促销期之后如果库存快速下降，通常意味着需求改善；但如果应收账款增速高于收入增速，可能存在回款压力。研究建议结合毛利率变化、经营现金流和估值分位，寻找盈利质量改善且拥挤度不高的标的。组合按月调仓，剔除流动性不足和重大风险事件股票。`;

const state = {
  materials: [],
  typedDocumentId: null,
  typedDocumentText: '',
  historyDocument: null,
  historyDocuments: [],
  autoSaveTimer: null,
  fileReadPromise: Promise.resolve(),
  serverApiConfigured: false,
  engineError: null,
  activeInput: 'text',
  activeResult: 'factors',
  result: null,
  libraryFactors: [],
  libraryStrategies: [],
  analyzing: false,
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character]));
}

function setText(selector, value) {
  const element = $(selector);
  if (element) element.textContent = value;
}

function setSignal(kind, status, text) {
  const dot = $(`#quant-engineer-signal-${kind}`);
  const label = $(`#quant-engineer-signal-${kind}-text`);
  if (dot) {
    dot.classList.remove('is-good', 'is-local', 'is-waiting', 'is-connecting', 'is-error');
    dot.classList.add(`is-${status}`);
  }
  if (label) label.textContent = text;
}

function updateCharCount() {
  const input = $('#quant-engineer-material');
  setText('#quant-engineer-char-count', `${input?.value.length || 0} 字符`);
}

function setQuantEngineerPageMode(mode) {
  const page = $('#quant-engineer-view');
  if (!page) return;
  const resolved = mode === 'library' ? 'library' : 'development';
  page.dataset.quantMode = resolved;
  $$('[data-quant-page-tab]').forEach((button) => {
    const active = button.dataset.quantPageTab === resolved;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  if (resolved === 'library') loadDatabaseOverview();
}

function setInputTab(tab) {
  state.activeInput = tab;
  $$('[data-quant-input-tab]').forEach((button) => {
    const active = button.dataset.quantInputTab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  $$('[data-quant-input-pane]').forEach((pane) => { pane.hidden = pane.dataset.quantInputPane !== tab; });
}

function setResultTab(tab) {
  state.activeResult = tab;
  $$('[data-quant-result-tab]').forEach((button) => {
    const active = button.dataset.quantResultTab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  $$('[data-quant-result-pane]').forEach((pane) => { pane.hidden = pane.dataset.quantResultPane !== tab; });
}

function setStepState(step, status) {
  const element = document.querySelector(`[data-quant-step="${step}"]`);
  if (!element) return;
  element.classList.remove('is-ready', 'is-running', 'is-done');
  if (status) element.classList.add(`is-${status}`);
}

function setTokenUsage(usage) {
  const label = $('#quant-engineer-token-usage');
  if (!label) return;
  if (!usage || !Number(usage.total_tokens)) { label.textContent = 'Token 用量：服务未返回'; return; }
  const prompt = usage.prompt_tokens ? `输入 ${usage.prompt_tokens.toLocaleString()}` : '输入—';
  const completion = usage.completion_tokens ? `输出 ${usage.completion_tokens.toLocaleString()}` : '输出—';
  label.textContent = `Token 用量：${prompt} · ${completion} · 合计 ${Number(usage.total_tokens).toLocaleString()}`;
}

function setAnalysisProgress(value, label, error = false) {
  const progress = Math.max(0, Math.min(100, Number(value) || 0));
  setText('#quant-engineer-progress-label', label || '分析中');
  setText('#quant-engineer-progress-value', `${progress}%`);
  const bar = $('#quant-engineer-progress-bar');
  if (bar) { bar.style.width = `${progress}%`; bar.classList.toggle('is-error', error); }
}

function setRunning(running) {
  state.analyzing = running;
  const button = $('#quant-engineer-analyze');
  if (button) {
    button.disabled = running;
    button.textContent = running ? '分析中…' : '开始分析';
  }
  setText('#quant-engineer-run-status', running ? '智能体分析中' : '等待输入');
  $('#quant-engineer-run-status')?.classList.toggle('pending', running);
  $('#quant-engineer-run-status')?.classList.toggle('neutral', !running);
  window.dispatchEvent(new CustomEvent(running ? 'quant-engineer:analysis-started' : 'quant-engineer:analysis-finished'));
}

function sourceText() {
  const typed = $('#quant-engineer-material')?.value.trim() || '';
  const history = state.historyDocument?.contentText || '';
  const uploaded = state.materials.filter((item) => item.text).map((item) => item.text).join('\n');
  const fileFallback = !uploaded && state.materials.length ? `已上传资料文件：${state.materials.map((item) => item.name).join('、')}；请使用文件内容进行解析。` : '';
  return [typed, history, uploaded, fileFallback].filter(Boolean).join('\n').trim();
}

const DB_API = '/quant-engineer-api';

async function requestDatabase(path, options = {}) {
  const response = await fetch(`${DB_API}${path}`, { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(data.error || `数据库请求失败（${response.status}）`); error.status = response.status; error.code = data.code; throw error; }
  return data;
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

async function fileToBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  return btoa(binary);
}

async function persistMaterials(text) {
  const documentIds = [];
  if (state.historyDocument?.id) documentIds.push(state.historyDocument.id);
  const typed = $('#quant-engineer-material')?.value.trim() || '';
  if (typed) {
    if (!state.typedDocumentId || state.typedDocumentText !== typed) {
      const saved = await requestDatabase('/documents', {
        method: 'POST',
        body: JSON.stringify({ name: `粘贴资料-${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}.txt`, originalName: '粘贴资料.txt', mimeType: 'text/plain', contentText: typed, sourceKind: 'pasted' }),
      });
      state.typedDocumentId = saved.id;
      state.typedDocumentText = typed;
    }
    documentIds.push(state.typedDocumentId);
  }
  for (const entry of state.materials) {
    if (!entry.documentId) {
      const body = { originalName: entry.name, mimeType: entry.type || 'application/octet-stream', sizeBytes: entry.size, contentText: entry.text || null, sourceKind: 'upload' };
      if (!entry.text && entry.file) body.contentBase64 = await fileToBase64(entry.file);
      const saved = await requestDatabase('/documents', { method: 'POST', body: JSON.stringify(body) });
      entry.documentId = saved.id;
      if (saved.contentText) entry.text = saved.contentText;
    }
    documentIds.push(entry.documentId);
  }
  return [...new Set(documentIds)];
}

function renderHistoryDocuments() {
  const query = ($('#quant-engineer-history-search')?.value || '').trim().toLowerCase();
  const items = state.historyDocuments.filter((item) => !query || item.name.toLowerCase().includes(query));
  const list = $('#quant-engineer-history-list');
  if (!items.length) { list.innerHTML = '<span class="agent-empty-state">没有匹配的历史资料</span>'; return; }
  list.innerHTML = items.map((item) => `<button type="button" class="quant-engineer-history-item ${state.historyDocument?.id === item.id ? 'is-selected' : ''}" data-quant-history-id="${escapeHtml(item.id)}"><strong>${escapeHtml(item.name)}</strong><small>${formatBytes(item.sizeBytes)} · ${escapeHtml(item.extension || '')}</small></button>`).join('');
}

async function loadHistoryDocuments() {
  try {
    state.historyDocuments = await requestDatabase('/documents?limit=200');
    renderHistoryDocuments();
  } catch (error) {
    $('#quant-engineer-history-list').innerHTML = `<span class="agent-empty-state">历史资料读取失败：${escapeHtml(error.message)}</span>`;
  }
}

async function selectHistoryDocument(documentId) {
  try {
    const document = await requestDatabase(`/documents/${encodeURIComponent(documentId)}`);
    state.historyDocument = document;
    setText('#quant-engineer-history-selected', `已选择：${document.name}，正文 ${document.contentText?.length || 0} 字符，将直接用于本次分析。`);
    $('#quant-engineer-history-selected').hidden = false;
    setText('#quant-engineer-input-status', `已载入历史资料：${document.name}。`);
    renderHistoryDocuments();
  } catch (error) { setText('#quant-engineer-input-status', `历史资料载入失败：${error.message}`); }
}

function scheduleMaterialAutosave() {
  clearTimeout(state.autoSaveTimer);
  const text = $('#quant-engineer-material')?.value.trim() || '';
  if (!text && !state.materials.length) return;
  state.autoSaveTimer = setTimeout(async () => {
    try {
      const documentIds = await persistMaterials(text);
      setSignal('storage', 'good', `已保存 ${documentIds.length} 份资料`);
      setText('#quant-engineer-input-status', `资料已自动保存，当前关联 ${documentIds.length} 份资料。`);
      await loadDatabaseOverview();
    } catch (error) {
      setSignal('storage', 'error', '保存失败');
      setText('#quant-engineer-input-status', `自动保存失败：${error.message}`);
    }
  }, 900);
}

async function persistAnalysis(result, payload, documentIds) {
  return requestDatabase('/analyses', {
    method: 'POST',
    body: JSON.stringify({ result, material: payload.material, options: payload.options, documentIds, title: result.strategy?.name || '量化工程分析' }),
  });
}

function renderFactorLibraryCard(item) {
  return `<article class="quant-engineer-factor-card ${item.duplicate ? 'is-duplicate' : ''}" data-quant-open-detail="factor" data-detail-id="${escapeHtml(item.id)}" tabindex="0" role="button" aria-label="查看因子${escapeHtml(item.name)}详情"><button type="button" class="quant-engineer-library-delete" data-quant-delete-factor="${escapeHtml(item.id)}" aria-label="删除因子${escapeHtml(item.name)}" title="删除因子">×</button><div class="quant-engineer-card-head"><span class="quant-engineer-factor-id">${escapeHtml(item.factor_key || item.id)}</span><span class="tag ${item.executable_status === 'ready' ? 'good' : 'pending'}">${escapeHtml(item.executable_status === 'ready' ? '可执行' : '待补齐')}</span></div><h3>${escapeHtml(item.name)}</h3><p><strong>计算表达：</strong>${escapeHtml(item.formula || '待补充计算表达式')}</p><p><strong>方向：</strong>${escapeHtml(item.direction || '待确认')}　<strong>来源：</strong>${escapeHtml(item.source || 'API / 研究资料')}</p><div class="quant-engineer-card-footer"><span>置信度 ${escapeHtml(item.confidence ?? '待评估')}</span>${item.implementation_path ? `<a class="inline-link" href="/quant-engineer-api/factors/${encodeURIComponent(item.id)}/code">下载代码</a>` : ''}</div></article>`;
}

function renderStrategyLibraryCard(item) {
  return `<article class="quant-engineer-strategy-card" data-quant-open-detail="strategy" data-detail-id="${escapeHtml(item.id)}" tabindex="0" role="button" aria-label="查看策略${escapeHtml(item.name)}详情"><button type="button" class="quant-engineer-library-delete" data-quant-delete-strategy="${escapeHtml(item.id)}" aria-label="删除策略${escapeHtml(item.name)}" title="删除策略">×</button><div class="quant-engineer-card-head"><span class="tag neutral">策略骨架</span><span class="quant-engineer-draft-state">${escapeHtml(item.executable_status === 'ready' ? '可执行' : '待补齐')}</span></div><h3>${escapeHtml(item.name)}</h3><dl><div><dt>股票范围</dt><dd>${escapeHtml(item.universe || '待确定股票范围')}</dd></div><div><dt>排序逻辑</dt><dd><code>${escapeHtml(item.ranking || '待补充排序逻辑')}</code></dd></div><div><dt>调仓规则</dt><dd>${escapeHtml(item.rebalance || '日频')}</dd></div><div><dt>风险约束</dt><dd>${escapeHtml(item.risk_constraints || '暂不约束')}</dd></div></dl>${item.implementation_path ? `<div class="quant-engineer-strategy-actions"><a class="inline-link" href="/quant-engineer-api/strategies/${encodeURIComponent(item.id)}/code">下载策略代码</a></div>` : ''}</article>`;
}

function renderPersistentLibraries(factors, strategies) {
  state.libraryFactors = factors;
  state.libraryStrategies = strategies;
  renderFilteredLibraries();
}

function renderFilteredLibraries() {
  const factorQuery = ($('#quant-engineer-factor-library-search')?.value || '').trim().toLowerCase();
  const strategyQuery = ($('#quant-engineer-strategy-library-search')?.value || '').trim().toLowerCase();
  const factors = state.libraryFactors.filter((item) => !factorQuery || [item.name, item.factor_key, item.formula, item.source, item.direction].some((value) => String(value || '').toLowerCase().includes(factorQuery)));
  const strategies = state.libraryStrategies.filter((item) => !strategyQuery || [item.name, item.strategy_key, item.universe, item.ranking, item.rebalance, item.risk_constraints].some((value) => String(value || '').toLowerCase().includes(strategyQuery)));
  setText('#quant-engineer-factor-library-count', factorQuery ? `${factors.length}/${state.libraryFactors.length} 个因子` : `${factors.length} 个因子`);
  setText('#quant-engineer-strategy-library-count', strategyQuery ? `${strategies.length}/${state.libraryStrategies.length} 个策略` : `${strategies.length} 个策略`);
  $('#quant-engineer-factor-library-grid').innerHTML = factors.length ? factors.map(renderFactorLibraryCard).join('') : '<div class="agent-empty-state">没有匹配的因子</div>';
  $('#quant-engineer-strategy-library-grid').innerHTML = strategies.length ? strategies.map(renderStrategyLibraryCard).join('') : '<div class="agent-empty-state">没有匹配的策略</div>';
}

function renderDatabaseOverview(overview) {
  const counts = overview.counts || {};
  setText('#quant-engineer-db-documents', String(counts.documents || 0));
  setText('#quant-engineer-db-analyses', String(counts.analyses || 0));
  setText('#quant-engineer-db-factors', String(counts.factors || 0));
  setText('#quant-engineer-db-strategies', String(counts.strategies || 0));
  setText('#quant-engineer-database-detail', `${overview.database?.engine || 'SQLite'} · 资料、分析、因子、策略和验证记录已持久化`);
  setText('#quant-engineer-database-status', '已连接');
  $('#quant-engineer-database-status')?.classList.remove('pending', 'watch');
  $('#quant-engineer-database-status')?.classList.add('good');
  const documents = overview.documents || [];
  const factors = overview.factors || [];
  const strategies = overview.strategies || [];
  renderPersistentLibraries(factors, strategies);
  $('#quant-engineer-db-document-list').innerHTML = documents.length ? documents.map((item) => `<div class="quant-engineer-db-item"><button type="button" class="quant-engineer-db-item-main" data-quant-open-detail="document" data-detail-id="${escapeHtml(item.id)}" title="打开${escapeHtml(item.name)}"><strong>${escapeHtml(item.name)}</strong><small>${formatBytes(item.sizeBytes)}</small></button><a class="quant-engineer-db-download" href="/quant-engineer-api/documents/${encodeURIComponent(item.id)}/download" title="下载资料" aria-label="下载${escapeHtml(item.name)}">↓</a><button type="button" class="quant-engineer-db-delete" data-quant-delete-document="${escapeHtml(item.id)}" aria-label="删除${escapeHtml(item.name)}" title="删除资料">×</button></div>`).join('') : '<span class="agent-empty-state">暂无资料</span>';
  $('#quant-engineer-db-factor-list').innerHTML = factors.slice(0, 8).length ? factors.slice(0, 8).map((item) => `<div class="quant-engineer-db-item"><button type="button" class="quant-engineer-db-item-main" data-quant-open-detail="factor" data-detail-id="${escapeHtml(item.id)}"><strong title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</strong><small>${escapeHtml(item.status || 'candidate')}</small></button><button type="button" class="quant-engineer-db-delete" data-quant-delete-factor="${escapeHtml(item.id)}" aria-label="删除${escapeHtml(item.name)}" title="删除因子">×</button></div>`).join('') : '<span class="agent-empty-state">暂无因子</span>';
  $('#quant-engineer-db-strategy-list').innerHTML = strategies.slice(0, 8).length ? strategies.slice(0, 8).map((item) => `<div class="quant-engineer-db-item"><button type="button" class="quant-engineer-db-item-main" data-quant-open-detail="strategy" data-detail-id="${escapeHtml(item.id)}"><strong title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</strong><small>${escapeHtml(item.status || 'draft')}</small></button><button type="button" class="quant-engineer-db-delete" data-quant-delete-strategy="${escapeHtml(item.id)}" aria-label="删除${escapeHtml(item.name)}" title="删除策略">×</button></div>`).join('') : '<span class="agent-empty-state">暂无策略</span>';
}

async function loadEngineStatus() {
  if (typeof window.QUANT_ENGINEER_API?.analyze === 'function') {
    state.engineError = null;
    setText('#quant-engineer-mode-title', '外部策略生成接口');
    setText('#quant-engineer-mode-detail', '已接入浏览器生成接口；生成失败会保留实际错误。');
    setSignal('api', 'good', '外部生成接口已接入');
    setSignal('engine', 'good', '外部 API 模式');
    return true;
  }
  try {
    const status = await requestDatabase('/status');
    state.serverApiConfigured = Boolean(status.configured);
    state.engineError = state.serverApiConfigured ? null : status.reason === 'missing_base_url' ? '当前服务缺少生成 API 地址，无法生成真实策略。' : '当前服务尚未配置生成 API 密钥，无法生成真实策略。';
    setText('#quant-engineer-mode-title', state.serverApiConfigured ? '生成 API 已配置' : '尚未接通策略生成');
    setText('#quant-engineer-mode-detail', state.serverApiConfigured ? `当前服务模型：${status.model || '已配置'}；实际连接结果以生成请求为准。` : state.engineError);
    setSignal('api', state.serverApiConfigured ? 'good' : 'waiting', state.serverApiConfigured ? `${status.provider || '外部'} API 已配置` : '等待生成 API 配置');
    setSignal('engine', state.serverApiConfigured ? 'good' : 'waiting', state.serverApiConfigured ? `API 模式 · ${status.model || '已配置'}` : '无法生成真实策略');
    return state.serverApiConfigured;
  } catch (error) {
    state.serverApiConfigured = false;
    state.engineError = `API 状态读取失败：${error.message}`;
    setSignal('api', 'error', 'API 状态未知');
    setSignal('engine', 'error', '生成服务状态未确认');
    setText('#quant-engineer-mode-title', '生成服务状态未确认');
    setText('#quant-engineer-mode-detail', state.engineError);
    return false;
  }
}

async function loadDatabaseOverview() {
  try {
    renderDatabaseOverview(await requestDatabase('/overview'));
    setSignal('database', 'good', 'SQLite 已连接');
  } catch (error) {
    setSignal('database', 'error', '数据库不可用');
    setText('#quant-engineer-database-status', '未连接');
    $('#quant-engineer-database-status')?.classList.remove('pending', 'good');
    $('#quant-engineer-database-status')?.classList.add('watch');
    setText('#quant-engineer-database-detail', `数据库暂不可用：${error.message}`);
  }
}

function strategyBlockers(item) {
  if (item.execution_status === 'python_runtime_required') return ['确认入池后核对 Python 依赖、行情和运行环境'];
  const blockers = [];
  if (item.factor_link_status !== 'linked') blockers.push('因子未完成有效绑定或权重组合');
  if (!item.factor_combination || /^待/.test(String(item.factor_combination))) blockers.push('缺少因子组合公式');
  if (!item.entry_rule || /^待/.test(String(item.entry_rule))) blockers.push('缺少入场规则');
  if (!item.exit_rule || /^待/.test(String(item.exit_rule))) blockers.push('缺少退出规则');
  if (!item.implementation?.code) blockers.push('缺少策略代码');
  if (!item.signal_contract) blockers.push('缺少交易信号合同');
  if (item.strategy_uniqueness_status === 'duplicate_combination') blockers.push('与其他策略使用相同因子、权重和交易规则');
  return blockers.length ? blockers : ['等待伙伴接入回测引擎'];
}

function renderStrategyExecutionDetails(item) {
  const bindings = Array.isArray(item.factor_bindings) ? item.factor_bindings : [];
  const blockers = strategyBlockers(item);
  return `<details class="quant-engineer-strategy-execution-details"><summary>${escapeHtml(item.executable_status === 'ready' ? '查看交易策略定义' : '查看缺失执行定义')}</summary><div class="quant-engineer-strategy-execution-body"><p><strong>策略状态：</strong>${escapeHtml(item.execution_status === 'python_runtime_required' ? 'Python 源码已生成，尚未回测' : item.executable_status === 'ready' ? '完整策略候选，等待回测引擎接入' : '策略骨架，尚未形成可执行交易策略')}</p><p><strong>因子组合：</strong>${escapeHtml(bindings.map(binding => `${binding.factor_id} × ${binding.weight ?? '未定'}（${binding.role || '未定角色'}）`).join(' ＋ ') || '未完成')}</p><p><strong>组合公式：</strong>${escapeHtml(typeof item.factor_combination === 'object' ? JSON.stringify(item.factor_combination) : item.factor_combination || '未定义')}</p><p><strong>交易信号：</strong>${item.execution_status === 'python_runtime_required' ? '通过 handle_data 提交模拟委托' : item.signal_contract ? '已定义 signal_date、execution_not_before、target_weights 等输出' : '未定义交易信号合同'}</p><p><strong>代码：</strong>${item.implementation?.code ? '已生成策略实现代码' : '未生成策略实现代码'}</p><ul>${blockers.map(blocker => `<li>${escapeHtml(blocker)}</li>`).join('')}</ul></div></details>`;
}

function renderResult(result) {
  state.result = result;
  const { factors, strategy, validation, insights, meta } = result;
  const strategies = Array.isArray(result.strategies) && result.strategies.length ? result.strategies : [strategy];
  setTokenUsage(result.usage);
  setText('#quant-engineer-source-count', String(meta.sourceCount));
  setText('#quant-engineer-insight-count', String(insights.length));
  setText('#quant-engineer-factor-count', String(factors.length));
  setText('#quant-engineer-strategy-count', String(strategies.length));
  setText('#quant-engineer-factor-badge', String(factors.length));
  const productCount = Array.isArray(result.strategy_products) ? result.strategy_products.length : 0;
  setText('#quant-engineer-result-summary', `已从 ${meta.chars} 个字符中提炼 ${insights.length} 条研究要点，生成 ${factors.length} 个候选因子、${strategies.length} 个策略骨架和 ${productCount} 个完整策略成品；${productCount ? '完整策略已保存到完整策略池。' : '当前尚未形成完整交易策略，请查看策略草案下方的阻断原因。'}`);
  setText('#quant-engineer-run-status', '分析完成');
  $('#quant-engineer-run-status')?.classList.remove('neutral', 'pending');
  $('#quant-engineer-run-status')?.classList.add('good');
  $('#quant-engineer-save').disabled = false;
  $('#quant-engineer-export').disabled = false;

  $('#quant-engineer-result-factors').innerHTML = `<div class="quant-engineer-insight-strip"><strong>识别要点</strong>${insights.map((item) => `<span>${escapeHtml(item)}</span>`).join('')}</div><div class="quant-engineer-factor-grid">${factors.map((factor) => `<article class="quant-engineer-factor-card ${factor.duplicate ? 'is-duplicate' : ''}"><div class="quant-engineer-card-head"><span class="quant-engineer-factor-id">${escapeHtml(factor.id)}</span><span class="tag ${factor.duplicate ? 'duplicate' : factor.executable_status === 'ready' ? 'good' : 'pending'}">${escapeHtml(factor.duplicate ? '重复因子' : factor.executable_status === 'ready' ? '可执行' : '待补齐')}</span></div><h3>${escapeHtml(factor.name)}</h3><p><strong>计算表达：</strong>${escapeHtml(factor.formula)}</p><p><strong>方向：</strong>${escapeHtml(factor.direction)}　<strong>来源：</strong>${escapeHtml(factor.source)}</p><div class="quant-engineer-card-footer"><span>${escapeHtml(factor.executable_status === 'ready' ? '已具备执行定义，仍需回测验证' : '缺少执行字段')}</span><button type="button" data-quant-copy-factor="${escapeHtml(factor.id)}">复制因子定义</button></div></article>`).join('')}</div>`;
  $('#quant-engineer-result-strategy').innerHTML = `<div class="quant-engineer-strategy-library-grid quant-engineer-result-strategy-grid">${strategies.map((item) => `<article class="quant-engineer-strategy-card"><div class="quant-engineer-card-head"><span class="tag ${item.executable_status === 'ready' ? 'good' : 'neutral'}">${escapeHtml(item.executable_status === 'ready' ? '可执行草案' : '待补齐执行定义')}</span><span class="quant-engineer-draft-state">${escapeHtml(item.id || 'strategy')}</span></div><h3>${escapeHtml(item.name)}</h3><dl><div><dt>股票范围</dt><dd>${escapeHtml(item.universe || '')}</dd></div><div><dt>排序逻辑</dt><dd><code>${escapeHtml(item.ranking || '')}</code></dd></div><div><dt>调仓规则</dt><dd>${escapeHtml(item.rebalance || '')}</dd></div><div><dt>风险约束</dt><dd>${escapeHtml(item.risk || '')}</dd></div></dl><div class="quant-engineer-strategy-actions"><span>${escapeHtml(item.execution_status === 'python_runtime_required' ? 'Python 策略已生成，待确认入池' : item.executable_status === 'ready' ? '完整策略候选：等待伙伴回测引擎接入' : '策略骨架：尚未形成完整交易策略')}</span><span>${escapeHtml(item.executable_status === 'ready' ? '可进入回测交接' : '待补齐执行字段')}</span></div>${renderStrategyExecutionDetails(item)}</article>`).join('')}</div>`;
  $('#quant-engineer-result-validation').innerHTML = `<div class="quant-engineer-validation-list">${validation.map((item, index) => `<article><span>${index + 1}</span><div><strong>${index < 2 ? '数据与口径' : '验证路径'}</strong><p>${escapeHtml(item)}</p></div></article>`).join('')}</div>`;
  setStepState('parse', 'done'); setStepState('factor', 'done'); setStepState('strategy', 'done'); setStepState('validate', 'done');
}

async function persistResult(result, payload, text) {
  const documentIds = await persistMaterials(text);
  const saved = result.duplicate ? null : await persistAnalysis(result, payload, documentIds);
  if (saved) window.dispatchEvent(new CustomEvent('quant-engineer:analysis-saved', { detail: { analysisId: saved.id } }));
  await loadDatabaseOverview();
  return { documentIds, analysis: saved };
}

async function runServerAnalysisJob(payload) {
  const started = await requestDatabase('/analyze/start', { method: 'POST', body: JSON.stringify(payload) });
  const jobId = started.jobId;
  if (!jobId) throw new Error('后台分析任务未创建');
  setAnalysisProgress(8, '后台分析已启动');
  setText('#quant-engineer-run-status', '后台分析已启动');
  setText('#quant-engineer-input-status', '服务器后台正在持续分析；页面可以保持打开，也可以稍后回来查看结果。');
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const job = await requestDatabase(`/analyze/jobs/${encodeURIComponent(jobId)}`);
    setAnalysisProgress(job.progress?.value ?? (job.status === 'queued' ? 8 : 35), job.progress?.label || (job.status === 'queued' ? '后台任务排队中' : '后台模型分析中'), job.status === 'failed');
    if (job.status === 'queued' || job.status === 'running') {
      setText('#quant-engineer-run-status', job.status === 'queued' ? '后台任务排队中' : '后台模型分析中');
      continue;
    }
    if (job.status === 'completed') return { result: job.result, analysisId: job.analysisId };
    throw new Error(job.error || '后台分析任务失败');
  }
}

async function analyze() {
  if (state.analyzing) return;
  await state.fileReadPromise;
  if (state.materials.length && !state.materials.some((item) => item.text)) await persistMaterials('');
  const text = sourceText();
  if (!text) {
    setText('#quant-engineer-input-status', '请先粘贴资料或选择文件。');
    $('#quant-engineer-material')?.focus();
    return;
  }
  if (!($('#quant-engineer-material')?.value.trim() || state.historyDocument?.contentText?.trim() || state.materials.some(item => item.text?.trim()))) {
    setText('#quant-engineer-input-status', '资料正文尚未成功解析，无法仅凭文件名生成策略。请先查看原文或补充可读取的文本。');
    return;
  }
  const payload = {
    material: text,
    files: state.materials.map(({ name, type, size }) => ({ name, type, size })),
    options: { productKind: 'python_strategy', goal: $('#quant-engineer-goal')?.value, market: QUANT_ENGINEER_MARKET, universe: QUANT_ENGINEER_UNIVERSE, horizon: $('#quant-engineer-horizon')?.value, risk: 'unconstrained' },
    constraints: QUANT_ENGINEER_CONSTRAINTS,
  };
  if (state.analyzing) return;
  setRunning(true);
  setAnalysisProgress(4, '正在准备分析资料');
  let finalStatus = '生成失败', finalTone = 'watch';
  ['parse', 'factor', 'strategy', 'validate'].forEach((step) => setStepState(step, 'ready'));
  try {
    if (!(await loadEngineStatus())) throw new Error(state.engineError || '当前服务尚未接通真实生成 API');
    const usingExternalApi = typeof window.QUANT_ENGINEER_API?.analyze === 'function';
    setSignal('engine', 'good', '正在调用真实生成接口');
    let result, savedAnalysisId = null, serverDocumentIds = [];
    if (usingExternalApi) {
      result = await window.QUANT_ENGINEER_API.analyze(payload);
    } else {
      serverDocumentIds = await persistMaterials(text);
      payload.documentIds = serverDocumentIds;
      const completedJob = await runServerAnalysisJob(payload);
      result = completedJob.result;
      savedAnalysisId = completedJob.analysisId;
    }
    renderResult(result);
    setAnalysisProgress(76, '模型返回完成，正在检查因子和策略');
    setSignal('engine', 'good', '生成接口已返回');
    try {
      if (result.duplicate) {
        finalStatus = '分析完成，重复结果未保存';
        finalTone = 'pending';
        setSignal('storage', 'watch', '重复结果未写入');
        setText('#quant-engineer-input-status', '本次结果与历史分析相同，已展示结果并保存资料，未重复写入分析记录。');
        await loadDatabaseOverview();
      } else {
        const { documentIds, analysis } = usingExternalApi
          ? await persistResult(result, payload, text)
          : { documentIds: serverDocumentIds, analysis: savedAnalysisId ? await requestDatabase(`/analyses/${encodeURIComponent(savedAnalysisId)}`) : null };
        if (!analysis) throw new Error('后台分析已返回，但没有可读取的已保存分析记录');
        if (!usingExternalApi) {
          window.dispatchEvent(new CustomEvent('quant-engineer:analysis-saved', { detail: { analysisId: analysis.id } }));
          await loadDatabaseOverview();
        }
        const completed = analysis.strategyProducts?.length || 0;
        finalStatus = completed ? `已保存 ${completed} 个 Python 策略成品` : '研究结果已保存，代码成品未完成';
        finalTone = completed ? 'good' : 'pending';
        setAnalysisProgress(96, completed ? `已保存 ${completed} 个完整策略` : '正在保存研究蓝图');
        setSignal('storage', 'good', `已保存 ${documentIds.length} 份资料`);
        setText('#quant-engineer-input-status', completed ? `已保存 ${completed} 个Python 策略成品，可在“生成结果”旁加入回测池，或在“完整策略”中检查代码；尚未执行交易回测。` : `已保存研究蓝图，尚未产出可入池的Python 策略成品。${analysis.productIssues?.[0]?.message || '请查看校验结果，补齐 Python 策略包和所需数据。'}`);
      }
    } catch (storageError) {
      finalStatus = '生成已返回，保存失败';
      setSignal('storage', 'error', '保存失败');
      setText('#quant-engineer-input-status', `生成接口已返回，但数据库保存失败：${storageError.message}`);
    }
  } catch (error) {
    if (error.code === 'DUPLICATE_ANALYSIS' || error.status === 409 && /完全相同|重复/.test(error.message)) {
      finalStatus = '重复分析已阻止';
      setSignal('engine', 'error', '重复结果未保存');
      setText('#quant-engineer-input-status', '本次结果与历史分析完全相同，未重复写入数据库。请调整分析目标或重新选择资料范围。');
    } else {
      setAnalysisProgress(100, '失败：请查看错误信息', true);
      setSignal('engine', 'error', '策略生成失败');
      setText('#quant-engineer-input-status', `本次未生成或保存策略：${error.message}`);
    }
  } finally {
    setRunning(false);
    setText('#quant-engineer-run-status', finalStatus);
    $('#quant-engineer-run-status')?.classList.remove('neutral', 'pending', 'good', 'watch');
    $('#quant-engineer-run-status')?.classList.add(finalTone);
    if (finalTone !== 'watch') setAnalysisProgress(100, finalStatus);
  }
}

function handleFiles(files) {
  state.materials = [...files].map((file) => ({ name: file.name, type: file.type, size: file.size, text: '', file, documentId: null }));
  const list = $('#quant-engineer-file-list');
  if (list) list.innerHTML = state.materials.length ? state.materials.map((file) => `<div class="quant-engineer-file-item"><span>${escapeHtml(file.name)}</span><small>${Math.max(1, Math.round(file.size / 1024))} KB · ${/pdf|word|document/i.test(file.type + file.name) ? '待 API 解析' : '已读取'}</small></div>`).join('') : '<span class="agent-empty-state">尚未选择文件</span>';
  state.fileReadPromise = Promise.all(state.materials.map(async (entry) => {
    const file = entry.file;
    const isText = /text\/|json|csv|markdown|plain/i.test(file?.type || '') || /\.(txt|md|csv|json)$/i.test(file?.name || '');
    if (file && isText && typeof file.text === 'function') entry.text = (await file.text()).slice(0, 30000);
    return entry;
  })).then(() => { scheduleMaterialAutosave(); });
  setText('#quant-engineer-input-status', `${state.materials.length} 个文件已加入分析上下文，正在自动保存。`);
  scheduleMaterialAutosave();
}

function clearAll() {
  const input = $('#quant-engineer-material');
  if (input) input.value = '';
  const fileInput = $('#quant-engineer-file');
  if (fileInput) fileInput.value = '';
  clearTimeout(state.autoSaveTimer);
  state.materials = []; state.typedDocumentId = null; state.typedDocumentText = ''; state.historyDocument = null; state.fileReadPromise = Promise.resolve(); state.result = null;
  updateCharCount();
  setText('#quant-engineer-source-count', '0'); setText('#quant-engineer-insight-count', '0'); setText('#quant-engineer-factor-count', '0'); setText('#quant-engineer-strategy-count', '0'); setText('#quant-engineer-factor-badge', '0');
  setText('#quant-engineer-run-status', '等待输入');
  setAnalysisProgress(0, '等待开始');
  setTokenUsage(null);
  $('#quant-engineer-run-status')?.classList.remove('good', 'pending'); $('#quant-engineer-run-status')?.classList.add('neutral');
  $('#quant-engineer-save').disabled = true; $('#quant-engineer-export').disabled = true;
  $('#quant-engineer-file-list').innerHTML = '<span class="agent-empty-state">尚未选择文件</span>'; $('#quant-engineer-history-selected').hidden = true;
  $('#quant-engineer-result-factors').innerHTML = '<div class="agent-empty-state">尚未生成结果。先输入资料并点击“开始分析”。</div>';
  $('#quant-engineer-result-strategy').innerHTML = '<div class="agent-empty-state">策略草案将在分析完成后生成。</div>';
  $('#quant-engineer-result-validation').innerHTML = '<div class="agent-empty-state">验证建议将在分析完成后生成。</div>';
  setText('#quant-engineer-result-summary', '输入资料后，因子候选和策略草案会显示在这里。');
  ['parse', 'factor', 'strategy', 'validate'].forEach((step, index) => setStepState(step, index === 0 ? 'ready' : ''));
  setText('#quant-engineer-input-status', '资料会自动保存到量化工程数据库，不会自动修改策略或下单。');
  window.dispatchEvent(new CustomEvent('quant-engineer:analysis-cleared'));
}

function exportResult() {
  if (!state.result) return;
  const blob = new Blob([JSON.stringify(state.result, null, 2)], { type: 'application/json;charset=utf-8' });
  const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = 'quant-engineer-blueprint.json'; link.click(); URL.revokeObjectURL(link.href);
}

function copyFactor(id) {
  const factor = state.result?.factors.find((item) => item.id === id);
  if (!factor) return;
  const text = `${factor.name}\n计算表达：${factor.formula}\n方向：${factor.direction}\n来源：${factor.source}`;
  const copyPromise = navigator.clipboard?.writeText(text);
  if (copyPromise) copyPromise.then(() => setText('#quant-engineer-input-status', `已复制 ${factor.id} 因子定义。`)).catch(() => setText('#quant-engineer-input-status', text));
  else setText('#quant-engineer-input-status', text);
}

function renderDetailRows(rows) {
  return rows.filter(([, value]) => value != null && value !== '').map(([label, value]) => `<div class="quant-engineer-detail-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(typeof value === 'object' ? JSON.stringify(value, null, 2) : value)}</strong></div>`).join('');
}

async function openDetail(kind, id) {
  try {
    const endpoint = kind === 'factor' ? 'factors' : kind === 'strategy' ? 'strategies' : 'documents';
    const item = await requestDatabase(`/${endpoint}/${encodeURIComponent(id)}`);
    const isFactor = kind === 'factor';
    const isDocument = kind === 'document';
    setText('#quant-engineer-detail-kind', isDocument ? 'Source Document' : isFactor ? 'Factor Detail' : 'Strategy Detail');
    setText('#quant-engineer-detail-title', item.name || item.definition?.name || '详细内容');
    const rows = isDocument
      ? [['文件名', item.name], ['文件类型', item.mimeType], ['文件大小', formatBytes(item.sizeBytes)], ['来源', item.sourceKind], ['SHA256', item.sha256], ['保存时间', item.createdAt], ['正文', item.contentText || '该文件暂无可预览文本，请点击“下载原文件”。']]
      : isFactor
        ? [['因子编号', item.factor_key], ['名称', item.name], ['计算公式', item.formula], ['方向', item.direction], ['来源', item.source], ['置信度', item.confidence], ['状态', item.status], ['执行状态', item.executable_status], ['协议版本', item.contract_version], ['所属分析', item.analysis_id], ['完整定义', item.definition]]
        : [['策略编号', item.strategy_key], ['名称', item.name], ['股票范围', item.universe], ['排序逻辑', item.ranking], ['调仓规则', item.rebalance], ['风险约束', item.risk_constraints], ['状态', item.status], ['执行状态', item.executable_status], ['协议版本', item.contract_version], ['所属分析', item.analysis_id], ['完整定义', item.definition]];
    const download = isDocument ? `<div class="quant-engineer-detail-download"><a class="button-lite" href="/quant-engineer-api/documents/${encodeURIComponent(item.id)}/download">下载原文件</a></div>` : '';
    $('#quant-engineer-detail-body').innerHTML = download + renderDetailRows(rows);
    $('#quant-engineer-detail-modal').hidden = false;
    $('#quant-engineer-detail-close')?.focus();
  } catch (error) {
    setText('#quant-engineer-input-status', `读取${kind === 'factor' ? '因子' : '策略'}详情失败：${error.message}`);
  }
}


function closeDetail() {
  const modal = $('#quant-engineer-detail-modal');
  if (modal) modal.hidden = true;
}

async function deleteLibraryRecord(kind, id, name) {
  if (!window.confirm(`确定删除${kind === 'factor' ? '因子' : '策略'}“${name}”吗？原始资料和分析记录不会删除。`)) return;
  try {
    await requestDatabase(`/${kind === 'factor' ? 'factors' : 'strategies'}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadDatabaseOverview();
    setText('#quant-engineer-input-status', `${kind === 'factor' ? '因子' : '策略'}已删除，资料和分析记录保留。`);
  } catch (error) { setText('#quant-engineer-input-status', `删除${kind === 'factor' ? '因子' : '策略'}失败：${error.message}`); }
}

async function deleteDocument(documentId) {
  if (!window.confirm('确定删除这份资料吗？已生成的因子和策略记录不会删除。')) return;
  try {
    await requestDatabase(`/documents/${encodeURIComponent(documentId)}`, { method: 'DELETE' });
    await loadDatabaseOverview();
    setSignal('storage', 'good', '资料已删除');
    setText('#quant-engineer-input-status', '资料已从资料库删除；因子和策略历史记录保留。');
  } catch (error) {
    setText('#quant-engineer-input-status', `删除资料失败：${error.message}`);
  }
}

function mount() {
  if (!$('#quant-engineer-view')) return;
  $('#quant-engineer-material')?.addEventListener('input', () => { updateCharCount(); scheduleMaterialAutosave(); });
  $$('[data-quant-page-tab]').forEach((button) => button.addEventListener('click', () => setQuantEngineerPageMode(button.dataset.quantPageTab)));
  setQuantEngineerPageMode('development');
  $$('[data-quant-input-tab]').forEach((button) => button.addEventListener('click', () => setInputTab(button.dataset.quantInputTab)));
  $('#quant-engineer-history-search')?.addEventListener('input', renderHistoryDocuments);
  $('#quant-engineer-history-refresh')?.addEventListener('click', loadHistoryDocuments);
  $('#quant-engineer-history-list')?.addEventListener('click', (event) => { const button = event.target.closest('[data-quant-history-id]'); if (button) selectHistoryDocument(button.dataset.quantHistoryId); });
  $$('[data-quant-result-tab]').forEach((button) => button.addEventListener('click', () => setResultTab(button.dataset.quantResultTab)));
  $('#quant-engineer-file')?.addEventListener('change', (event) => handleFiles(event.target.files));
  const dropzone = document.querySelector('.quant-engineer-dropzone');
  dropzone?.addEventListener('dragover', (event) => { event.preventDefault(); dropzone.classList.add('is-dragging'); });
  dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('is-dragging'));
  dropzone?.addEventListener('drop', (event) => { event.preventDefault(); dropzone.classList.remove('is-dragging'); handleFiles(event.dataTransfer?.files || []); });
  $('#quant-engineer-analyze')?.addEventListener('click', analyze);
  $('#quant-engineer-clear')?.addEventListener('click', clearAll);
  $('#quant-engineer-fill-example')?.addEventListener('click', () => { $('#quant-engineer-material').value = SAMPLE_MATERIAL; setInputTab('text'); updateCharCount(); setText('#quant-engineer-input-status', '已填入示例资料，可直接开始分析。'); });
  $('#quant-engineer-export')?.addEventListener('click', exportResult);
  $('#quant-engineer-save')?.addEventListener('click', () => { if (state.result) { localStorage.setItem('quant-engineer-draft', JSON.stringify(state.result)); setText('#quant-engineer-input-status', '草案已保存在本机浏览器。'); } });
  $('#quant-engineer-api-settings')?.addEventListener('click', () => { const note = $('#quant-engineer-api-note'); if (note) { note.hidden = !note.hidden; note.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } });
  $('#quant-engineer-result-factors')?.addEventListener('click', (event) => { const button = event.target.closest('[data-quant-copy-factor]'); if (button) copyFactor(button.dataset.quantCopyFactor); });
  $('#quant-engineer-database-refresh')?.addEventListener('click', loadDatabaseOverview);
  $('#quant-engineer-factor-library-search')?.addEventListener('input', renderFilteredLibraries);
  $('#quant-engineer-strategy-library-search')?.addEventListener('input', renderFilteredLibraries);
  $('#quant-engineer-db-document-list')?.addEventListener('click', (event) => { const deleteButton = event.target.closest('[data-quant-delete-document]'); if (deleteButton) { deleteDocument(deleteButton.dataset.quantDeleteDocument); return; } const openButton = event.target.closest('[data-quant-open-detail="document"]'); if (openButton) openDetail('document', openButton.dataset.detailId); });
  $('#quant-engineer-db-factor-list')?.addEventListener('click', (event) => { const deleteButton = event.target.closest('[data-quant-delete-factor]'); if (deleteButton) { deleteLibraryRecord('factor', deleteButton.dataset.quantDeleteFactor, deleteButton.getAttribute('aria-label')?.replace(/^删除/, '') || '该因子'); return; } const button = event.target.closest('[data-quant-open-detail="factor"]'); if (button) openDetail('factor', button.dataset.detailId); });
  $('#quant-engineer-db-strategy-list')?.addEventListener('click', (event) => { const deleteButton = event.target.closest('[data-quant-delete-strategy]'); if (deleteButton) { deleteLibraryRecord('strategy', deleteButton.dataset.quantDeleteStrategy, deleteButton.getAttribute('aria-label')?.replace(/^删除/, '') || '该策略'); return; } const button = event.target.closest('[data-quant-open-detail="strategy"]'); if (button) openDetail('strategy', button.dataset.detailId); });
  $('#quant-engineer-factor-library-grid')?.addEventListener('click', (event) => { const deleteButton = event.target.closest('[data-quant-delete-factor]'); if (deleteButton) { event.stopPropagation(); deleteLibraryRecord('factor', deleteButton.dataset.quantDeleteFactor, deleteButton.getAttribute('aria-label')?.replace(/^删除/, '') || '该因子'); return; } const card = event.target.closest('[data-quant-open-detail="factor"]'); if (card) openDetail('factor', card.dataset.detailId); });
  $('#quant-engineer-strategy-library-grid')?.addEventListener('click', (event) => { const deleteButton = event.target.closest('[data-quant-delete-strategy]'); if (deleteButton) { event.stopPropagation(); deleteLibraryRecord('strategy', deleteButton.dataset.quantDeleteStrategy, deleteButton.getAttribute('aria-label')?.replace(/^删除/, '') || '该策略'); return; } const card = event.target.closest('[data-quant-open-detail="strategy"]'); if (card) openDetail('strategy', card.dataset.detailId); });
  $('#quant-engineer-factor-library-grid')?.addEventListener('keydown', (event) => { if ((event.key === 'Enter' || event.key === ' ') && event.target.closest('[data-quant-open-detail="factor"]')) { event.preventDefault(); openDetail('factor', event.target.closest('[data-quant-open-detail="factor"]').dataset.detailId); } });
  $('#quant-engineer-strategy-library-grid')?.addEventListener('keydown', (event) => { if ((event.key === 'Enter' || event.key === ' ') && event.target.closest('[data-quant-open-detail="strategy"]')) { event.preventDefault(); openDetail('strategy', event.target.closest('[data-quant-open-detail="strategy"]').dataset.detailId); } });
  $$('[data-quant-close-detail]').forEach((button) => button.addEventListener('click', closeDetail));
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeDetail(); });
  const usingExternalApi = Boolean(window.QUANT_ENGINEER_API && typeof window.QUANT_ENGINEER_API.analyze === 'function');
  if (usingExternalApi) {
    state.serverApiConfigured = true;
    setSignal('api', 'good', '已接入 API');
    setSignal('engine', 'good', '外部 API 模式');
  } else {
    setSignal('api', 'connecting', '读取 API 状态');
    setSignal('engine', 'connecting', '检查生成服务');
  }
  setSignal('storage', 'waiting', '等待资料');
  updateCharCount();
  loadEngineStatus();
  loadDatabaseOverview();
  loadHistoryDocuments();
}

mount();
