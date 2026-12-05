import test from 'node:test';
import assert from 'node:assert/strict';
import {terminal} from './paper-terminal-harness.mjs';

const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
function feed(){return {meta:{mode:'sina-daily'},defaultSymbol:'000001',symbols:[{code:'000001',name:'fixture',prevClose:10,quote:{last:10,volume:100,amount:100000},day:Array.from({length:250},(_,i)=>({d:new Date(Date.UTC(2025,0,1+i)).toISOString().slice(0,10),o:10,h:11,l:9,c:10,v:100,amount:100000,turnoverRate:1.09,afterHoursVolume:5,afterHoursAmount:5000})),min:[],provenance:{daily:'sina.daily.raw',adjust:'none'}}]};}
function ready(){const t=terminal();assert.equal(t.load(feed()),true);t.flush();return t;}
const point=(t,ratio=.5)=>t.run('({clientX:state.geom.dataL+state.geom.step*state.geom.count*'+ratio+',clientY:state.geom.priceTop+20})');
const live=provider=>({day:today(),state:'available',data:{code:'000001',provider,source:provider+'.minute',adjust:'none',receivedAt:today()+'T10:01:20+08:00',sourceTime:today()+'T10:01:00+08:00',rows:[{time:today()+'T10:01:00+08:00',open:10,high:11,low:9,close:10,volume_shares:1000,amount_yuan:10000}]}});

test('hover exposes full calendar date, weekday and matching turnover, amount and after-hours units',()=>{
  const t=ready(),e=point(t);t.nodes.get('chart').handlers.mousemove(e);const html=t.nodes.get('tip').innerHTML;
  assert.match(html,/2025-\d{2}-\d{2} 星期/);assert.match(html,/成交额.*10\.00万元/);assert.match(html,/换手率.*1\.09%/);assert.match(html,/盘后量.*5手/);assert.match(html,/盘后额.*5,000\.00元/);assert.doesNotMatch(html,/NaN|undefined/);t.balanced();
});
test('optional zero is known; missing values stay unknown; invalid extras reject the entire feed',()=>{
  const t=ready(),f=feed();f.symbols[0].day[249]={...f.symbols[0].day[249],amount:null,turnoverRate:0,afterHoursVolume:null,afterHoursAmount:0};t.load(f);t.run('showTip({clientX:300,clientY:100},249,100)');
  assert.match(t.nodes.get('tip').innerHTML,/成交额.*未提供/);assert.match(t.nodes.get('tip').innerHTML,/换手率.*0\.00%/);assert.match(t.nodes.get('tip').innerHTML,/盘后量.*未提供/);assert.match(t.nodes.get('tip').innerHTML,/盘后额.*0\.00元/);
  const before=t.run('JSON.stringify(CFG)');for(const field of ['turnoverRate','afterHoursVolume','afterHoursAmount']){const bad=feed();bad.symbols[0].day[0][field]=Infinity;assert.equal(t.load(bad),false);assert.equal(t.run('JSON.stringify(CFG)'),before);}
});

test('odd-lot after-hours volume retains exact shares as two-decimal hands and shows coverage',()=>{
  const t=ready(),f=feed();f.symbols[0].day[249].afterHoursVolume=286.39;
  f.symbols[0].provenance.afterHoursCoverage={known:1,total:250};
  f.symbols[0].provenance.afterHoursSource='sina.KC_MarketDataService.getKLineData';f.symbols[0].provenance.afterHoursAsOf='2026-12-04';
  assert.equal(t.load(f),true);t.run('showTip({clientX:300,clientY:100},249,100)');
  assert.match(t.nodes.get('tip').innerHTML,/盘后量.*286\.39手/);assert.match(t.nodes.get('feedStatus').textContent,/2026盘后 1\/250根/);
  assert.match(t.nodes.get('feedDetails').innerHTML,/固定价格交易/);
});
test('weekly amount and after-hours sums retain unknown members; turnover is labeled cumulative',()=>{
  const t=ready();t.run("setTimeframe('周');draw();showTip({clientX:300,clientY:100},1,100)");
  assert.equal(t.run('state.data.bars[1].amount'),700000);assert.equal(t.run('state.data.bars[1].afterHoursVolume'),35);assert.match(t.nodes.get('tip').innerHTML,/累计换手率/);assert.match(t.nodes.get('tip').innerHTML,/ — .*星期/);
  const f=feed();f.symbols[0].day.forEach(b=>b.amount=null);t.load(f);assert.equal(t.run('state.data.bars[1].amount'),null);t.balanced();
});
test('source minute amount survives one-minute candles and line tooltips',()=>{
  const t=ready(),f=feed();f.symbols[0].min=[{t:'2025-09-07 09:31',o:10,h:11,l:9,c:10,p:10,v:100,amount:100000}];t.load(f);for(const tf of ['1分','分时']){t.run("setTimeframe('"+tf+"');draw();showTip({clientX:300,clientY:100},0,100)");assert.match(t.nodes.get('tip').innerHTML,/星期日/);assert.match(t.nodes.get('tip').innerHTML,/分钟成交额.*10\.00万元/);}t.balanced();
});
test('wheel keeps the time under left, center and right cursors within half a candle, in both directions',()=>{
  for(const ratio of [.2,.5,.8])for(const deltaY of [-120,120]){
    const t=ready();t.run('state.view.end=189;state.view.count=90;draw()');const e=point(t,ratio),anchor=t.run('state.geom.start+(('+e.clientX+'-state.geom.dataL)/state.geom.step)-.5');let prevented=false;
    t.nodes.get('chart').handlers.wheel({...e,deltaY,preventDefault(){prevented=true;}});assert.ok(prevented);
    const after=t.run('state.geom.xOf('+anchor+')'),step=t.run('state.geom.step');assert.ok(Math.abs(after-e.clientX)<=step/2+.001,`cursor moved ${after-e.clientX}`);assert.ok(t.run('state.hover>=state.geom.start&&state.hover<=state.geom.end'));t.balanced();
  }
});
test('repeated zoom stays compact, respects axes, and sparse candles have correct hover hit testing',()=>{
  const t=ready();for(let i=0;i<70;i++)t.nodes.get('chart').handlers.wheel({...point(t),deltaY:-120,preventDefault(){}});assert.ok(t.run('state.geom.step<=24'));assert.ok(t.run('state.geom.count>=Math.ceil(state.geom.plotW/24)'));
  const before=t.run('JSON.stringify(state.view)');t.nodes.get('chart').handlers.wheel({clientX:0,clientY:100,deltaY:-1,preventDefault(){throw Error('axis wheel intercepted');}});assert.equal(t.run('JSON.stringify(state.view)'),before);
  t.run("setTimeframe('年');draw()");assert.ok(t.run('state.geom.step<=24'));const event=point(t);t.nodes.get('chart').handlers.mousemove(event);assert.equal(t.run('state.hover'),0);t.nodes.get('chart').handlers.mousemove({clientX:10,clientY:100});assert.equal(t.run('state.hover'),null);t.balanced();
});

