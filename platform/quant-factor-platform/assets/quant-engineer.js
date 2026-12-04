import './quant-engineer-product-pool.js';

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
  if (!response.ok) { const error = new Error(data.error || `数据库请求失败（${response.status}）`); error.status = response.status; throw error; }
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
  return `<article class="quant-engineer-strategy-card" data-quant-open-detail="strategy" data-detail-id="${escapeHtml(item.id)}" tabindex="0" role="button" aria-label="查看策略${escapeHtml(item.name)}详情"><button type="button" class="quant-engineer-library-delete" data-quant-delete-strategy="${escapeHtml(item.id)}" aria-label="删除策略${escapeHtml(item.name)}" title="删除策略">×</button><div class="quant-engineer-card-head"><span class="tag neutral">策略草案</span><span class="quant-engineer-draft-state">${escapeHtml(item.executable_status === 'ready' ? '可执行' : '待补齐')}</span></div><h3>${escapeHtml(item.name)}</h3><dl><div><dt>股票范围</dt><dd>${escapeHtml(item.universe || '待确定股票范围')}</dd></div><div><dt>排序逻辑</dt><dd><code>${escapeHtml(item.ranking || '待补充排序逻辑')}</code></dd></div><div><dt>调仓规则</dt><dd>${escapeHtml(item.rebalance || '日频')}</dd></div><div><dt>风险约束</dt><dd>${escapeHtml(item.risk_constraints || '暂不约束')}</dd></div></dl><div class="quant-engineer-strategy-actions"><button type="button" class="button-lite" data-quant-publish-strategy="${escapeHtml(item.id)}">加入回测策略池</button>${item.implementation_path ? `<a class="inline-link" href="/quant-engineer-api/strategies/${encodeURIComponent(item.id)}/code">下载策略代码</a>` : ''}<span>加入后可在数据回测策略池查看，仍需数据准入和回测验证</span></div></article>`;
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
  try {
    const status = await requestDatabase('/status');
    state.serverApiConfigured = Boolean(status.configured);
    const waitingText = status.reason === 'missing_base_url' ? '等待 API 地址' : '等待接入';
    setSignal('api', state.serverApiConfigured ? 'good' : 'waiting', state.serverApiConfigured ? `${status.provider || '外部'} API 已配置` : `${waitingText} · ${status.model || '6.1-sol'}`);
    setSignal('engine', state.serverApiConfigured ? 'good' : 'local', state.serverApiConfigured ? `API 模式 · ${status.model || '已配置'}` : `本地演示 · 目标 ${status.model || '6.1-sol'}`);
  } catch (error) {
    state.serverApiConfigured = false;
    setSignal('api', 'error', 'API 状态未知');
    setText('#quant-engineer-mode-detail', `API 状态读取失败：${error.message}`);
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

function buildDemoResult(text) {
  const length = text.length;
  const words = text.split(/\s+/).filter(Boolean).length;
  const hasFinancial = /收入|营收|毛利|现金流|应收|库存|利润|财报|盈利/.test(text);
  const goal = $('#quant-engineer-goal')?.value || 'factor_then_strategy';
  const horizon = $('#quant-engineer-horizon')?.value || '月频';
  const market = QUANT_ENGINEER_MARKET;
  const factors = [
    { name: '盈利质量改善', formula: '经营现金流 / 净利润 + 毛利率变化', direction: '正向', source: hasFinancial ? '经营现金流、净利润、毛利率' : '盈利与现金流相关描述', confidence: '0.86' },
    { name: '库存周转改善', formula: '−Δ(渠道库存周转天数)', direction: '正向', source: '库存、促销与需求线索', confidence: '0.78' },
    { name: '回款压力', formula: 'Δ应收账款增速 − Δ收入增速', direction: '负向', source: '应收账款与收入增速', confidence: '0.81' },
  ].map((factor, index) => ({ ...factor, id: `QE_${String(index + 1).padStart(2, '0')}` }));
  return {
    meta: { chars: length, words, sourceCount: Math.max(1, state.materials.length || 1), market, universe: QUANT_ENGINEER_UNIVERSE, goal, horizon },
    insights: [
      '文本包含可量化的基本面变量，适合转成低频截面因子。',
      '研究逻辑同时关注盈利质量和经营风险，建议保留方向相反的风险因子。',
      `建议先以${horizon}频率验证，避免把叙事判断直接当成交易信号。`,
    ],
    factors,
    strategy: {
      name: '盈利质量 × 库存改善策略草案',
      universe: `${market} · ${QUANT_ENGINEER_UNIVERSE}`,
      ranking: '综合得分 = 盈利质量改善 + 库存周转改善 − 回款压力',
      rebalance: `${horizon}调仓，保留综合得分前 20%`,
      risk: '单票权重上限 5%，行业权重偏离控制在基准 ±10%，重大风险事件触发剔除。',
    },
    validation: [
      '补齐财报发布日期、可得时点和停牌/涨跌停处理，避免未来函数。',
      '至少做 3 年滚动样本，并按行业和市值分层检查因子稳定性。',
      '分别比较单因子 RankIC、分组收益和组合换手，再决定是否进入策略回测。',
      '验证应收账款与库存字段的口径、频率和数据源一致性。',
    ],
  };
}

function renderResult(result) {
  state.result = result;
  const { factors, strategy, validation, insights, meta } = result;
  const strategies = Array.isArray(result.strategies) && result.strategies.length ? result.strategies : [strategy];
  setText('#quant-engineer-source-count', String(meta.sourceCount));
  setText('#quant-engineer-insight-count', String(insights.length));
  setText('#quant-engineer-factor-count', String(factors.length));
  setText('#quant-engineer-strategy-count', String(strategies.length));
  setText('#quant-engineer-factor-badge', String(factors.length));
  setText('#quant-engineer-result-summary', `已从 ${meta.chars} 个字符中提炼 ${insights.length} 条研究要点，生成 ${factors.length} 个候选因子和 ${strategies.length} 个策略草案；执行状态：${result.execution_readiness?.strategy_status === 'ready' ? '可进入回测预检' : '待补齐执行字段'}。`);
  setText('#quant-engineer-run-status', '分析完成');
  $('#quant-engineer-run-status')?.classList.remove('neutral', 'pending');
  $('#quant-engineer-run-status')?.classList.add('good');
  $('#quant-engineer-save').disabled = false;
  $('#quant-engineer-export').disabled = false;

  $('#quant-engineer-result-factors').innerHTML = `<div class="quant-engineer-insight-strip"><strong>识别要点</strong>${insights.map((item) => `<span>${escapeHtml(item)}</span>`).join('')}</div><div class="quant-engineer-factor-grid">${factors.map((factor) => `<article class="quant-engineer-factor-card ${factor.duplicate ? 'is-duplicate' : ''}"><div class="quant-engineer-card-head"><span class="quant-engineer-factor-id">${escapeHtml(factor.id)}</span><span class="tag ${factor.duplicate ? 'duplicate' : factor.executable_status === 'ready' ? 'good' : 'pending'}">${escapeHtml(factor.duplicate ? '重复因子' : factor.executable_status === 'ready' ? '可执行' : '待补齐')}</span></div><h3>${escapeHtml(factor.name)}</h3><p><strong>计算表达：</strong>${escapeHtml(factor.formula)}</p><p><strong>方向：</strong>${escapeHtml(factor.direction)}　<strong>来源：</strong>${escapeHtml(factor.source)}</p><div class="quant-engineer-card-footer"><span>${escapeHtml(factor.executable_status === 'ready' ? '已具备执行定义，仍需回测验证' : '缺少执行字段')}</span><button type="button" data-quant-copy-factor="${escapeHtml(factor.id)}">复制因子定义</button></div></article>`).join('')}</div>`;
  $('#quant-engineer-result-strategy').innerHTML = `<div class="quant-engineer-strategy-library-grid quant-engineer-result-strategy-grid">${strategies.map((item) => `<article class="quant-engineer-strategy-card"><div class="quant-engineer-card-head"><span class="tag ${item.executable_status === 'ready' ? 'good' : 'neutral'}">${escapeHtml(item.executable_status === 'ready' ? '可执行草案' : '待补齐执行定义')}</span><span class="quant-engineer-draft-state">${escapeHtml(item.id || 'strategy')}</span></div><h3>${escapeHtml(item.name)}</h3><dl><div><dt>股票范围</dt><dd>${escapeHtml(item.universe || '')}</dd></div><div><dt>排序逻辑</dt><dd><code>${escapeHtml(item.ranking || '')}</code></dd></div><div><dt>调仓规则</dt><dd>${escapeHtml(item.rebalance || '')}</dd></div><div><dt>风险约束</dt><dd>${escapeHtml(item.risk || '')}</dd></div></dl><div class="quant-engineer-strategy-actions"><span>策略骨架用于装配；组合后的新策略请在下方成品区确认入池。</span><span>${escapeHtml(item.executable_status === 'ready' ? '可进入回测预检' : '需补齐执行字段')}</span></div></article>`).join('')}</div>`;
  $('#quant-engineer-result-validation').innerHTML = `<div class="quant-engineer-validation-list">${validation.map((item, index) => `<article><span>${index + 1}</span><div><strong>${index < 2 ? '数据与口径' : '验证路径'}</strong><p>${escapeHtml(item)}</p></div></article>`).join('')}</div>`;
  setStepState('parse', 'done'); setStepState('factor', 'done'); setStepState('strategy', 'done'); setStepState('validate', 'done');
}

async function persistResult(result, payload, text) {
  const documentIds = await persistMaterials(text);
  const saved = result.duplicate ? null : await persistAnalysis(result, payload, documentIds);
  if (saved) window.dispatchEvent(new CustomEvent('quant-engineer:analysis-saved', { detail: { analysisId: saved.id } }));
  await loadDatabaseOverview();
  return documentIds;
}

async function runServerAnalysisJob(payload) {
  const started = await requestDatabase('/analyze/start', { method: 'POST', body: JSON.stringify(payload) });
  const jobId = started.jobId;
  if (!jobId) throw new Error('后台分析任务未创建');
  setText('#quant-engineer-run-status', '后台分析已启动');
  setText('#quant-engineer-input-status', '服务器后台正在持续分析；页面可以保持打开，也可以稍后回来查看结果。');
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const job = await requestDatabase(`/analyze/jobs/${encodeURIComponent(jobId)}`);
    if (job.status === 'queued' || job.status === 'running') {
      setText('#quant-engineer-run-status', job.status === 'queued' ? '后台任务排队中' : '后台模型分析中');
      continue;
    }
    if (job.status === 'completed') return job.result;
    throw new Error(job.error || '后台分析任务失败');
  }
}

