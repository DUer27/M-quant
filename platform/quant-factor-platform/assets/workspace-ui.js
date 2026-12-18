// Navigation is an additional control for the existing views. It never mounts another
// page or starts a workflow. Data loading remains with each view's own handlers.
import { parsePaperHash } from './view-route.js';

const $ = selector => document.querySelector(selector);
const root = document.documentElement;
const tabs = $('#mq-tabs');
const picker = $('#mq-picker');
const query = $('#mq-query');
const options = $('#mq-options');
const preferences = $('#mq-prefs');
const toggle = $('#mq-collapse');
const compact = $('#mq-compact');
const quiet = $('#mq-quiet');
const nav = $('#platform-nav');
const desktop = matchMedia('(min-width: 981px)');

function preference(input, className, checked) {
  const key = 'mquant.ui.' + className;
  if (checked === undefined) {
    try { checked = localStorage.getItem(key) === 'true'; } catch { checked = false; }
  } else {
    try { localStorage.setItem(key, String(checked)); } catch { /* session only */ }
  }
  input.checked = checked;
  root.classList.toggle(className, checked);
}

function setCompact(value) {
  preference(compact, 'mq-compact', value);
  toggle.setAttribute('aria-expanded', String(!compact.checked));
  toggle.title = compact.checked ? '展开侧栏' : '收起侧栏';
  toggle.setAttribute('aria-label', toggle.title);
}

setCompact();
preference(quiet, 'mq-quiet');
toggle.addEventListener('click', () => setCompact(!compact.checked));
compact.addEventListener('change', () => setCompact(compact.checked));
quiet.addEventListener('change', () => preference(quiet, 'mq-quiet', quiet.checked));
$('#mq-config').addEventListener('click', () => preferences.showModal());

function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'paper-icon');
  svg.setAttribute('aria-hidden', 'true');
  if (id === 'close') {
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', 'M6 6l12 12M6 18L18 6');
    svg.append(path);
  } else {
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '/assets/paper-icons.svg#' + id);
    svg.append(use);
  }
  return svg;
}

// Bind to native navigation controls so their validation, focus and refresh logic runs.
const pages = new Map();
for (const el of nav.querySelectorAll(':scope > button, :scope > a')) {
  const title = el.textContent.trim();
  el.title = title;
  el.setAttribute('aria-label', title);
  const symbol = el.querySelector('use').getAttribute('href').split('#')[1];
  if (el.classList.contains('group-nav')) {
    const subnav = document.getElementById(el.getAttribute('aria-controls'));
    for (const child of subnav.querySelectorAll('[data-subview-target]')) {
      pages.set(child.dataset.subviewTarget, {
        title: child.textContent.trim(), symbol, hint: title, open: () => child.click(),
      });
    }
  } else {
    pages.set(el.dataset.viewTarget || 'paper', {
      title: el.dataset.viewTarget ? title : '模拟盘', symbol, hint: '', open: () => el.click(),
    });
  }
}

nav.addEventListener('click', event => {
  const el = event.target.closest('.group-nav');
  if (!el || !desktop.matches || !compact.checked) return;
  setCompact(false);
  // An already active group was hidden only by the compact rail.
  if (el.getAttribute('aria-expanded') === 'true') event.stopPropagation();
}, true);

function route(hash) {
  if (location.hash !== hash) location.hash = hash;
}
pages.set('observe', { title: '行情观察', hint: '模拟盘 · K 线与自选股', symbol: 'candles', open: () => route('#paper/observe') });
pages.set('charts', { title: '行情查看', hint: '数据采集中心', symbol: 'activity', open: () => route('#data-collection/charts/charts') });
pages.set('changelog', { title: '更新日志', hint: '平台版本', symbol: 'restore', open: () => $('#changelog-trigger').click() });
const shortcuts = [...document.querySelectorAll('.db-switch [data-db-page]')].map(el => ({
  title: el.querySelector('strong').textContent.trim(),
  hint: '数据回测',
  symbol: el.querySelector('use').getAttribute('href').split('#')[1],
  open() {
    if (!$('#data-backtest-view').classList.contains('active')) pages.get('data-backtest').open();
    el.click();
  },
}));