test('latest-candle control exits an old viewport without modifying the feed or account',()=>{
  const t=ready(),before=t.run('JSON.stringify({CFG,acc})');
  t.run('state.view.end=90;draw()');assert.ok(t.run('state.geom.end<200'));
  t.nodes.get('latestChart').click();assert.equal(t.run('state.geom.end'),249);
  assert.equal(t.run('JSON.stringify({CFG,acc})'),before);t.balanced();
});

test('replay progress and fixed snapshot end are distinct in the visible data status',()=>{
  const t=ready(),data=feed();data.symbols[0].provenance={...data.symbols[0].provenance,quote:'historical.replay',sourceDate:'2026-08-31',snapshotEnd:'2026-12-04'};
  t.load(data);assert.match(t.nodes.get('feedStatus').textContent,/回放日期 2026-08-31.*账户快照截至 2026-12-04/);
});
test('single-day popup zoom anchors at actual session time and restores a full day',()=>{
  const t=ready(),f=feed();f.symbols[0].min=Array.from({length:120},(_,i)=>({t:'2025-09-07 '+String(9+Math.floor((31+i)/60)).padStart(2,'0')+':'+String((31+i)%60).padStart(2,'0'),p:10,v:1,amount:1000}));t.load(f);t.run("openIntradayDialog({day:'2025-09-07'})");
  const geometry=JSON.parse(t.run('JSON.stringify(intradayView.geom)')),mx=geometry.left+(geometry.right-geometry.left)*.25;
  t.nodes.get('intradayCanvas').handlers.wheel({clientX:mx,clientY:50,deltaY:-1,preventDefault(){}});assert.equal(t.run('intradayView.window.to-intradayView.window.from'),192);assert.ok(Math.abs(t.run('intradayView.geom.x(60)')-mx)<.001);
  t.nodes.get('resetIntradayZoom').click();assert.equal(t.run('intradayView.window.to-intradayView.window.from'),240);t.balanced();
});
test('today observation fetch is per-symbol/provider and never modifies pinned feed or account',async()=>{
  const t=ready(),before=t.run('JSON.stringify({CFG,acc,view:state.view,tf:state.tf})'),requests=[];t.context.fetch=async(url,options)=>{requests.push({url,body:JSON.parse(options.body)});return {ok:true,json:async()=>live('sina')};};
  t.run('openIntradayDialog()');await t.run('refreshTodayIntraday()');assert.equal(requests.length,1);assert.deepEqual(requests[0].body,{code:'000001',provider:'sina'});assert.equal(t.run('intradayView.rows.length'),1);assert.equal(t.run('intradayView.mode'),'today');assert.equal(t.run('JSON.stringify({CFG,acc,view:state.view,tf:state.tf})'),before);assert.match(t.nodes.get('intradayNote').textContent,/不改变历史回放/);
  t.context.fetch=async()=>{throw Error('offline');};await t.run('refreshTodayIntraday()');assert.equal(t.run('intradayView.rows.length'),1);assert.match(t.nodes.get('intradayNote').textContent,/仍显示上次成功数据/);t.run('closeIntradayDialog()');for(const tick of t.intervals)tick();assert.equal(requests.length,1);t.balanced();
});
test('closing or changing sources ignores an in-flight response, and old days cannot masquerade as today',async()=>{
  const t=ready();let resolve;t.context.fetch=()=>new Promise(r=>{resolve=r;});t.run('openIntradayDialog()');const pending=t.run('refreshTodayIntraday()');t.run('closeIntradayDialog()');resolve({ok:true,json:async()=>live('sina')});await pending;assert.equal(t.run('intradayView.observation'),null);assert.equal(t.run('intradayView.rows.length'),0);
  t.run('openIntradayDialog()');t.context.fetch=async()=>({ok:true,json:async()=>({...live('sina'),day:'2020-01-01'})});await t.run('refreshTodayIntraday()');assert.equal(t.run('intradayView.rows.length'),0);assert.match(t.nodes.get('intradayNote').textContent,/日期不一致/);assert.doesNotMatch(t.nodes.get('intradayNote').textContent,/仍显示上次成功/);t.balanced();
});
