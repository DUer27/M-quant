import { notifyStrategyPoolUpdated, STRATEGY_POOL_UPDATED } from './strategy-pool-events.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
let products = [], issues = [], activeProductId = null;
let currentProductIds = [], generating = false, resultReceived = false, resultError = '';
const publishing = new Set(), failures = new Map();
const isCompleteProduct = product => product.definition?.kind === 'assembled_strategy' && product.definition.assembly?.status === 'completed';

function renderResultAction() {
  const button = document.querySelector('#quant-engineer-add-to-pool');
  const status = document.querySelector('#quant-engineer-pool-status');
  if (!button || !status) return;
  const current = products.filter(product => currentProductIds.includes(product.id) && isCompleteProduct(product));
  const busy = current.some(product => publishing.has(product.id));
  button.disabled = generating || busy || !current.length;
  button.textContent = busy ? '正在加入…' : current.length === 1 && current[0].poolEntry ? '前往回测池' : current.length > 1 ? '选择策略加入回测池' : '加入回测池';
  const failure = current.map(product => failures.get(product.id)).find(Boolean);
  status.textContent = generating ? '正在识别资料并生成因子、骨架和组合策略…'
    : resultError || failure || (current.length
      ? current.every(product => product.poolEntry) ? '本次完整策略已加入回测池，可前往检查执行适配与数据状态。' : `本次已保存 ${current.length} 个完整策略。${current.length > 1 ? '请选择要加入回测池的策略。' : '可查看生成代码后加入回测池。'}`
      : resultReceived ? `本次尚未保存完整组合策略，暂不能加入回测池。${issues[0]?.message || '请先完成因子与骨架整合及策略代码生成。'}`
      : '识别文件 → 生成因子与策略骨架 → 整合并保存完整策略 → 加入回测池。');
  button.title = status.textContent;
}

function openPool(strategyId) {
  document.querySelector('#quant-engineer-detail-modal').hidden = true;
  document.querySelector('[data-view-target="data-backtest"]')?.click();
  window.dispatchEvent(new CustomEvent('platform:select-backtest-strategy', { detail: { strategyId } }));
}

function showProducts() {
  document.querySelector('[data-quant-result-tab="products"]')?.click();
  document.querySelector('#quant-engineer-result-products')?.scrollIntoView({ block: 'nearest' });
}

async function request(path, options = {}) {
  const response = await fetch('/quant-engineer-api' + path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || `请求失败（${response.status}）`);
  return data;
}

function actions(product) {
  if (product.poolEntry) return `<span class="tag good">成品已入池</span><button type="button" data-product-open-pool="${esc(product.poolEntry.id)}">前往回测策略池</button>`;
  return `<button type="button" class="primary" data-product-publish="${esc(product.id)}" ${publishing.has(product.id) ? 'disabled' : ''}>${publishing.has(product.id) ? '正在加入…' : '加入回测池'}</button><span role="status" data-product-status="${esc(product.id)}">${esc(failures.get(product.id) || '加入此完整策略；执行适配与历史数据通过检查后才能回测')}</span>`;
}

function renderDatabasePool() {
  const target = document.querySelector('#quant-engineer-complete-strategy-library');
  const count = document.querySelector('#quant-engineer-complete-pool-count');
  if (!target) return;
  const complete = products.filter(isCompleteProduct);
  if (count) count.textContent = `${complete.length} 个完整策略`;
  target.innerHTML = complete.length ? complete.map(product => {
    const definition = product.definition || {}, assembly = definition.assembly || {};
    const bindings = Array.isArray(assembly.factor_bindings) ? assembly.factor_bindings : [];
    return `<article class="quant-engineer-strategy-card" data-product-card="${esc(product.id)}"><div class="quant-engineer-card-head"><span class="tag good">完整策略</span><span class="quant-engineer-draft-state">${esc(product.status || 'completed')}</span></div><h3>${esc(product.name)}</h3><p><strong>组合方法：</strong>${esc(assembly.combination_method || '未定义')}</p><p><strong>因子组合：</strong>${esc(bindings.map(binding => `${binding.factor_id} × ${binding.weight}`).join(' ＋ ') || '未定义')}</p><p><strong>策略状态：</strong>已自动完成因子组合、骨架装配和代码校验；尚未代表回测通过。</p><div class="quant-engineer-strategy-actions"><button type="button" data-product-detail="${esc(product.id)}">查看完整策略</button><button type="button" data-product-code="${esc(product.id)}">查看代码</button><button type="button" data-product-download-code="${esc(product.id)}">下载策略代码</button>${actions(product)}</div></article>`;
  }).join('') : '<div class="agent-empty-state">暂无完整策略，等待模型自动组合。</div>';
}

