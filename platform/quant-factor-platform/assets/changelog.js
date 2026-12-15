const repository = 'https://github.com/DUer27/M-quant';

const normalize = text => text.toLowerCase().replace(/\s+/g, '');

export function filterChangelog(days, month, query) {
  const key = normalize(query);
  return days.filter(day => {
    if (!day.date.startsWith(month)) return false;
    if (!key || [day.date, day.version || '', day.title, ...day.changes].some(text => normalize(text).includes(key))) return true;
    return day.commits.some(({ id, subject }) => id.startsWith(key) || normalize(subject).includes(key));
  });
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function renderDay(day, latest, query) {
  const article = element('article', '', 'changelog-day');
  const date = element('time', day.version || day.date);
  date.dateTime = day.date;
  date.title = day.date + ' · 按北京时间的提交日期归档';
  const body = element('div', '', 'changelog-body');
  const title = element('h3', day.title);
  if (latest) title.append(element('span', '最新', 'changelog-latest'));
  body.append(title);
  if (day.changes.length) {
    const list = element('ul');
    for (const change of day.changes) list.append(element('li', change));
    body.append(list);
  }

  const details = element('details');
  details.append(element('summary', `${day.commits.length} 次提交`));
  const commits = element('ol');
  for (const { time, id, subject, merge } of day.commits) {
    const row = element('li');
    const link = element('a', id.slice(0, 8));
    link.href = `${repository}/commit/${id}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', `在 GitHub 查看提交 ${link.textContent}（新窗口）`);
    const message = element('span', subject);
    if (merge) message.prepend(element('small', '合并'));
    if (query && (id.startsWith(query) || normalize(subject).includes(query))) {
      row.className = 'changelog-match';
      details.open = true;
    }
    row.append(element('time', time), link, message);
    commits.append(row);
  }
  details.append(commits);
  body.append(details);
  article.append(date, body);
  return article;
}

export function mountChangelog(root, trigger) {
  const search = root.querySelector('input');
  const month = root.querySelector('select');
  const status = root.querySelector('[role="status"]');
  const list = root.querySelector('.changelog-list');
  const reset = root.querySelector('[data-changelog-reset]');
  const retry = root.querySelector('[data-changelog-retry]');
  let days;
  let loading = false;
  let offline = false;

  function render() {
    const query = normalize(search.value);
    const visible = filterChangelog(days, month.value, query);
    const count = visible.reduce((sum, day) => sum + day.commits.length, 0);
    status.textContent = visible.length
      ? `${visible.length} 个日志版本 · ${count} 次提交 · 北京时间${offline ? ' · 离线快照' : ''}`
      : '没有符合条件的更新，请更换关键词或月份。';
    reset.hidden = !query && !month.value;
    list.replaceChildren(...visible.map(day => renderDay(day, day === days[0], query)));
    list.scrollTop = 0;
  }

  async function load() {
    if (days || loading) return;
    loading = true;
    retry.hidden = true;
    status.textContent = '正在读取更新日志…';
    try {
      const response = await fetch('/assets/changelog.json');
      if (!response.ok) throw new Error('加载失败');
      offline = response.headers.get('X-Changelog-Source') !== 'origin/main';
      days = await response.json();
      if (!Array.isArray(days) || !days.length) throw new Error('没有日志');
      const months = new Set(days.map(day => day.date.slice(0, 7)));
      for (const value of months) month.add(new Option(value.replace('-', ' 年 ') + ' 月', value));
      search.disabled = month.disabled = false;
      render();
    } catch {
      days = undefined;
      month.length = 1;
      search.disabled = month.disabled = true;
      status.textContent = '暂时无法读取更新日志。';
      retry.hidden = false;
    } finally {
      loading = false;
    }
  }

  function open() {
    if (!root.open) root.showModal();
    load();
  }

  trigger.addEventListener('click', open);
  root.querySelector('.changelog-close').addEventListener('click', () => root.close());
  root.addEventListener('click', event => {
    if (event.target === root) root.close();
  });
  search.addEventListener('input', render);
  month.addEventListener('change', render);
  reset.addEventListener('click', () => {
    search.value = month.value = '';
    render();
    search.focus();
  });
  retry.addEventListener('click', load);
  return open;
}
