import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { terminal } from './paper-terminal-harness.mjs';
const root = new URL('../paper-terminal/',import.meta.url);
const bar={d:'2026-12-01',o:9,h:11,l:8,c:10,v:12,amount:12000};
const feed=(mode='tdx')=>({meta:{mode,sourceRevision:1,poolVersion:3,executionAllowed:true},defaultSymbol:'000001',symbols:[{code:'000001',name:'test',prevClose:9,quote:{last:10,open:9,high:11,low:8,volume:12,amount:12000},day:[{...bar}],min:[],depth:{bids:[[9.99,null]]},provenance:{sourceDate:'2026-12-01',receivedAt:'2026-12-01T16:00:00+08:00'}}]});

test('bundled scripts start with a single TDX daily bar and missing minute/flow data',()=>{
  const t=terminal();assert.equal(t.load(feed()),true);t.flush();t.run("setTimeframe('分时')");t.balanced();assert.equal(t.run('state.data'),null);assert.match(t.nodes.get('legend').textContent,/未提供/);assert.ok(t.nodes.get('btnSubmit').disabled);assert.ok(t.nodes.get('btnFlat').disabled);assert.match(t.nodes.get('bookBody').innerHTML,/--/);assert.match(t.nodes.get('nets').innerHTML,/未提供/);
});
test('strict atomic feed rejection leaves previous quote, selection and account intact',()=>{
  const t=terminal();t.load(feed());const before=t.run('JSON.stringify(CFG)');
  for(const change of [x=>x.symbols[0].day[0].h=7,x=>x.symbols[0].quote.last=0,x=>x.symbols[0].min=[{t:'bad',p:10,v:1}],x=>x.symbols.push({...x.symbols[0]}),x=>x.symbols[0].quote.amount=Infinity]) {
    const bad=feed();change(bad);t.context.data=bad;assert.equal(t.run('applyFeed(data).ok'),false);assert.equal(t.run('JSON.stringify(CFG)'),before);
  }
});
test('source minute OHLC survives intact; sampled prices cannot generate minute candles or fake averages',()=>{
  const t=terminal(), f=feed('network');f.symbols[0].day=[];f.symbols[0].min=[{t:'2026-12-01 09:31',o:9,h:11,l:8,c:10,p:10,v:12,amount:12000}];t.load(f);t.flush();
  assert.equal(t.run('state.data.bars[0].o'),9);assert.equal(t.run('state.data.bars[0].h'),11);assert.equal(t.run('state.data.bars[0].l'),8);assert.equal(t.run('state.data.bars[0].c'),10);
  assert.equal(t.run("market.get('000001').mins[0].avg"),10);
  f.symbols[0].min=[{t:'2026-12-01 09:31',p:10,v:12}];t.load(f);assert.equal(t.run('state.data'),null);t.run("setTimeframe('分时');draw()");assert.equal(t.run('state.data.points[0].avg'),null);t.balanced();
});
test('minute order, conflicts and holes remain explicit and single-point/empty views draw with finite coordinates',()=>{
  const t=terminal(),f=feed('network');const point={t:'2026-12-01 09:31',p:10,v:1};f.symbols[0].min=[{...point,t:'2026-12-01 09:34'},point];t.load(f);t.run("setTimeframe('分时')");t.flush();assert.equal(t.run('state.data.points[0].label'),'2026-12-01 09:31');assert.equal(t.run('state.data.splits[0]'),1);
  f.symbols[0].min=[point,{...point,p:9}];t.context.data=f;assert.equal(t.run('applyFeed(data).ok'),false);t.balanced();
});
test('observation gate blocks buttons, keyboard function, matching, direct fills and flattening even if feed claims execution allowed',()=>{
  const t=terminal();t.load(feed());const before=t.run('JSON.stringify(acc)');
  t.run("submitOrder();matchOrders();executeFill({code:'000001'},10,100,'now');flatAll();setSide('sell');");
  assert.equal(t.run('JSON.stringify(acc)'),before);assert.equal(t.stored.size,0);assert.ok(t.nodes.get('btnSubmit').disabled);assert.equal(t.run('EXECUTION_ALLOWED'),false);
});
test('refresh and source switches retain account and view; regression is rejected and import cannot rewrite engine',()=>{
  const t=terminal(),f=feed();f.symbols.push({...structuredClone(f.symbols[0]),code:'600519'});t.load(f);t.run("setSymbol('600519');state.view.end=0;state.view.count=36;acc.cash=12345;els.inpPrice.value='8.88';els.inpQty.value='200';");
  f.symbols[0].quote.last=9.5;f.engine={initialCash:1};t.load(f);assert.equal(t.run('state.code'),'600519');assert.equal(t.run('state.view.end'),0);assert.equal(t.run('state.view.count'),36);assert.equal(t.run('acc.cash'),12345);assert.equal(t.nodes.get('inpPrice').value,'8.88');assert.equal(t.nodes.get('inpQty').value,'200');assert.equal(t.run('ENGINE.initialCash'),1000000);
  f.symbols[1].provenance.sourceDate='2026-11-30';assert.equal(t.load(f),false);assert.match(t.nodes.get('feedStatus').textContent,/倒退/);assert.equal(t.run('state.code'),'600519');
  const h=feed('history');t.load(h);assert.equal(t.run('acc.cash'),12345);t.balanced();
});
test('saved data refresh reads only local GET endpoint and leaves ledger unchanged',async()=>{
  const t=terminal(),requests=[];t.context.fetch=async(url,opt)=>{requests.push({url,opt});return{ok:true,json:async()=>feed()};};
  await t.run('refreshSaved()');assert.equal(requests.length,1);assert.equal(requests[0].url,'/paper/api/market?source=sina');assert.equal(requests[0].opt.method,undefined);assert.equal(t.stored.size,0);
  t.context.fetch=async()=>{throw Error('offline');};await t.run('refreshSaved()');assert.equal(t.run('market.size'),1);assert.match(t.nodes.get('feedStatus').textContent,/上次成功数据/);
});
test('HTML and script asset names exist and do not include external dependencies',()=>{
  const html=readFileSync(new URL('index.html',root),'utf8');for(const [,path] of html.matchAll(/(?:src|href)="(assets\/[^"]+)"/g))assert.ok(readFileSync(new URL(path,root)).length);assert.doesNotMatch(html,/<script[^>]+src="https?:/);
});

