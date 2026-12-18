// Selection is local to the desk. Detail and paper actions stay on the original buttons.
const desk = document.querySelector('#dashboard-view');
const list = desk.querySelector('#operations-strategy-list');
const search = desk.querySelector('#operations-strategy-search');
const count = desk.querySelector('#operations-strategy-count');
const summary = document.createElement('section');
const grades = document.createElement('select');
let selectedId = '';
let rows = [];
let total = 0;

function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function panel(title, content) {
  const el = node('section', null, 'od-block');
  el.append(node('h3', title), content);
  return el;
}

function rules(items) {
  const values = (Array.isArray(items) ? items : [items]).filter(Boolean);
  if (!values.length) return node('p', '暂未登记', 'od-empty');
  const ul = node('ul');
  for (const value of values) ul.append(node('li', value));
  return ul;
}

function factorChart(factors) {
  if (!factors.length) return node('p', '当前策略未登记因子。', 'od-empty');
  const chart = node('div', null, 'od-chart');
  const weights = factors.map(item => item?.weight).filter(Number.isFinite);
  const limit = weights.reduce((max, weight) => Math.max(max, Math.abs(weight)), 0);
  chart.classList.toggle('od-diverging', weights.some(weight => weight < 0));
  const head = node('div', null, 'od-factor od-labels');
  head.append(node('span', '因子 / 角色'), node('span', '最佳周期'), node('span', '权重'));
  chart.append(head);
  for (const item of factors) {
    const factor = typeof item === 'string' ? { name: item } : item || {};
    const row = node('div', null, 'od-factor');
    const name = node('span', factor.name || factor.factorId || factor.label || '—');
    if (factor.role) name.append(node('small', factor.role));
    const horizon = factor.bestHorizon;
    const value = node('strong', '—');
    const track = node('div', null, 'od-track');
    if (Number.isFinite(factor.weight)) {
      const bar = node('i');
      const width = limit ? Math.abs(factor.weight) / limit : 0;
      bar.style.setProperty('--od-width', `${100 * width}%`);
      bar.classList.toggle('od-negative', factor.weight < 0);
      track.append(bar);
      value.textContent = factor.weight.toLocaleString('zh-CN', { style: 'percent', maximumFractionDigits: 2, signDisplay: 'exceptZero' });
    }
    row.append(name, node('span', horizon ? `${horizon} 日` : '—'), track, value);
    chart.append(row);
  }
  return chart;
}

