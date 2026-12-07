import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const routeUrl = new URL('../assets/view-route.js', import.meta.url);
const routeModule = await import(routeUrl).catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === routeUrl.href) return {};
  throw error;
});
const parse = hash => {
  assert.equal(typeof routeModule.parseDeepLinkHash, 'function', 'known deep links need a safe hash parser');
  return routeModule.parseDeepLinkHash(hash);
};

test('known deep links accept canonical hashes and trailing copied punctuation', () => {
  assert.equal(parse('#factor-activity'), 'factor-activity');
  assert.equal(parse('#data-collection'), 'data-collection');
  assert.equal(parse('#factor-activity%60%E3%80%82'), 'factor-activity');
  assert.equal(parse('#factor-activity`。 .  '), 'factor-activity');
  assert.equal(parse('#data-collection.%20'), 'data-collection');
});

test('the investor research entry opens the existing research center and tolerates copied punctuation', () => {
  assert.equal(parse('#investor-research'), 'backtest-center');
  assert.equal(parse('#backtest-center'), 'backtest-center');
  assert.equal(parse('#investor-research%60%E3%80%82'), 'backtest-center');
  for (const hash of ['#investor-research-unknown', '#investor-research?run=1', '#investor-research/other']) {
    assert.equal(parse(hash), null);
  }
});

test('unrecognized, malformed and partial hashes never become known routes', () => {
  for (const hash of ['', '#', null, undefined, {}, '#factor-activity-other', '#factor-activity/x', '#factor-activity?x=1', '#factor-activity!', '# factor-activity', 'factor-activity', '##factor-activity', '#factor-activity%zz', '#factor-activity%2560', '#other`。']) {
    assert.equal(parse(hash), null, `unexpected route for ${String(hash)}`);
  }
});

test('startup and hash changes use the same parsed route without navigating unknown hashes', () => {
  const source = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
  const start = source.lastIndexOf("import { parseDeepLinkHash }");
  assert.notEqual(start, -1, 'app must use the safe route parser');
  const routing = source.slice(start).replace(/^import[^\n]+\n/, '').replace(/\nboot\(\);\s*$/, '');
  const calls = [], events = new Map();
  const window = { location: { hash: '#factor-activity%60%E3%80%82' }, addEventListener: (name, callback) => events.set(name, callback) };
  runInNewContext(routing, { window, parseDeepLinkHash: routeModule.parseDeepLinkHash, showView: route => calls.push(route) });
  assert.deepEqual(calls, ['factor-activity']);
  window.location.hash = '#data-collection. ';
  events.get('hashchange')();
  assert.deepEqual(calls, ['factor-activity', 'data-collection']);
  window.location.hash = '#unknown';
  events.get('hashchange')();
  assert.equal(calls.length, 2);
});