const opened = new Set(['observe', 'data-backtest', 'strategy-library']);
let current;
let lastCollection = '';
let lastPaper = '';
function activate(id) {
  if (id === 'data-collection' && lastCollection) return route(lastCollection);
  if (id === 'paper' && lastPaper) return route(lastPaper);
  pages.get(id).open();
}
function renderTabs() {
  const fragment = document.createDocumentFragment();
  for (const id of opened) {
    const page = pages.get(id);
    const slot = document.createElement('span');
    slot.className = 'mq-tab' + (current === id ? ' is-current' : '');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.mqView = id;
    if (id === current) button.setAttribute('aria-current', 'page');
    button.append(icon(page.symbol), page.title);
    button.addEventListener('click', () => activate(id));
    slot.append(button);
    if (opened.size > 1) {
      const close = document.createElement('button');
      close.type = 'button';
      close.title = '收起' + page.title + '标签';
      close.setAttribute('aria-label', close.title);
      close.append(icon('close'));
      close.addEventListener('click', () => {
        const keys = [...opened];
        const previous = keys[keys.indexOf(id) - 1] || keys[1];
        opened.delete(id);
        if (id === current) activate(previous);
        else renderTabs();
      });
      slot.append(close);
    }
    fragment.append(slot);
  }
  tabs.replaceChildren(fragment);
  const live = tabs.querySelector('[aria-current]');
  if (live) {
    const slot = live.parentElement;
    const left = slot.offsetLeft - tabs.offsetLeft;
    if (left < tabs.scrollLeft) tabs.scrollLeft = left;
    else if (left + slot.offsetWidth > tabs.scrollLeft + tabs.clientWidth) {
      tabs.scrollLeft = left + slot.offsetWidth - tabs.clientWidth;
    }
  }
}
function track(view) {
  if (view === 'paper') {
    if (parsePaperHash(location.hash) === 'observe') view = 'observe';
    else lastPaper = location.hash;
  }
  if (view === 'data-collection') {
    if (location.hash === '#data-collection/charts/charts') view = 'charts';
    else lastCollection = location.hash;
  }
  if (!pages.has(view) || current === view) return;
  opened.add(view);
  current = view;
  renderTabs();
}
window.addEventListener('platform:viewchange', event => track(event.detail.view));
track($('.workspace > .view.active').id.replace(/-view$/, ''));
// Collection's tab controls use pushState without a hashchange.
const collection = $('#data-collection-view');
new MutationObserver(() => {
  if (collection.classList.contains('active')) track('data-collection');
}).observe(collection.querySelector('.collection-center-tabs'), { subtree: true, attributes: true, attributeFilter: ['aria-selected'] });
tabs.addEventListener('wheel', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || tabs.scrollWidth <= tabs.clientWidth) return;
  event.preventDefault();
  tabs.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 28 : event.deltaMode === 2 ? tabs.clientWidth : 1);
}, { passive: false });
tabs.addEventListener('keydown', event => {
  const controls = [...tabs.querySelectorAll('[data-mq-view]')];
  const index = controls.indexOf(event.target);
  if (index < 0 || event.altKey || event.metaKey || event.ctrlKey) return;
  const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: controls.length - 1 }[event.key];
  if (!Number.isInteger(next)) return;
  event.preventDefault();
  controls[(next + controls.length) % controls.length].focus();
});

let results = [];
let selected = -1;
function select(index) {
  options.children[selected]?.setAttribute('aria-selected', 'false');
  selected = index;
  const el = options.children[index];
  if (!el) { query.removeAttribute('aria-activedescendant'); return; }
  el.setAttribute('aria-selected', 'true');
  query.setAttribute('aria-activedescendant', el.id);
  el.scrollIntoView({ block: 'nearest' });
}
function search() {
  const keyword = query.value.trim().toLowerCase();
  results = [...pages.values(), ...shortcuts].filter(page => (page.title + page.hint).toLowerCase().includes(keyword));
  const rows = results.map((page, index) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.tabIndex = -1;
    row.className = 'mq-option';
    row.id = 'mq-option-' + index;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', 'false');
    const hint = document.createElement('small');
    hint.textContent = page.hint;
    row.append(icon(page.symbol), page.title, hint);
    row.addEventListener('click', () => { picker.close(); page.open(); });
    row.addEventListener('pointermove', () => { if (index !== selected) select(index); });
    return row;
  });
  options.replaceChildren(...rows);
  options.scrollTop = 0;
  $('#mq-empty').hidden = results.length > 0;
  $('#mq-count').textContent = results.length + ' 项';
  select(results.length ? 0 : -1);
}
function openSearch() {
  if (picker.open) return;
  query.value = '';
  picker.showModal();
  search();
  query.focus();
}
for (const id of ['#mq-browse', '#mq-search', '#mq-add']) $(id).addEventListener('click', openSearch);
query.addEventListener('input', search);
query.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    picker.close();
    return;
  }
  if (!results.length) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    options.children[selected]?.click();
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    select((selected + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
  }
});
for (const dialog of [picker, preferences]) {
  dialog.querySelector('[data-mq-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
}
document.addEventListener('pointerdown', () => root.classList.remove('mq-keyboard'), true);
document.addEventListener('keydown', event => {
  root.classList.add('mq-keyboard');
  if (event.isComposing || event.defaultPrevented || document.querySelector('dialog[open]')) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    openSearch();
  } else if (event.altKey && event.key === 'Home') {
    event.preventDefault();
    pages.get('dashboard').open();
  }
});
