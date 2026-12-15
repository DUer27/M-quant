const repository = 'https://github.com/DUer27/M-quant';

const normalize = text => text.toLowerCase().replace(/\s+/g, '');

export function filterChangelog(versions, month, query) {
  const key = normalize(query);
  const version = key.match(/^v?(\d+\.\d+)(\.\d+)?$/);
  return versions.filter(entry => {
    if (month && !entry.commits.some(commit => commit.date.startsWith(month))) return false;
    // A module tag in the notes must not match a platform version search.
    if (version) {
      const [, series, patch] = version;
      return patch ? entry.version === 'v' + series + patch : entry.version.startsWith('v' + series + '.');
    }
    if (!key || [entry.version, entry.title, ...entry.changes].some(text => normalize(text).includes(key))) return true;
    return entry.commits.some(({ id, date, subject }) => id.startsWith(key) || date.includes(key) || normalize(subject).includes(key));
  });
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function renderVersion(entry, latest, query) {
  const article = element('article', '', 'changelog-entry');
  const stamp = element('div', '', 'changelog-stamp');
  stamp.append(element('strong', entry.version));
  const dates = element('span');
  const first = entry.commits.at(-1).date;
  const multipleDates = first !== entry.date;
  if (multipleDates) {
    const start = element('time', first);
    start.dateTime = first;
    dates.append(start, ' – ');
  }
  const sameYear = first.slice(0, 4) === entry.date.slice(0, 4);
  const end = element('time', multipleDates && sameYear ? entry.date.slice(5) : entry.date);
  end.dateTime = entry.date;
  dates.append(end);
  stamp.append(dates);
  const body = element('div', '', 'changelog-body');
  const title = element('h3', entry.title);
  if (latest) title.append(element('span', '最新', 'changelog-latest'));
  body.append(title);
  if (entry.changes.length) {
    const list = element('ul');
    for (const change of entry.changes) list.append(element('li', change));
    body.append(list);
  }

  const details = element('details');
  details.append(element('summary', `${entry.commits.length} 次提交`));
  const commits = element('ol');
  for (const { date, time, id, subject, merge } of entry.commits) {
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
    const timestamp = element('time', date + ' ' + time);
    timestamp.dateTime = date + 'T' + time + '+08:00';
    row.append(timestamp, link, message);
    commits.append(row);
  }
  details.append(commits);
  body.append(details);
  article.append(stamp, body);
  return article;
}

export function mountChangelog(root, trigger) {
  const search = root.querySelector('input');
  const month = root.querySelector('select');
  const status = root.querySelector('[role="status"]');
  const list = root.querySelector('.changelog-list');
  const reset = root.querySelector('[data-changelog-reset]');
  const retry = root.querySelector('[data-changelog-retry]');
  let versions;
  let loading = false;
  let offline = false;

  function render() {
    const query = normalize(search.value);
    const visible = filterChangelog(versions, month.value, query);
    const count = visible.reduce((sum, entry) => sum + entry.commits.length, 0);
    status.textContent = visible.length
      ? `${visible.length} 个平台版本 · ${count} 次提交 · 北京时间${offline ? ' · 离线快照' : ''}`
      : '没有符合条件的更新，请更换关键词或月份。';
    reset.hidden = !query && !month.value;
    list.replaceChildren(...visible.map(entry => renderVersion(entry, entry === versions[0], query)));
    list.scrollTop = 0;
  }

  async function load() {
    if (versions || loading) return;
    loading = true;
    retry.hidden = true;
    status.textContent = '正在读取更新日志…';
    try {
      const response = await fetch('/assets/changelog-versions.json');
      if (!response.ok) throw new Error('加载失败');
      offline = response.headers.get('X-Changelog-Source') !== 'origin/main';
      versions = await response.json();
      if (!Array.isArray(versions) || !versions.length) throw new Error('没有日志');
      const months = new Set(versions.flatMap(entry => entry.commits.map(commit => commit.date.slice(0, 7))));
      for (const value of [...months].sort().reverse()) month.add(new Option(value.replace('-', ' 年 ') + ' 月', value));
      search.disabled = month.disabled = false;
      render();
    } catch {
      versions = undefined;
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
