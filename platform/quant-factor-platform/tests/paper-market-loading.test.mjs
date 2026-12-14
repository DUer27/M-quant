import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { terminal } from './paper-terminal-harness.mjs';

const unified = 'a-share-unified';
const reply = (value, status = 200) => ({ ok: status === 200, status, json: async () => value });
function feed(code, runId = 'a', mode = unified) {
  const day = Array.from({ length: 30 }, (_, index) => ({
    d: '2025-09-' + String(index + 1).padStart(2,'0'), o: 10, c: 11, h: 12, l: 9, v: 100
  }));
  return {
    meta: { mode, source: mode === unified ? '全A合并历史' : '新浪综合行情',
      available: 1, requested: 5582, poolVersion: 7,
      ...(mode === unified ? { publication: { runId, target: '2025-09-30', stocks: 5569, totalStocks: 5575 } } : {}) },
    defaultSymbol: code, watchlist: [code],
    symbols: [{ code, name: code, prevClose: 10, day, min: [], quote: { last: 11 },
      provenance: { sourceDate: '2025-09-30', adjust: 'none' } }]
  };
}

function fixture() {
  const t = terminal();
  const calls = [], list = t.nodes.get('fullDailyResults');
  list.replaceChildren = () => { list.rows = []; };
  list.append = row => list.rows.push(row);
  t.context.document.createElement = () => ({ dataset: {}, append(){} });
  t.context.fetch = async (path, opts = {}) => {
    calls.push(path);
    const url = new URL(path, 'http://localhost');
    assert.equal(opts.method, undefined);
    if (url.pathname === '/paper/api/daily-universe') return t.universe(url, opts);
    if (url.pathname === '/paper/api/replay/state') return reply({available:false});
    assert.equal(url.pathname, '/paper/api/market');
    return t.market(url.searchParams.get('code'), opts);
  };
  t.universe = () => reply({ total:5582, offset:0, records:[{code:'600036',name:'示例',hasLocalHistory:true}] });
  t.market = code => reply(feed(code));
  t.requests = calls;
  t.status = () => t.nodes.get('feedStatus').textContent;
  t.open = () => t.run("selectPaperSource('a-share-unified')");
  return t;
}

test('first load, 30s poll and changed publication fetch only the current code alongside a paged list', async () => {
  const t = fixture();
  await t.open();
  assert.deepEqual(t.requests.sort(), [
    '/paper/api/daily-universe?q=&offset=0&limit=24', '/paper/api/market?source=a-share-unified&code=000001'
  ]);
  assert.equal(t.nodes.get('fullDailyResults').rows[0].dataset.code,'600036');
  assert.match(t.status(), /股票库5582只.*本页已载入1只.*已发布历史5575只.*本轮已同步模拟盘5569只/);
  await t.run("loadFullDailyCode('600036')");
  assert.equal(t.run('market.size'),2);
  assert.equal(t.run('state.code'),'600036');
  t.market = code => reply(feed(code,'new'));
  const fresh = await t.run('refreshSaved({background:true})');
  assert.equal(fresh.meta.publication.runId,'new');
  assert.equal(t.run('market.size'),1);
  assert.equal(t.run('state.code'),'600036');
  assert.equal(t.requests.filter(url=>url.endsWith('code=600036')).length,2);
  assert.equal(t.requests.some(url=>url.includes('source-refresh')||url.includes('source-data')),false);
  assert.equal(t.stored.size,0);
});

test('switching from Sina keeps the previous chart labelled during loading and on failure, then clears the guide', async () => {
  const t=fixture();
  t.load(feed('600519','a','sina'));
  t.run("reportFeedError('旧错误')");
  let finish;
  t.market=()=>new Promise(resolve=>{finish=resolve;});
  const pending=t.open();
  t.run('updateClock()');
  assert.match(t.status(), /正在读取.*全A.*000001.*仍显示.*新浪综合行情/);
  assert.equal(t.nodes.get('paperDataGuide').hidden,true);
  assert.equal(t.nodes.get('refreshMarket').disabled,true);
  await t.run('refreshSaved({background:true})');
  finish(reply({error:'历史尚未准备好'},409));
  assert.equal(await pending,null);
  assert.match(t.status(), /读取失败.*历史尚未准备好.*新浪综合行情/);
  assert.equal(t.nodes.get('paperDataGuide').hidden,false);
  assert.equal(t.nodes.get('refreshMarket').disabled,false);
  t.market=code=>reply(feed(code));
  await t.run('refreshSaved()');
  assert.match(t.status(),/^全A合并历史/);
  assert.equal(t.nodes.get('paperDataGuide').hidden,true);
});