async function analyze() {
  await state.fileReadPromise;
  if (state.materials.length && !state.materials.some((item) => item.text)) await persistMaterials('');
  const text = sourceText();
  if (!text) {
    setText('#quant-engineer-input-status', '请先粘贴资料或选择文件。');
    $('#quant-engineer-material')?.focus();
    return;
  }
  const payload = {
    material: text,
    files: state.materials.map(({ name, type, size }) => ({ name, type, size })),
    options: { goal: $('#quant-engineer-goal')?.value, market: QUANT_ENGINEER_MARKET, universe: QUANT_ENGINEER_UNIVERSE, horizon: $('#quant-engineer-horizon')?.value, risk: 'unconstrained' },
    constraints: QUANT_ENGINEER_CONSTRAINTS,
  };
  let serverDocumentIds = [];
  if (state.serverApiConfigured) {
    serverDocumentIds = await persistMaterials(text);
    payload.documentIds = serverDocumentIds;
  }
  setRunning(true);
  const usingExternalApi = Boolean(window.QUANT_ENGINEER_API && typeof window.QUANT_ENGINEER_API.analyze === 'function');
  const usingServerApi = !usingExternalApi && state.serverApiConfigured;
  setSignal('engine', usingExternalApi || usingServerApi ? 'good' : 'local', usingExternalApi || usingServerApi ? '外部 API 分析中' : '本地演示分析中');
  ['parse', 'factor', 'strategy', 'validate'].forEach((step) => setStepState(step, 'ready'));
  try {
    let result;
    if (usingExternalApi) {
      result = await window.QUANT_ENGINEER_API.analyze(payload);
    } else if (usingServerApi) {
      result = await runServerAnalysisJob(payload);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 420));
      result = buildDemoResult(text);
    }
    renderResult(result);
    setSignal('engine', usingExternalApi || usingServerApi ? 'good' : 'local', usingExternalApi || usingServerApi ? 'API 分析完成' : '本地演示完成');
    try {
      const documentIds = usingServerApi ? serverDocumentIds : await persistResult(result, payload, text);
      if (usingServerApi) await loadDatabaseOverview();
      if (result.duplicate) {
        setSignal('storage', 'watch', `已保存 ${documentIds.length} 份资料，结果未重复写入`);
        setText('#quant-engineer-input-status', `因子和策略已生成；本次结果与历史分析相同，已展示并保存资料，但未重复写入分析记录。关联 ${documentIds.length} 份资料。`);
      } else {
        setSignal('storage', 'good', `已保存 ${documentIds.length} 份资料`);
        setText('#quant-engineer-input-status', `分析结果已保存到数据库，关联 ${documentIds.length} 份资料。`);
      }
    } catch (storageError) {
      setSignal('storage', 'error', '保存失败');
      setText('#quant-engineer-input-status', `分析完成，但数据库保存失败：${storageError.message}`);
    }
  } catch (error) {
    if (error.status === 409) {
      setSignal('engine', 'error', '重复结果未保存');
      setText('#quant-engineer-run-status', '重复分析已阻止');
      setText('#quant-engineer-input-status', '本次结果与历史分析完全相同，未重复写入数据库。请调整分析目标或重新选择资料范围。');
      $('#quant-engineer-run-status')?.classList.add('watch');
    } else if (usingExternalApi || usingServerApi) {
      const fallback = buildDemoResult(text);
      renderResult(fallback);
      setSignal('engine', 'local', '本地兜底模式');
      setSignal('api', 'error', 'API 不可用，已兜底');
      try {
        const documentIds = await persistResult(fallback, payload, text);
        setSignal('storage', 'good', `已保存 ${documentIds.length} 份资料`);
        setText('#quant-engineer-input-status', `API 调用失败，已使用本地兜底结果；资料和结果已保存。原因：${error.message}`);
      } catch (storageError) {
        setSignal('storage', 'error', '保存失败');
        setText('#quant-engineer-input-status', `API 调用失败且数据库保存失败：${storageError.message}`);
      }
    } else {
      setSignal('engine', 'error', '分析失败');
      setText('#quant-engineer-run-status', '分析失败');
      setText('#quant-engineer-input-status', `接口暂不可用：${error.message}`);
      $('#quant-engineer-run-status')?.classList.add('watch');
    }
  } finally {
    state.analyzing = false;
    setRunning(false);
    if (state.result) {
      setText('#quant-engineer-run-status', '分析完成');
      $('#quant-engineer-run-status')?.classList.remove('neutral', 'pending');
      $('#quant-engineer-run-status')?.classList.add('good');
    }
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
  $('#quant-engineer-run-status')?.classList.remove('good', 'pending'); $('#quant-engineer-run-status')?.classList.add('neutral');
  $('#quant-engineer-save').disabled = true; $('#quant-engineer-export').disabled = true;
  $('#quant-engineer-file-list').innerHTML = '<span class="agent-empty-state">尚未选择文件</span>'; $('#quant-engineer-history-selected').hidden = true;
  $('#quant-engineer-result-factors').innerHTML = '<div class="agent-empty-state">尚未生成结果。先输入资料并点击“开始分析”。</div>';
  $('#quant-engineer-result-strategy').innerHTML = '<div class="agent-empty-state">策略草案将在分析完成后生成。</div>';
  $('#quant-engineer-result-validation').innerHTML = '<div class="agent-empty-state">验证建议将在分析完成后生成。</div>';
  setText('#quant-engineer-result-summary', '输入资料后，因子候选和策略草案会显示在这里。');
  ['parse', 'factor', 'strategy', 'validate'].forEach((step, index) => setStepState(step, index === 0 ? 'ready' : ''));
  setText('#quant-engineer-input-status', '资料会自动保存到量化工程数据库，不会自动修改策略或下单。');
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

async function publishStrategy(strategyId) {
  try {
    const result = await requestDatabase(`/strategies/${encodeURIComponent(strategyId)}/publish`, { method: 'POST', body: JSON.stringify({ confirmed: true }) });
    setSignal('storage', 'good', '策略池已更新');
    setText('#quant-engineer-input-status', `策略“${result.strategy?.name || '生成策略'}”已加入回测策略池。`);
    await loadDatabaseOverview();
    window.dispatchEvent(new CustomEvent('strategy-pool-updated', { detail: { strategyId: result.strategy?.id } }));
  } catch (error) {
    setSignal('storage', 'error', '策略池更新失败');
    setText('#quant-engineer-input-status', `加入回测策略池失败：${error.message}`);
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
  $('#quant-engineer-strategy-library-grid')?.addEventListener('click', (event) => { const publishButton = event.target.closest('[data-quant-publish-strategy]'); if (publishButton) { event.stopPropagation(); publishStrategy(publishButton.dataset.quantPublishStrategy); return; } const deleteButton = event.target.closest('[data-quant-delete-strategy]'); if (deleteButton) { event.stopPropagation(); deleteLibraryRecord('strategy', deleteButton.dataset.quantDeleteStrategy, deleteButton.getAttribute('aria-label')?.replace(/^删除/, '') || '该策略'); return; } const card = event.target.closest('[data-quant-open-detail="strategy"]'); if (card) openDetail('strategy', card.dataset.detailId); });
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
    setSignal('engine', 'local', '本地演示模式');
  }
  setSignal('storage', 'waiting', '等待资料');
  updateCharCount();
  loadEngineStatus();
  loadDatabaseOverview();
  loadHistoryDocuments();
}

mount();