test('changing sources chooses a supported chart without resetting account',()=>{
  const t=terminal();t.load(feed());t.run("state.view.end=0;acc.cash=4321;");
  const n=feed('network');n.symbols[0].day=[];n.symbols[0].min=[{t:'2026-12-01 09:31',o:9,h:11,l:8,c:10,v:12}];t.load(n);
  assert.equal(t.run('state.tf'),'1分');assert.equal(t.run('state.view.end'),null);assert.equal(t.run('acc.cash'),4321);
  t.load(feed('history'));assert.equal(t.run('state.tf'),'日');assert.equal(t.run('acc.cash'),4321);
});

function minuteFixture() {
  const f = feed('network');
  f.symbols[0].min=Array.from({length:238},(_,i)=>{const minute=i<119?571+i:780+i-119,time=String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');return {t:'2026-12-01 '+time,o:4.27,h:4.28,l:4.26,c:4.27,v:i+1,amount:100};});
  f.symbols[0].day = [];
  f.symbols[0].quote = {last:4.27,open:4.27,high:4.28,low:4.26,volume:1,amount:100};
  return f;
}

test('minute candles fit the latest bars first and keep a full trading session one click away',()=>{
  const t = terminal();
  assert.equal(t.load(minuteFixture()),true);
  t.run("setTimeframe('1分');measure();draw()");
  assert.equal(t.run('state.geom.end'),237);
  assert.equal(t.run('state.geom.count'),75);
  assert.ok(t.run('state.geom.step >= 11'));
  assert.match(t.nodes.get('minuteChartNote').textContent,/75\/238根/);
  assert.match(t.nodes.get('legend').innerHTML,/开 .*4\.27/);
  assert.doesNotMatch(t.nodes.get('legend').innerHTML,/MA5/);
  t.nodes.get('minuteMA').click();
  assert.match(t.nodes.get('legend').innerHTML,/MA5 4\.270/);
  assert.equal(t.nodes.get('minuteMA')['aria-pressed'],'true');
  t.nodes.get('minuteSession').click();
  assert.equal(t.run('state.geom.count'),238);assert.equal(t.run('state.geom.start'),0);assert.equal(t.run('state.data.bars[0].o'),4.27);assert.equal(t.run('state.data.bars[0].h'),4.28);assert.equal(t.run('state.data.bars[0].v'),1);assert.equal(t.run('state.data.bars.at(-1).v'),238);
  assert.equal(t.run('candleDirection({o:4.27,c:4.27},4.27)'),0);assert.equal(t.run('candleDirection({o:4.27,c:4.27},4.26)'),1);assert.equal(t.run('candleDirection({o:4.27,c:4.27},4.28)'),-1);
  const axis=JSON.parse(t.run('JSON.stringify(minutePriceScale(4.26,4.30,.01))'));
  assert.ok(axis.min<4.26 && axis.max>4.30);
  assert.deepEqual(axis.ticks,[4.26,4.27,4.28,4.29,4.30]);
  assert.equal(new Set(axis.ticks.map(p=>p.toFixed(2))).size,axis.ticks.length);
  const flat=JSON.parse(t.run('JSON.stringify(minutePriceScale(4.29,4.29))'));
  assert.ok(flat.min<4.29 && flat.max>4.29 && flat.ticks.includes(4.29));
  assert.match(t.nodes.get('minuteChartNote').textContent,/238\/238根/);t.run("setTimeframe('分时');draw()");assert.equal(t.nodes.get('minuteChartNote').hidden,true);t.balanced();
  assert.equal(t.nodes.get('minuteTools').hidden,true);
});

test('1-minute rendering shows the doji stroke, real body and centred wick on a scaled display',()=>{
  const t=terminal(), f=minuteFixture();
  Object.assign(f.symbols[0].min.at(-1),{o:4.27,c:4.28,h:4.29,l:4.26});
  t.nodes.get('chartBody').getBoundingClientRect=()=>({width:715,height:392,left:0,top:0});
  t.context.window.devicePixelRatio=1.25;
  assert.equal(t.load(f),true);
  t.calls.length=0;
  t.run('measure();draw()');
  const geom=t.run('state.geom');
  assert.equal(geom.count,58);
  const rects=t.calls.filter(([op,x,y,w])=>op==='rect' && y>=geom.priceTop && y<geom.priceBot && w<geom.step);
  const at=i=>rects.filter(([,x,,w])=>Math.abs(x+w/2-geom.xOf(i))<.6);
  const doji=at(236), up=at(237);
  assert.ok(doji.some(([,,y,w,h])=>w>=7 && h>=1.5 && Math.abs(y+h/2-geom.yOf(4.27))<1));
  assert.ok(up.some(([,,y,w,h])=>w>=7 && Math.abs(y-geom.yOf(4.28))<1 && Math.abs(y+h-geom.yOf(4.27))<1));
  assert.equal(up.filter(([,,,w])=>w<2).length,2);
  assert.ok(t.calls.some(([op,text])=>op==='fillText' && /MACD.*DIF -?\d+\.\d{4}/.test(text)));
  t.run('state.ui.hollow=true');
  t.calls.length=0;
  t.run('draw()');
  assert.ok(!t.calls.some(([op,x,y,w,h])=>op==='rect' && x>geom.xOf(237)-2 && w<2 && y<geom.yOf(4.28) && y+h>geom.yOf(4.27)));
  t.balanced();
});

test('minute zoom survives a feed refresh, reset follows width and session stays on a single date',()=>{
  const t=terminal(), f=minuteFixture();
  const handlers = {};
  t.context.window.addEventListener = (name, handler) => { handlers[name] = handler; };
  const rows=f.symbols[0].min;
  rows.push(...rows.slice(0,10).map(r=>({...r,t:r.t.replace('12-01','12-02')})));
  assert.equal(t.load(f),true);
  t.nodes.get('minuteSession').click();
  assert.equal(t.run('state.geom.count'),10);
  assert.equal(t.run('state.geom.start'),238);
  assert.match(t.nodes.get('minuteChartNote').textContent,/12-02 09:31 – 09:40/);
  t.nodes.get('minuteRecent').click();
  const chart=t.nodes.get('chart');
  chart.handlers.mousedown({clientX:410});
  handlers.mousemove({clientX:650});
  handlers.mouseup();
  assert.ok(t.run('state.geom.end<238'));
  assert.ok(t.nodes.get('legend').innerHTML.includes(t.run('state.data.labels[state.geom.end].slice(-5)')));
  assert.equal(t.nodes.get('minuteRecent')['aria-pressed'],'false');
  chart.handlers.wheel({deltaY:-120,clientX:410,clientY:80,preventDefault(){}});
  const selected=t.run('JSON.stringify([state.geom.start,state.geom.end])');
  assert.ok(t.run('state.geom.count<75'));
  assert.equal(t.load(f),true);
  t.flush();
  assert.equal(t.run('JSON.stringify([state.geom.start,state.geom.end])'),selected);
  t.nodes.get('chartBody').getBoundingClientRect=()=>({width:510,height:420,left:0,top:0});
  t.run('measure()');
  chart.handlers.dblclick();
  assert.equal(t.run('state.geom.count'),40);
  assert.equal(t.run('state.geom.end'),247);
  assert.equal(t.nodes.get('minuteRecent')['aria-pressed'],'true');
  assert.equal(t.nodes.get('tip').style.display,'none');
  t.balanced();
});
