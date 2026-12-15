// Follow the links already used by the flow, including destinations shared by two entries.
const flow = document.querySelector('#paper-flow');
const search = flow.querySelector('#paper-search');
const list = flow.querySelector('#paper-matches');
const empty = flow.querySelector('#paper-no-matches');
const menu = document.querySelector('#paper-menu');
const nav = document.querySelector('#platform-nav');

function setMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  menu.setAttribute('aria-label', open ? '收起主导航' : '展开主导航');
}

menu.addEventListener('click', () => setMenu(menu.getAttribute('aria-expanded') !== 'true'));
nav.addEventListener('click', event => {
  if (event.target.closest('a, button:not(.group-nav)')) setMenu(false);
});
window.addEventListener('platform:viewchange', () => setMenu(false));
nav.parentElement.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    setMenu(false);
    menu.focus();
  }
});

const normalize = text => text.toLowerCase().replace(/[\s·]/g, '');
const entries = [...flow.querySelectorAll('.paper-flow-node')].map(link => ({
  link,
  title: link.querySelector('strong').textContent,
  subtitle: link.querySelector('small').textContent,
  terms: normalize(link.textContent + link.dataset.description),
}));

let matches = [];
let active = -1;
function closeSearch() {
  list.hidden = empty.hidden = true;
  search.setAttribute('aria-expanded', 'false');
  search.removeAttribute('aria-activedescendant');
  active = -1;
}

function selectOption(index) {
  list.children[active]?.setAttribute('aria-selected', 'false');
  active = index;
  const selected = list.children[active];
  selected.setAttribute('aria-selected', 'true');
  search.setAttribute('aria-activedescendant', selected.id);
  selected.scrollIntoView({ block: 'nearest' });
}

function openEntry(entry) {
  search.value = '';
  closeSearch();
  entry.link.click();
}

function showMatches() {
  closeSearch();
  const query = normalize(search.value);
  if (!query) return;
  matches = entries.filter(entry => entry.terms.includes(query))
    .sort((a, b) => Number(normalize(b.title).includes(query)) - Number(normalize(a.title).includes(query)));
  if (!matches.length) {
    empty.hidden = false;
    return;
  }
  list.replaceChildren(...matches.map((entry, index) => {
    const option = document.createElement('li');
    option.id = 'paper-result-' + index;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    option.textContent = entry.title;
    const detail = document.createElement('small');
    detail.textContent = entry.subtitle;
    option.append(detail);
    option.addEventListener('click', () => openEntry(entry));
    return option;
  }));
  list.scrollTop = 0;
  list.hidden = false;
  search.setAttribute('aria-expanded', 'true');
}

search.addEventListener('input', showMatches);
search.addEventListener('focus', showMatches);
search.addEventListener('click', () => { if (list.hidden) showMatches(); });
search.addEventListener('blur', closeSearch);
list.addEventListener('mousedown', event => event.preventDefault());
search.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    search.value = '';
    closeSearch();
  } else if (!list.hidden && event.key === 'Enter') {
    event.preventDefault();
    openEntry(matches[Math.max(active, 0)]);
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (list.hidden) showMatches();
    if (list.hidden) return;
    event.preventDefault();
    const count = matches.length;
    const next = event.key === 'ArrowDown' ? active + 1 : (active < 0 ? count - 1 : active - 1);
    selectOption((next + count) % count);
  }
});