test('a failed stock pick retries that code and selects it even with the old stock retained',async()=>{
  const t=fixture();await t.open();
  t.market=()=>reply(feed('000001'));
  await t.run("loadFullDailyCode('600519')");
  assert.match(t.status(),/不符/);
  assert.equal(t.run('state.code'),'000001');
  t.market=code=>reply(feed(code));
  await t.run('refreshSaved()');
  assert.equal(t.run('state.code'),'600519');
  assert.equal(t.run('market.size'),2);
});

test('slow responses cannot replace newer picks, watchlist clicks, auth state or sources',async()=>{
  const t=fixture();await t.open();
  const pending=[];
  t.market=(code,{signal})=>new Promise(resolve=>pending.push({code,signal,resolve}));
  const first=t.run("loadFullDailyCode('600519')");
  const next=t.run("loadFullDailyCode('600036')");
  assert.equal(pending[0].signal.aborted,true);
  pending[1].resolve(reply(feed('600036')));await next;
  pending[0].resolve(reply({},401));await first;
  assert.equal(t.run('state.code'),'600036');
  assert.equal(t.run('paperAuth.required'),false);
  const last=t.run("loadFullDailyCode('600519')");
  t.nodes.get('watchlist').onclick({target:{closest:()=>({dataset:{code:'000001'}})}});
  pending[2].resolve(reply(feed('600519')));await last;
  assert.equal(t.run('state.code'),'000001');
  const late=t.run("loadFullDailyCode('600519')");
  const sina=t.run("selectPaperSource('sina')");
  pending[3].resolve(reply(feed('600519')));await late;
  assert.equal(t.nodes.get('refreshMarket').disabled,true);
  pending[4].resolve(reply(feed('600036','a','sina')));await sina;
  assert.equal(t.run('CFG.meta.mode'),'sina');
  assert.equal(t.nodes.get('fullDailyPicker').hidden,true);
});

test('response body and list deadlines are independent and unlock the terminal', async ()=>{
  const t=fixture(),timers=new Map();
  t.context.setTimeout=(fn,ms)=>{timers.set(ms,fn);return ms;};
  t.context.clearTimeout=ms=>timers.delete(ms);
  const stalled=(_, {signal})=>({ok:true,json:()=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});
  })});
  t.universe=stalled;t.market=stalled;
  const pending=t.open();
  await new Promise(resolve=>setImmediate(resolve));
  timers.get(15000)();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(t.nodes.get('fullDailyStatus').textContent,/股票名单.*超时/);
  assert.equal(t.nodes.get('refreshMarket').disabled,true);
  timers.get(20000)();await pending;
  assert.match(t.status(),/000001.*超时/);
  assert.equal(t.nodes.get('refreshMarket').disabled,false);
  assert.equal(timers.size,0);
});

test('a 401 on the feed is not erased by late stock list success', async ()=>{
  const t=fixture();let finish;
  t.market=()=>reply({},401);
  t.universe=()=>new Promise(resolve=>{finish=resolve;});
  await t.open();
  finish(reply({total:0,offset:0,records:[]}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(t.run('paperAuth.required'),true);
  assert.equal(t.nodes.get('paperLoginNotice').hidden,false);
  assert.equal(t.nodes.get('paperDataGuide').hidden,true);
  assert.match(t.status(),/登录已失效/);
});

test('portfolio defaults load missing examples on demand without changing the current chart or writing an account',async()=>{
  const t=fixture();await t.open();
  t.run("paperUX.intent='replay';bindReplayUI()");
  await t.nodes.get('portfolioDefaults').click();
  assert.deepEqual([...t.run('replayUI.portfolioSelection')],['000001','600519','600036']);
  assert.equal(t.run('state.code'),'000001');
  assert.equal(t.requests.filter(path=>path.includes('/market?')).length,3);
  assert.equal(t.stored.size,0);
});

test('strategy collection can start before its binding and first feed arrive',async()=>{
  const t=fixture();
  t.run(readFileSync(new URL('../paper-terminal/assets/js/strategy-collection.js',import.meta.url),'utf8'));
  t.market=()=>reply({error:'暂无策略行情'},409);
  await t.run("selectPaperSource('strategy-collection')");
  assert.match(t.status(),/暂无策略行情/);
  assert.equal(t.nodes.get('refreshMarket').disabled,false);
});
