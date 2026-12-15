import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { filterChangelog } from '../assets/changelog.js';
import { groupChangelog, loadChangelog } from '../changelog-history.mjs';

const versions = JSON.parse(readFileSync(new URL('../assets/changelog-versions.json', import.meta.url), 'utf8'));
const engineer = '98bba4937abd7ab5d17603ed5aac7c8ac8ed2173';

test('platform numbering starts at v0.0.1 and changes series when all three workspaces coexist', () => {
  const ordered = versions.slice().reverse();
  assert.ok(ordered[0].commits.some(commit => commit.id.startsWith('ba298d21')));
  const milestone = ordered.findIndex(entry => entry.commits.some(commit => commit.id === engineer));
  assert.ok(milestone > 0);
  assert.equal(ordered[milestone].date, '2026-12-01');
  assert.match(ordered[milestone].title, /回测.*模拟盘.*量化工程/);
  for (const [i, entry] of ordered.entries()) {
    assert.equal(entry.version, i < milestone ? 'v0.0.' + (i + 1) : 'v0.1.' + (i - milestone));
  }
});

test('each reviewed commit belongs to one version and has its own Beijing date and time', () => {
  const ids = new Set();
  for (const entry of versions) {
    assert.ok(entry.title.trim() && entry.commits.length);
    assert.ok(entry.changes.length && entry.changes.every(item => item.trim()));
    assert.equal(entry.date, entry.commits[0].date);
    let previous;
    for (const commit of entry.commits) {
      assert.match(commit.id, /^[0-9a-f]{40}$/);
      assert.ok(!ids.has(commit.id));
      ids.add(commit.id);
      assert.match(commit.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(commit.time, /^(?:[01]\d|2[0-3]):[0-5]\d$/);
      const stamp = commit.date + commit.time;
      if (previous) assert.ok(stamp <= previous);
      previous = stamp;
      assert.ok(commit.subject.trim());
      assert.ok(Object.keys(commit).every(key => ['id', 'date', 'time', 'subject', 'merge'].includes(key)));
    }
  }
});

test('version search distinguishes series, exact patches and module tags in the notes', () => {
  const matches = (query, month = '') => filterChangelog(versions, month, query).map(entry => entry.version);
  assert.deepEqual(matches(' V0.1.0 '), ['v0.1.0']);
  assert.deepEqual(matches('0.0.1'), ['v0.0.1']);
  assert.deepEqual(matches('v0.1.1'), ['v0.1.1']);
  assert.deepEqual(matches('v0.1.0', '2026-11'), []);
  assert.deepEqual(matches('0.1'), versions.filter(entry => entry.version.startsWith('v0.1.')).map(entry => entry.version));
  assert.deepEqual(matches('98bba493'), ['v0.1.0']);
  assert.ok(matches('2026-12-15').length > 1);
  assert.equal(matches('  ').length, versions.length);
});

test('month filters cover all commit dates of a cross-month version and combine with text and hashes', () => {
  const matches = (month, query) => filterChangelog(versions, month, query).map(entry => entry.version);
  for (const query of ['2026-12-14', 'macd动量', '打板策略', '历史回测验证', 'synthetic factor weights', ' C61249ED ']) {
    assert.ok(matches('2026-12', query).includes('v0.1.27'));
  }
  assert.deepEqual(matches('2026-07', 'c61249ed'), []);
  assert.deepEqual(matches('2026-11', '2026-11-30').filter(v => v === 'v0.0.31'), ['v0.0.31']);
  assert.deepEqual(matches('2026-12', 'v0.0.31'), ['v0.0.31']);
  assert.deepEqual(matches('', 'a-keyword-with-no-entries'), []);
});

const row = (id, time, title, parents = '') => [id, Date.parse(time) / 1000, parents, title].join('\0');

test('substantive work advances the patch on the same day, while midnight and supporting commits do not', () => {
  const first = row('a', '2026-12-14T15:58:59Z', 'first');
  const previous = groupChangelog(first);
  previous[0].title = '审核后的标题';
  previous[0].changes = ['已核对的说明'];
  const log = [
    row('d', '2026-12-14T16:01:00Z', 'merge', 'a c'),
    row('c', '2026-12-14T16:00:00Z', 'docs: notes', 'b'),
    row('b', '2026-12-14T15:59:00Z', 'fix: same day', 'a'),
    first,
  ].join('\n');
  const result = groupChangelog(log, previous);
  assert.deepEqual(result.map(entry => entry.version), ['v0.0.2', 'v0.0.1']);
  assert.equal(result[0].commits[0].merge, true);
  assert.equal(result[0].commits[1].time, '00:00');
  assert.equal(result[0].commits[1].date, '2026-12-15');
  assert.equal(result[0].commits[2].date, '2026-12-14');
  assert.deepEqual(result[0].changes, ['fix: same day']);
  assert.deepEqual(result[1], previous[0]);
  assert.deepEqual(groupChangelog(log, result), result);
  assert.throws(() => groupChangelog(first, result), /缺失或重复/);
  assert.throws(() => groupChangelog(first, [...previous, ...previous]), /缺失或重复/);
});

test('only the engineer milestone starts v0.1, including when an older branch is merged later', () => {
  const log = [
    row(engineer, '2026-12-01T09:51:39Z', 'feat: engineer', 'a'),
    row('a', '2026-12-01T09:48:00Z', 'feat: backtest and paper'),
  ].join('\n');
  const previous = groupChangelog(log);
  assert.deepEqual(previous.map(entry => entry.version), ['v0.1.0','v0.0.1']);
  const extra = [
    row('m', '2026-12-02T10:00:00Z', 'merge', engineer + ' old'),
    row('old', '2026-11-01T10:00:00Z', 'feat: earlier branch'),
    log,
  ].join('\n');
  const next = groupChangelog(extra, previous);
  assert.equal(next[0].version, 'v0.1.1');
  assert.deepEqual(next.slice(1), previous);
});

test('offline deployments without a checkout return the complete bundled snapshot', async () => {
  const result = await loadChangelog(new URL('../assets/', import.meta.url));
  assert.equal(result.source, 'snapshot');
  assert.deepEqual(result.versions, versions);
});

test('the changelog opens from a separate button outside the main navigation', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /data-view-target="changelog"|id="changelog-view"/);
  assert.doesNotMatch(html.match(/<nav[^>]*id="platform-nav"[^>]*>[\s\S]*?<\/nav>/)[0], /更新日志/);
  assert.match(html, /<button[^>]*id="changelog-trigger"[^>]*aria-haspopup="dialog"[^>]*aria-controls="changelog-dialog"/);
  assert.match(html, /<dialog[^>]*id="changelog-dialog"[^>]*aria-labelledby="changelog-title"/);
  assert.match(html, /<button[^>]*aria-label="关闭更新日志"/);
});
