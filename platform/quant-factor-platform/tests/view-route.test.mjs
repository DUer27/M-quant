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
  assert.equal(parse('#changelog'), 'changelog');
  assert.equal(parse('#changelog%60%E3%80%82'), 'changelog');
  assert.equal(parse('#changelog/other'), null);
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

test('page navigation preserves collection subroutes while switching mathematical and other views safely', () => {
  const source = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('  const linkedHash = resolvedView');
  const end = source.indexOf("  window.dispatchEvent(new CustomEvent('platform:viewchange'", start);
  assert.ok(start >= 0 && end > start);
  const updates = [];
  const window = {
    location: { hash: '#data-collection/config/stocks', pathname: '/', search: '' },
    history: { replaceState: (_state, _title, url) => updates.push(url) },
  };
  const navigate = resolvedView => runInNewContext(source.slice(start, end), {
    window, resolvedView, parseDeepLinkHash: routeModule.parseDeepLinkHash,
  });
  navigate('data-collection');
  assert.deepEqual(updates, []);
  window.location.hash='#paper/monitor';navigate('paper');assert.deepEqual(updates,[]);
  window.location.hash='#data-collection/config/stocks';
  navigate('backtest-center');
  assert.deepEqual(updates, ['#investor-research']);
  window.location.hash = '#investor-research';
  navigate('backtest-center');
  assert.equal(updates.length, 1);
  navigate('dashboard');
  assert.deepEqual(updates, ['#investor-research', '/']);
});

test('unrecognized, malformed and partial hashes never become known routes', () => {
  for (const hash of ['', '#', null, undefined, {}, '#factor-activity-other', '#factor-activity/x', '#factor-activity?x=1', '#factor-activity!', '# factor-activity', 'factor-activity', '##factor-activity', '#factor-activity%zz', '#factor-activity%2560', '#other`。']) {
    assert.equal(parse(hash), null, `unexpected route for ${String(hash)}`);
  }
});

function runRouting(window, showView, openChangelog) {
  const source = readFileSync(new URL('../assets/app.js', import.meta.url), 'utf8');
  const start = source.lastIndexOf("import { parseDeepLinkHash }");
  assert.notEqual(start, -1, 'app must use the safe route parser');
  const routing = source.slice(start).replace(/^import[^\n]+\n/, '').replace(/\nboot\(\);\s*$/, '');
  runInNewContext(routing, { window, URL, parseDeepLinkHash: routeModule.parseDeepLinkHash, showView, openChangelog });
}

test('changelog links open a dialog without switching the underlying view', () => {
  const updates = [];
  let opens = 0;
  const window = {
    location: { hash: '#changelog', pathname: '/', search: '?demo=1' },
    history: { replaceState: (_state, _title, url) => updates.push(url) },
    addEventListener(name, handler) { this[name] = handler; },
  };
  runRouting(window, () => assert.fail('unexpected view change'), () => opens++);
  assert.equal(opens, 1);
  assert.deepEqual(updates, ['/?demo=1']);
  window.hashchange({ oldURL: 'https://example.org/?demo=1#paper/monitor' });
  assert.equal(opens, 2);
  assert.equal(updates.at(-1), '/?demo=1#paper/monitor');
});

test('startup and hash changes use the same parsed route without navigating unknown hashes', () => {
  const calls = [], events = new Map();
  const window = { location: { hash: '#factor-activity%60%E3%80%82' }, addEventListener: (name, callback) => events.set(name, callback) };
  runRouting(window, route => calls.push(route));
  assert.deepEqual(calls, ['factor-activity']);
  window.location.hash = '#data-collection. ';
  events.get('hashchange')();
  assert.deepEqual(calls, ['factor-activity', 'data-collection']);
  window.location.hash = '#unknown';
  events.get('hashchange')();
  assert.equal(calls.length, 2);
  for (const hash of ['#data-collection/unknown','#data-collection/daily?run=1']) { window.location.hash=hash; events.get('hashchange')(); assert.equal(calls.length,2); }
});


test('data collection subpages have stable allowlisted deep links',()=>{
  for(const pane of ['market-center','daily','sources','stocks','history','monitor','charts','quality']){
    assert.equal(parse('#data-collection/'+pane),'data-collection');assert.equal(routeModule.parseCollectionHash('#data-collection/'+pane),pane);
  }
  for(const hash of ['#data-collection/unknown','#data-collection/market-center/extra','#factor-activity/daily','#data-collection/daily?run=1'])assert.equal(parse(hash),null);
});

test('paper modules stay inside the platform using allowlisted routes',()=>{
  assert.equal(parse('#paper'),'paper');assert.equal(routeModule.parsePaperHash('#paper'),'flow');
  for(const page of ['screen','setup','execution','plan','monitor','review','accounts','tools','manual','orders','virtual','observe','replay','data','autosync','backtest','step']){assert.equal(parse('#paper/'+page),'paper');assert.equal(routeModule.parsePaperHash('#paper/'+page),page);}
  for(const hash of ['#paper/unknown','#paper/constructor','#paper/monitor/extra','#paper/monitor?run=1','#paper/%zz','#paper-other']){assert.equal(parse(hash),null);assert.equal(routeModule.parsePaperHash(hash),null);}
});
