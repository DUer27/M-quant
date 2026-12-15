import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { filterChangelog } from '../assets/changelog.js';

const days = JSON.parse(readFileSync(new URL('../assets/changelog.json', import.meta.url), 'utf8'));

test('the bundled changelog has dated summaries and unique, traceable commit rows', () => {
  assert.ok(days.length > 0);
  const ids = new Set();
  for (const [index, day] of days.entries()) {
    assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/);
    if (index) assert.ok(day.date < days[index - 1].date);
    assert.ok(day.title.trim() && day.commits.length);
    assert.ok(day.changes.every(item => item.trim()));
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
  assert.deepEqual(matches('', 'a-keyword-with-no-entries'), []);
});

test('the changelog opens from a separate button outside the main navigation', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /data-view-target="changelog"|id="changelog-view"/);
  assert.doesNotMatch(html.match(/<nav[^>]*id="platform-nav"[^>]*>[\s\S]*?<\/nav>/)[0], /更新日志/);
  assert.match(html, /<button[^>]*id="changelog-trigger"[^>]*aria-haspopup="dialog"[^>]*aria-controls="changelog-dialog"/);
  assert.match(html, /<dialog[^>]*id="changelog-dialog"[^>]*aria-labelledby="changelog-title"/);
  assert.match(html, /<button[^>]*aria-label="关闭更新日志"/);
});