function render() {
  renderResultAction();
  renderDatabasePool();
  const completedProducts = products.filter(isCompleteProduct);
  const legacyCount = products.length - completedProducts.length;
  const badge = document.querySelector('#quant-engineer-product-badge');
  if (badge) badge.textContent = String(completedProducts.length);
  const target = document.querySelector('#quant-engineer-products');
  if (!target) return;
  target.innerHTML = (legacyCount ? `<p class="quant-engineer-result-summary">另有 ${legacyCount} 条历史骨架记录，请在策略库管理。</p>` : '') + (issues.length ? `<div class="agent-empty-state">${issues.map(issue => `<p>${esc(issue.productKey || '组合结果')}：${esc(issue.message)}</p>`).join('')}</div>` : '') + (completedProducts.length ? `<div class="quant-engineer-strategy-library-grid">${completedProducts.map(product => {
    const assembly = product.definition.assembly;
    return `<article class="quant-engineer-strategy-card" data-product-card="${esc(product.id)}"><div class="quant-engineer-card-head"><span class="tag good">组合已完成</span></div><h3>${esc(product.name)}</h3><p>骨架：${esc(assembly.skeleton.id)} · ${esc(assembly.skeleton.version)}</p><p>组合：${assembly.factor_bindings.map(binding => `${esc(binding.factor_id)} × ${esc(binding.weight)}`).join(' ＋ ')}</p><p>成品版本：${esc(product.version)}</p><div class="quant-engineer-strategy-actions"><button type="button" data-product-code="${esc(product.id)}">查看生成代码</button><button type="button" data-product-detail="${esc(product.id)}">查看完整定义</button></div><div class="quant-engineer-strategy-actions">${actions(product)}</div></article>`;
  }).join('')}</div>` : '<div class="agent-empty-state">等待工程师完成“因子组合 → 装入策略骨架 → 生成新策略”。单独因子和策略骨架不会进入回测策略池。</div>');
}

async function refresh() {
  try { products = await request('/strategy-products'); render(); }
  catch (error) { const target = document.querySelector('#quant-engineer-products'); if (target) target.textContent = `组合成品读取失败：${error.message}`; }
}

function renderProductComposition(product) {
  const definition = product.definition || {};
  const assembly = definition.assembly || {};
  const factors = Array.isArray(definition.factors) ? definition.factors : [];
  const bindings = Array.isArray(assembly.factor_bindings) ? assembly.factor_bindings : [];
  const byId = new Map(factors.map(factor => [factor.id, factor]));
  const rows = bindings.map(binding => {
    const factor = byId.get(binding.factor_id) || {};
    return `<tr><td>${esc(binding.factor_id)}</td><td>${esc(factor.name || '未找到因子')}</td><td>${esc(binding.weight)}</td><td>${esc(binding.role || '组合输入')}</td><td>${esc(factor.formula || factor.expression || '未提供公式')}</td></tr>`;
  }).join('');
  return `<div class="quant-engineer-composition-detail"><div class="quant-engineer-detail-row"><span>组合方法</span><strong>${esc(assembly.combination_method || '未定义')}</strong></div><div class="quant-engineer-detail-row"><span>策略骨架</span><strong>${esc(assembly.skeleton?.id || '未定义')} · ${esc(assembly.skeleton?.version || '')}</strong></div><h3>策略使用的因子</h3><div class="quant-engineer-composition-table-wrap"><table class="quant-engineer-composition-table"><thead><tr><th>因子ID</th><th>因子名称</th><th>权重</th><th>角色</th><th>计算公式</th></tr></thead><tbody>${rows || '<tr><td colspan="5">没有保存因子组合，不能视为完整策略。</td></tr>'}</tbody></table></div><div class="quant-engineer-detail-row"><span>排序逻辑</span><strong>${esc(definition.ranking || '未定义')}</strong></div><div class="quant-engineer-detail-row"><span>入场规则</span><strong>${esc(definition.entry_rule || '未定义')}</strong></div><div class="quant-engineer-detail-row"><span>退出规则</span><strong>${esc(definition.exit_rule || '未定义')}</strong></div></div>`;
}

async function openProduct(productId, showCode = false) {
  try {
    const product = await request('/strategy-products/' + encodeURIComponent(productId));
    activeProductId = productId;
    document.querySelector('[data-view-target="quant-engineer"]')?.click();
    document.querySelector('#quant-engineer-detail-kind').textContent = 'Assembled Strategy';
    document.querySelector('#quant-engineer-detail-title').textContent = product.name;
    document.querySelector('#quant-engineer-detail-body').innerHTML = showCode
      ? `<p>生成器返回并保存的代码；尚未证明可在当前回测引擎执行，也未产生回测绩效。</p><pre class="quant-engineer-code"><code>${esc(product.definition.implementation.code)}</code></pre><div class="quant-engineer-strategy-actions"><button type="button" data-product-download-code="${esc(product.id)}">下载生成代码</button>${actions(product)}</div>`
      : `${renderProductComposition(product)}<details><summary>查看完整 JSON 定义</summary><pre class="quant-engineer-code"><code>${esc(JSON.stringify(product.definition, null, 2))}</code></pre></details><div class="quant-engineer-strategy-actions">${actions(product)}</div>`;
    document.querySelector('#quant-engineer-detail-modal').hidden = false;
    document.querySelector('#quant-engineer-detail-close')?.focus();
  } catch (error) { document.querySelector('#quant-engineer-input-status').textContent = error.message; }
}

