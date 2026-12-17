import { mountSourceCheck } from './source-check.js';
import { renderTdxResults, tdxStateLabels } from './tdx-results.js';
import { stockLibraryPage } from './stock-library-rules.js';

export function mountSourceCatalog({ isVisible = () => true } = {}) {
  const root = document.querySelector('#source-catalog-panel');
  if (!root) return;
  const workspace=document.querySelector('#data-collection-view');
  const scope=workspace?.querySelector?workspace:root;
  const field = name => scope.querySelector(`[data-sources="${name}"]`);
  const showCheck = mountSourceCheck(field);
  let saved = null, selected = new Set(), dirty = false, busy = false, page = 0;
  const message = value => { field('message').textContent = value; };
  function counts() {
    field('selected').textContent = `通达信试验名单 ${selected.size}/3只${dirty ? ' · 有未保存修改' : ''}`;
    field('save').disabled = busy || !dirty || selected.size < 1 || selected.size > 3;
  }
  function render() {
    field('summary').textContent = `来源配置 v${saved.revision} · 股票库 v${saved.library_version} · 库存${saved.stocks.length}只 · 原库登记${saved.original_codes.length}只`;
    const cards = field('categories'); cards.replaceChildren();
    for (const category of saved.categories) {
      const card = document.createElement('article'); card.className = 'source-category-card';
      const heading = document.createElement('h3'); heading.textContent = category.name;
      const state = document.createElement('strong'); state.textContent = category.id === 'tdx' ? `${category.capabilities?.minute === 'permission_denied' ? '分钟权限不足' : tdxStateLabels[category.state] || '尚未接入'} · 手动试验` : '现有采集通道';
      if(category.state==='manual_finance'){
        card.className+=' finance-source';
        state.textContent='AKShare · 沪深单股手动采集';
        const api=document.createElement('code'),note=document.createElement('p'),links=document.createElement('div');
        api.textContent=category.providers[0];
        note.textContent=category.note;
        for(const [href,label] of [['#data-collection/tasks/finance','采集与核验'],['#strategy-library','策略池'],['#research-pipeline','研究流水线'],['#data-backtest','数据回测']]){
          const link=document.createElement('a');link.href=href;link.textContent=label;links.append(link);
        }
        card.append(heading,state,api,note,links);cards.append(card);
        continue;
      }
      const scope = document.createElement('p'); scope.textContent = category.id === 'web' ? `报价名单 ${category.codes.length} 只 · 东方财富、腾讯、新浪分通道提供行情` : `已配置${category.codes.length}只 · ${category.providers.join(' / ')}`;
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
    try { saved = await request(); showCheck(saved.source_check); selected = new Set(saved.tdx_codes); dirty = false; render(); message(saved.tdx_collection?.active ? '通达信正在独立取数，结果自动刷新。' : '已加载保存的名单。'); }
    catch (error) { message(error.message); }
    finally { busy = false; if (saved) render(); }
  }
  field('reload').addEventListener('click', () => refresh(true));
  field('search').addEventListener('input', () => {page=0;if(saved)render();});
  field('previous').addEventListener('click',()=>{page--;if(saved)render();});
  field('next').addEventListener('click',()=>{page++;if(saved)render();});
  field('library').addEventListener('click', () => document.querySelector('[data-collection-section="config/stocks"]')?.click());
  field('save').addEventListener('click', async () => {
    if (!saved || busy || !dirty || selected.size < 1 || selected.size > 3) return;
    busy = true; render();
    try {
      const result = await request({ codes: [...selected], expected_revision: saved.revision, expected_library_version: saved.library_version });
      saved = result.catalog; showCheck(saved.source_check); selected = new Set(saved.tdx_codes); dirty = false;
      message('通达信名单已保存；本次保存尚未开始通达信取数。请到「采集任务 → 按来源取数」执行。');
    } catch (error) { message(error.message); }
    finally { busy = false; render(); }
  });
  setInterval(() => { if (!document.hidden && isVisible()) refresh(); }, 15000);
  if (isVisible()) refresh();
  function probeBlocker() {
    if(dirty)return '通达信名单有未保存的修改，请先在数据来源中保存或撤销。';
    if(!saved||busy)return '正在核对通达信名单，请稍后重试。';
    if(saved.tdx_collection?.active)return '通达信正在取数，请等待本轮结束。';
    if(saved.tdx_collection?.can_start===false)return saved.tdx_collection.reason||'当前无法开始通达信取数，请核对名单和采集间隔。';
    return '';
  }
  return { refresh, probeBlocker };
}
