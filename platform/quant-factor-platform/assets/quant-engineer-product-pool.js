import { notifyStrategyPoolUpdated, STRATEGY_POOL_UPDATED } from './strategy-pool-events.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
let products = [], issues = [], activeProductId = null;
const publishing = new Set(), failures = new Map();

async function request(path, options = {}) {
  const response = await fetch('/quant-engineer-api' + path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || `请求失败（${response.status}）`);
  return data;
}

function actions(product) {
  if (product.poolEntry) return `<span class="tag good">成品已入池</span><button type="button" data-product-open-pool="${esc(product.poolEntry.id)}">前往回测策略池</button>`;
  return `<button type="button" class="primary" data-product-publish="${esc(product.id)}" ${publishing.has(product.id) ? 'disabled' : ''}>${publishing.has(product.id) ? '正在加入…' : '确认将组合成品加入策略池'}</button><span role="status" data-product-status="${esc(product.id)}">${esc(failures.get(product.id) || '只发布此组合成品，骨架仍留在工程师工作区')}</span>`;
}

function render() {
  const target = document.querySelector('#quant-engineer-products');
  if (!target) return;
  target.innerHTML = (issues.length ? `<div class="agent-empty-state">${issues.map(issue => `<p>${esc(issue.productKey || '组合结果')}：${esc(issue.message)}</p>`).join('')}</div>` : '') + (products.length ? `<div class="quant-engineer-strategy-library-grid">${products.map(product => {
    const assembly = product.definition.assembly;
    return `<article class="quant-engineer-strategy-card" data-product-card="${esc(product.id)}"><div class="quant-engineer-card-head"><span class="tag good">组合已完成</span></div><h3>${esc(product.name)}</h3><p>骨架：${esc(assembly.skeleton.id)} · ${esc(assembly.skeleton.version)}</p><p>组合：${assembly.factor_bindings.map(binding => `${esc(binding.factor_id)} × ${esc(binding.weight)}`).join(' ＋ ')}</p><p>成品版本：${esc(product.version)}</p><button type="button" class="button-lite" data-product-detail="${esc(product.id)}">查看组合成品定义</button><div class="quant-engineer-strategy-actions">${actions(product)}</div></article>`;
  }).join('')}</div>` : '<div class="agent-empty-state">等待工程师完成“因子组合 → 装入策略骨架 → 生成新策略”。单独因子和策略骨架不会进入回测策略池。</div>');
}

async function refresh() {
  try { products = await request('/strategy-products'); render(); }
  catch (error) { const target = document.querySelector('#quant-engineer-products'); if (target) target.textContent = `组合成品读取失败：${error.message}`; }
}

async function openProduct(productId) {
  try {
    const product = await request('/strategy-products/' + encodeURIComponent(productId));
    activeProductId = productId;
    document.querySelector('[data-view-target="quant-engineer"]')?.click();
    document.querySelector('#quant-engineer-detail-kind').textContent = 'Assembled Strategy';
    document.querySelector('#quant-engineer-detail-title').textContent = product.name;
    document.querySelector('#quant-engineer-detail-body').innerHTML = `<div class="quant-engineer-detail-row"><span>完整组合成品</span><strong>${esc(JSON.stringify(product.definition, null, 2))}</strong></div><div class="quant-engineer-strategy-actions">${actions(product)}</div>`;
    document.querySelector('#quant-engineer-detail-modal').hidden = false;
    document.querySelector('#quant-engineer-detail-close')?.focus();
  } catch (error) { document.querySelector('#quant-engineer-input-status').textContent = error.message; }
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
  const panel = document.createElement('section');
  panel.id = 'quant-engineer-products-panel'; panel.className = 'panel quant-engineer-results-panel';
  panel.innerHTML = '<div class="panel-head"><div><h2>组合完成的策略</h2><p class="quant-engineer-result-summary">工程师完成因子组合与骨架装配后，新策略成品会出现在这里。确认后同步到回测策略池。</p></div><button type="button" class="button-lite" data-product-refresh>刷新成品</button></div><div id="quant-engineer-products" aria-live="polite"></div>';
  document.querySelector('.quant-engineer-results-panel').after(panel);
  document.addEventListener('click', event => {
    if (event.target.closest('[data-product-refresh]')) { refresh(); return; }
    const publishButton = event.target.closest('[data-product-publish]');
    if (publishButton) { publish(publishButton.dataset.productPublish); return; }
    const detail = event.target.closest('[data-product-detail], [data-quant-open-product]');
    if (detail) { openProduct(detail.dataset.productDetail || detail.dataset.quantOpenProduct); return; }
    const pool = event.target.closest('[data-product-open-pool]');
    if (pool) {
      document.querySelector('#quant-engineer-detail-modal').hidden = true;
      document.querySelector('[data-view-target="data-backtest"]')?.click();
      window.dispatchEvent(new CustomEvent('platform:select-backtest-strategy', { detail: { strategyId: pool.dataset.productOpenPool } }));
    }
  });
  window.addEventListener('quant-engineer:analysis-saved', async event => {
    try { const analysis = await request('/analyses/' + encodeURIComponent(event.detail.analysisId)); issues = analysis.productIssues || []; } catch { issues = []; }
    await refresh();
  });
  window.addEventListener(STRATEGY_POOL_UPDATED, refresh);
  window.addEventListener('platform:viewchange', event => { if (event.detail?.view === 'quant-engineer') refresh(); });
  refresh();
}