function showStrategy(strategy) {
  const sameStrategy = strategy && strategy.id === selectedId;
  const expanded = sameStrategy ? summary.querySelectorAll('details') : [];
  const chartOffset = sameStrategy ? summary.querySelector('.od-chart')?.scrollTop : 0;
  selectedId = strategy?.id || '';
  for (const row of rows) {
    row.button.setAttribute('aria-pressed', String(row.strategy === strategy));
  }
  if (!strategy) {
    summary.replaceChildren(panel('策略概览', node('p', total ? '没有符合条件的策略。请调整搜索词或策略等级。' : '暂无可展示的策略。', 'od-empty')));
    return;
  }

  const header = node('header');
  const title = node('div');
  title.append(node('h2', strategy.name || strategy.id), node('small', strategy.id));
  header.append(title, node('span', strategy.displayGrade, 'tag neutral'));
  const factors = Array.isArray(strategy.factorState) ? strategy.factorState.filter(Boolean) : [];
  const metrics = node('dl', null, 'od-metrics');
  for (const [label, value] of [
    ['已计算信号', strategy.computedSignalCount],
    ['候选数', strategy.candidateCount],
    ['因子与规则项', factors.length],
  ]) {
    const part = node('div');
    part.append(node('dt', label), node('dd', Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—'));
    metrics.append(part);
  }
  const main = node('section', null, 'od-block od-main');
  main.append(header, metrics, node('p', strategy.objective || strategy.dataBasis || strategy.role || '尚未登记策略目标'));
  const factorsPanel = panel('因子配置', factorChart(factors));
  const controls = node('section', null, 'od-block od-controls');
  for (const [label, value] of [
    ['组合规则', strategy.portfolioRules],
    ['入场规则', strategy.entryRules],
    ['风险过滤', strategy.riskFilters || strategy.riskControls],
  ]) {
    const group = node('details');
    group.open = expanded[controls.childElementCount]?.open || false;
    group.append(node('summary', label), rules(value));
    controls.append(group);
  }
  const analysis = node('div', null, 'od-column');
  analysis.append(main, factorsPanel);
  const side = node('div', null, 'od-column');
  const validation = panel('策略验证', node('p', strategy.validationState || '暂未登记验证状态'));
  if (strategy.dataBasis) validation.append(node('h4', '数据口径'), node('p', strategy.dataBasis));
  side.append(validation, controls);
  if (strategy.nextAction) side.append(panel('下一步', node('p', strategy.nextAction)));
  summary.replaceChildren(analysis, side);
  const chart = summary.querySelector('.od-chart');
  if (chart && chartOffset) chart.scrollTop = chartOffset;
}

function applyGrade() {
  const matches = rows.filter(row => {
    row.item.hidden = Boolean(grades.value && row.strategy.displayGrade !== grades.value);
    return !row.item.hidden;
  });
  count.textContent = grades.value || search.value.trim() ? `${matches.length} / ${total}` : `${total} 条`;
  const chosen = matches.find(row => row.strategy.id === selectedId) || matches[0];
  showStrategy(chosen?.strategy);
  if (chosen) {
    const bounds = list.getBoundingClientRect();
    const rect = chosen.item.getBoundingClientRect();
    if (rect.top < bounds.top) list.scrollTop += rect.top - bounds.top;
    else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom;
  }
}

function enhanceDesk() {
  const frame = desk.querySelector('.operations-console');
  const head = frame.querySelector('.panel-head');
  const status = node('div', null, 'od-sync');
  status.append(desk.querySelector('#operations-paper-sync-status'), desk.querySelector('#operations-paper-sync-retry'));
  head.append(status);
  grades.setAttribute('aria-label', '按策略等级筛选');
  grades.addEventListener('change', applyGrade);
  frame.querySelector('.operations-strategy-head').append(grades);
  summary.className = 'od-summary';
  summary.setAttribute('aria-label', '选中策略概览');
  frame.append(summary);
  frame.classList.add('od-ready');
}

list.addEventListener('operations-render', ({ detail: { strategies, filtered } }) => {
  if (!summary.isConnected) enhanceDesk();
  total = strategies.length;
  const previous = grades.value;
  grades.replaceChildren(new Option('全部等级', ''));
  for (const grade of new Set(strategies.map(strategy => strategy.displayGrade).filter(Boolean))) {
    grades.add(new Option(grade, grade));
  }
  grades.value = previous;
  if (grades.selectedIndex < 0) grades.selectedIndex = 0;
  rows = filtered.map((strategy, index) => {
    const item = list.children[index];
    const label = item.querySelector('.operations-strategy-item-main');
    const button = node('button', null, 'od-select');
    button.type = 'button';
    button.title = strategy.id;
    button.append(...label.childNodes);
    button.addEventListener('click', () => showStrategy(strategy));
    label.append(button);
    return { item, button, strategy };
  });
  applyGrade();
});

desk.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
  const fromSearch = event.target === search;
  if (fromSearch && event.key === 'Escape' && search.value) {
    event.preventDefault();
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  if (!fromSearch && !event.target.matches('.od-select')) return;
  if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
  const visible = rows.filter(row => !row.item.hidden);
  if (!visible.length) return;
  const current = visible.findIndex(row => fromSearch ? row.strategy.id === selectedId : row.button === event.target);
  if (event.key === 'Enter' && !fromSearch) return;
  event.preventDefault();
  const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  const next = visible[(current + delta + visible.length) % visible.length];
  showStrategy(next.strategy);
  if (!fromSearch || !delta) next.button.focus({ preventScroll: true });
  next.item.scrollIntoView({ block: 'nearest' });
});
