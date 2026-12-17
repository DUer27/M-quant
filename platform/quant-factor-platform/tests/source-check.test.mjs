import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSourceCheck } from '../source-check.mjs';

function fixture(t, execute) {
  const projectRoot = mkdtempSync(join(tmpdir(), 'sources-'));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  const dir = join(projectRoot, 'outputs/live-market-data/source-check');
  mkdirSync(dir, { recursive: true });
  let current = new Date('2026-12-17T16:28:00+08:00');
  const now = () => current;
  const write = value => writeFileSync(join(dir, 'latest.json'), value);
  const save = () => write(JSON.stringify({ schema: 'collection.source-check.v1', library_version: 9,
    providers: { tencent: { daily: { state: 'available' } } }, daily_cutoff: '16:30',
    started_at: now().toISOString(), finished_at: now().toISOString(), retry_at: now().getTime()/1000 + 60 }));
  return { ...createSourceCheck({ projectRoot, python: 'python-fixture', now, execute }), save, write, projectRoot,
    advance(seconds) { current = new Date(current.getTime() + seconds * 1000); } };
}

test('reading checks is offline, concurrent clicks share one worker and a persisted cooldown', async t => {
  const calls = [];
  let done;
  const check = fixture(t, (...args) => { calls.push(args); return new Promise(resolve => { done = resolve; }); });
  assert.equal(check.status(9).report, null);
  assert.equal(calls.length, 0);
  const first = check.run(9), second = check.run(9);
  assert.equal(calls.length, 1);
  assert.equal(check.status(9).active, true);
  assert.equal(calls[0][0], 'python-fixture');
  assert.deepEqual(calls[0][1], [join(check.projectRoot, 'tools/check_collection_sources.py')]);
  assert.equal(calls[0][2].shell, undefined);
  assert.ok(calls[0][2].timeout <= 60000);
  check.save(); done();
  await Promise.all([first, second]);
  assert.equal(check.status(9).active, false);
  assert.equal(check.status(9).retry_seconds, 60);
  check.advance(59);
  await check.run(9);
  assert.equal(calls.length, 1);
  check.advance(1);
  const third = check.run(9);
  check.save(); done(); await third;
  assert.equal(calls.length, 2);
});

test('library changes, a Shanghai cutoff and old samples require a new check', t => {
  const check = fixture(t, () => assert.fail());
  check.save();
  assert.equal(check.status(9).stale, '');
  assert.match(check.status(10).stale, /股票范围/);
  check.advance(120);
  assert.match(check.status(9).stale, /时段/);
  check.save(); check.advance(301);
  assert.match(check.status(9).stale, /5 分钟/);
});

test('a damaged receipt does not break the catalog and a failed check keeps its last valid sample', async t => {
  const check = fixture(t, async () => { throw Object.assign(new Error('private'), { stderr: 'private ModuleNotFoundError' }); });
  check.write('bad-json');
  assert.equal(check.status(9).report, null);
  assert.match(check.status(9).error, /无法读取/);
  check.save(); check.advance(61);
  await check.run(9);
  const result = check.status(9);
  assert.ok(result.report.providers.tencent);
  assert.match(result.error, /Python/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(result.active, false);
});
