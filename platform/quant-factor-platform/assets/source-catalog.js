import { renderTdxResults, tdxStateLabels } from './tdx-results.js';
import { stockLibraryPage } from './stock-library-rules.js';

export function mountSourceCatalog({ isVisible = () => true } = {}) {
  const root = document.querySelector('#source-catalog-panel');
  if (!root) return;
  const workspace=document.querySelector('#data-collection-view');
  const scope=workspace?.querySelector?workspace:root;
  const field = name => scope.querySelector(`[data-sources="${name}"]`);
  let saved = null, selected = new Set(), dirty = false, busy = false, page = 0;
  const message = value => { field('message').textContent = value; };
  function counts() {
    field('selected').textContent = `通达信试验名单 ${selected.size}/3只${dirty ? ' · 有未保存修改' : ''}`;
    field('save').disabled = busy || !dirty || selected.size < 1 || selected.size > 3;
    field('probe').disabled = busy || dirty || !saved || saved.tdx_collection?.active || saved.tdx_collection?.can_start === false;
  }
  function render() {
    field('summary').textContent = `来源配置 v${saved.revision} · 股票库 v${saved.library_version} · 库存${saved.stocks.length}只 · 原库登记${saved.original_codes.length}只`;
    const cards = field('categories'); cards.replaceChildren();
    for (const category of saved.categories) {
      const card = document.createElement('article'); card.className = 'source-category-card';
      const heading = document.createElement('h3'); heading.textContent = category.name;
      const state = document.createElement('strong'); state.textContent = category.id === 'tdx' ? `${category.capabilities?.minute === 'permission_denied' ? '报价/日线接入结果见下方 · 分钟权限不足' : tdxStateLabels[category.state] || '尚未接入'} · 手动试验` : '现有采集通道';
      const scope = document.createElement('p'); scope.textContent = `已配置${category.codes.length}只 · ${category.providers.join(' / ')}`;
      const detail = document.createElement('p'); detail.textContent = category.note;
      const names = document.createElement('p'); names.className = 'library-source';
      names.textContent = category.codes.map(code => { const stock = saved.stocks.find(row => row.code === code); return `${code} ${stock?.name || ''}`; }).join('、');
      card.append(heading, state, scope, detail, names); cards.append(card);
    }
    field('warning').textContent = saved.unresolved_codes.length ? `待修复：${saved.unresolved_codes.join('、')}已移出股票库，请重新选择名单；不表示已连接。` : saved.note;
    const query = field('search').value?.trim() || '', rows = field('rows'); rows.replaceChildren();
    const view=stockLibraryPage(saved.stocks.filter(stock=>!query||stock.code.includes(query)||stock.name.includes(query)),page);page=view.page;
    field('page-info').textContent=`符合条件${view.total}只 · 第${page+1}/${view.pages}页 · 每页50只`;
    field('previous').disabled=page===0;field('next').disabled=page+1>=view.pages;
    for (const stock of view.records) {
      const row = document.createElement('tr'), choose = document.createElement('td'), box = document.createElement('input');
      box.type = 'checkbox'; box.checked = selected.has(stock.code); box.disabled = busy || stock.collection_supported===false;
      box.setAttribute('aria-label', `通达信试验选择${stock.code} ${stock.name}`);
      box.addEventListener('change', () => {
        if (box.checked && selected.size >= 3) { box.checked = false; message('首批最多3只，请先取消一只再替换。'); return; }
        if (box.checked) selected.add(stock.code); else selected.delete(stock.code);
        dirty = JSON.stringify([...selected]) !== JSON.stringify(saved.tdx_codes); counts();
      });
      choose.append(box); row.append(choose);
      for (const value of [stock.code, stock.name, {sh:'上海',sz:'深圳',bj:'北京'}[stock.market]||'待确认', stock.source_categories.includes('original') ? '原股票库' : stock.collection_supported===false?'已收录 · 采集待适配':'扩充备用']) {
        const cell = document.createElement('td'); cell.textContent = value; row.append(cell);
      }
      rows.append(row);
    }
    counts();
    renderTdxResults(scope, saved.tdx_collection);
  }
  async function request(body) {
    const response = await fetch('/market-data-api/source-catalog', body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
    const result = await response.json(); if (!response.ok) throw new Error(result.error || '来源配置操作失败'); return result;
  }
  async function refresh(force = false) {
    if (busy || dirty && !force) return;
    busy = true;
    try { saved = await request(); selected = new Set(saved.tdx_codes); dirty = false; render(); message(saved.tdx_collection?.active ? '通达信正在独立取数，结果自动刷新。' : '名单已加载；可手动开始一次通达信取数，查看下方样本或失败记录。'); }
    catch (error) { message(error.message); }
    finally { busy = false; if (saved) render(); }
  }
  field('reload').addEventListener('click', () => refresh(true));
  field('search').addEventListener('input', () => {page=0;if(saved)render();});
  field('previous').addEventListener('click',()=>{page--;if(saved)render();});
  field('next').addEventListener('click',()=>{page++;if(saved)render();});
  field('library').addEventListener('click', () => document.querySelector('[data-collection-target="stocks"]')?.click());
  field('probe').addEventListener('click', async () => {
    if (!saved || busy || dirty || saved.tdx_collection?.active) return;
    busy = true; counts();
    try {
      const response = await fetch('/market-data-api/tdx/probe', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_revision: saved.revision, expected_library_version: saved.library_version }) });
      const result = await response.json(); if (!response.ok) throw new Error(result.error || result.reason || '通达信取数未启动');
      message(result.reason); busy = false; await refresh(true);
    } catch (error) { message(error.message); }
    finally { busy = false; counts(); }
  });
  field('save').addEventListener('click', async () => {
    if (!saved || busy || !dirty || selected.size < 1 || selected.size > 3) return;
    busy = true; render();
    try {
      const result = await request({ codes: [...selected], expected_revision: saved.revision, expected_library_version: saved.library_version });
      saved = result.catalog; selected = new Set(saved.tdx_codes); dirty = false;
      message('通达信名单已保存；本次保存尚未开始通达信取数。请再点击取数按钮，旧名单结果仅供回看。');
    } catch (error) { message(error.message); }
    finally { busy = false; render(); }
  });
  setInterval(() => { if (!document.hidden && isVisible()) refresh(); }, 15000);
  if (isVisible()) refresh();
  return { refresh };
}