async function downloadCode(productId) {
  try {
    const product = await request('/strategy-products/' + encodeURIComponent(productId));
    const language = product.definition.implementation.language;
    const extension = language === 'python' ? 'py' : ['javascript', 'js'].includes(language) ? 'js' : 'txt';
    const url = URL.createObjectURL(new Blob([product.definition.implementation.code], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url; link.download = `${product.name.replace(/[^\w\u4e00-\u9fff.-]+/g, '_').slice(0, 96)}.${extension}`;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { document.querySelector('#quant-engineer-input-status').textContent = `代码下载失败：${error.message}`; }
}

async function publish(productId) {
  if (publishing.has(productId)) return;
  publishing.add(productId); failures.delete(productId); render();
  document.querySelectorAll('#quant-engineer-detail-body [data-product-publish]').forEach(button => { button.disabled = true; });
  try {
    const result = await request(`/strategy-products/${encodeURIComponent(productId)}/publish`, { method: 'POST', body: JSON.stringify({ confirmed: true }) });
    const product = products.find(item => item.id === productId);
    if (product) product.poolEntry = result.poolEntry;
    notifyStrategyPoolUpdated({ strategyId: result.strategy.id, sourceProductId: productId });
    document.querySelector('#quant-engineer-input-status').textContent = `组合成品“${result.strategy.name}”已加入回测策略池。`;
    if (activeProductId === productId && !document.querySelector('#quant-engineer-detail-modal').hidden && document.querySelector('#quant-engineer-detail-body [data-product-publish]')?.dataset.productPublish === productId) await openProduct(productId);
  } catch (error) { failures.set(productId, `入池失败：${error.message}，可重试`); }
  finally {
    publishing.delete(productId); render();
    document.querySelectorAll('#quant-engineer-detail-body [data-product-publish]').forEach(button => { button.disabled = false; });
  }
}

if (document.querySelector('#quant-engineer-view')) {
  document.addEventListener('click', event => {
    if (event.target.closest('#quant-engineer-add-to-pool')) {
      const current = products.filter(product => currentProductIds.includes(product.id) && isCompleteProduct(product));
      if (generating || !current.length) return;
      if (current.length === 1 && current[0].poolEntry) { openPool(current[0].poolEntry.id); return; }
      showProducts();
      if (current.length === 1) publish(current[0].id);
      else document.querySelector(`[data-product-card="${CSS.escape(current.find(product => !product.poolEntry)?.id || current[0].id)}"] button`)?.focus();
      return;
    }
    if (event.target.closest('[data-product-refresh]')) { refresh(); return; }
    const publishButton = event.target.closest('[data-product-publish]');
    if (publishButton) { publish(publishButton.dataset.productPublish); return; }
    const code = event.target.closest('[data-product-code]');
    if (code) { openProduct(code.dataset.productCode, true); return; }
    const download = event.target.closest('[data-product-download-code]');
    if (download) { downloadCode(download.dataset.productDownloadCode); return; }
    const detail = event.target.closest('[data-product-detail], [data-quant-open-product]');
    if (detail) { openProduct(detail.dataset.productDetail || detail.dataset.quantOpenProduct); return; }
    const pool = event.target.closest('[data-product-open-pool]');
    if (pool) openPool(pool.dataset.productOpenPool);
  });
  window.addEventListener('quant-engineer:analysis-started', () => { generating = true; currentProductIds = []; issues = []; resultError = ''; resultReceived = false; renderResultAction(); });
  window.addEventListener('quant-engineer:analysis-finished', () => { generating = false; renderResultAction(); });
  window.addEventListener('quant-engineer:analysis-cleared', () => { generating = false; currentProductIds = []; issues = []; resultError = ''; resultReceived = false; render(); });
  window.addEventListener('quant-engineer:analysis-saved', async event => {
    resultReceived = true;
    try {
      const analysis = await request('/analyses/' + encodeURIComponent(event.detail.analysisId));
      issues = analysis.productIssues || [];
      currentProductIds = (analysis.strategyProducts || []).map(product => product.id);
      resultError = '';
    } catch (error) { currentProductIds = []; issues = []; resultError = `本次完整策略读取失败：${error.message}`; }
    await refresh();
  });
  window.addEventListener(STRATEGY_POOL_UPDATED, refresh);
  window.addEventListener('platform:viewchange', event => { if (event.detail?.view === 'quant-engineer') refresh(); });
  refresh();
}
