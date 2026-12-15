import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { filterChangelog } from '../assets/changelog.js';
import { groupChangelog, loadChangelog } from '../changelog-history.mjs';

const days = JSON.parse(readFileSync(new URL('../assets/changelog.json', import.meta.url), 'utf8'));

test('the bundled changelog has dated summaries and unique, traceable commit rows', () => {
  assert.ok(days.length > 0);
  const ids = new Set();
  for (const [index, day] of days.entries()) {
    assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(day.version, 'v' + day.date.replaceAll('-', '.'));
    if (index) assert.ok(day.date < days[index - 1].date);
    assert.ok(day.title.trim() && day.commits.length);
    assert.ok(day.changes.length && day.changes.every(item => item.trim()));
    for (const [n, commit] of day.commits.entries()) {
      assert.match(commit.id, /^[0-9a-f]{40}$/);
      assert.ok(!ids.has(commit.id));
      ids.add(commit.id);
      assert.match(commit.time, /^(?:[01]\d|2[0-3]):[0-5]\d$/);
      if (n) assert.ok(commit.time <= day.commits[n - 1].time);
      assert.ok(commit.subject.trim());
      assert.ok(Object.keys(commit).every(key => ['id', 'time', 'subject', 'merge'].includes(key)));
    }
  }
});

test('month and search combine across dates, editorial text, commit titles and hashes', () => {
  const matches = (month, query) => filterChangelog(days, month, query).map(day => day.date);
  assert.equal(matches('', '  ').length, days.length);
  for (const query of ['2026-12-14', 'macd动量', '打板策略', '历史回测验证', 'synthetic factor weights', ' C61249ED ']) {
    assert.ok(matches('2026-12', query).includes('2026-12-14'));
  }
  assert.deepEqual(matches('2026-07', 'c61249ed'), []);
  assert.deepEqual(matches('', 'V2026.12.15'), ['2026-12-15']);
  assert.deepEqual(matches('2026-11', 'v2026.12.15'), []);
  assert.ok(matches('2026-11', 'v0.2.0').includes('2026-11-27'));
  assert.deepEqual(matches('', 'a-keyword-with-no-entries'), []);
});

test('Beijing midnight starts a new log version and later commits preserve the reviewed text', () => {
  const row = (id, time, title, parents = '') => [id, Date.parse(time) / 1000, parents, title].join('\0');
  const first = row('a', '2026-12-14T15:59:59Z', 'first');
  const previous = groupChangelog(first, []);
  previous[0].title = '审核后的标题';
  previous[0].changes = ['已核对的说明'];
  const log = [
    row('d', '2026-12-14T16:01:00Z', 'merge', 'a c'),
    row('c', '2026-12-14T16:00:00Z', 'next day', 'a'),
    first,
    row('b', '2026-12-14T14:51:00Z', 'same day'),
  ].join('\n');
  const result = groupChangelog(log, previous);
  assert.deepEqual(result.map(day => day.version), ['v2026.12.15', 'v2026.12.14']);
  assert.equal(result[0].commits[0].merge, true);
  assert.equal(result[0].commits[1].time, '00:00');
  assert.deepEqual(result[0].changes, ['next day']);
  assert.equal(result[1].title, '审核后的标题');
  assert.deepEqual(result[1].changes, ['已核对的说明', 'same day']);
  assert.deepEqual(groupChangelog(log, result), result);
  assert.deepEqual(groupChangelog(log.split('\n')[0], [])[0].changes, ['merge']);
});

test('offline deployments without a checkout return the complete bundled snapshot', async () => {
  const result = await loadChangelog(new URL('../assets/', import.meta.url));
  assert.equal(result.source, 'snapshot');
  assert.deepEqual(result.days, days);
});

test('the changelog opens from a separate button outside the main navigation', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /data-view-target="changelog"|id="changelog-view"/);
  assert.doesNotMatch(html.match(/<nav[^>]*id="platform-nav"[^>]*>[\s\S]*?<\/nav>/)[0], /更新日志/);
  assert.match(html, /<button[^>]*id="changelog-trigger"[^>]*aria-haspopup="dialog"[^>]*aria-controls="changelog-dialog"/);
  assert.match(html, /<dialog[^>]*id="changelog-dialog"[^>]*aria-labelledby="changelog-title"/);
  assert.match(html, /<button[^>]*aria-label="关闭更新日志"/);
});
