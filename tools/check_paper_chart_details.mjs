// Read saved real histories through the production adapter and served UI scripts.
// No collection, account writes, or simulated orders are performed by this check.
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {createPaperMarket} from '../platform/quant-factor-platform/paper-market.mjs';
import {createPaperIntraday} from '../platform/quant-factor-platform/paper-intraday.mjs';
import {newReplay,replayView} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),feed=createPaperMarket({projectRoot:root}).get('sina-daily'),t=terminal();
assert.equal(t.load(feed),true);t.flush();const accountBefore=t.run('JSON.stringify(acc)'),rows=[];
for(const s of feed.symbols){
  t.context.code=s.code;t.run("setSymbol(code);setTimeframe('日');draw();showTip({clientX:400,clientY:100},state.data.bars.length-1,100)");
  const last=s.day.at(-1);assert.equal(t.run('state.data.bars.at(-1).amount'),last.amount);assert.equal(t.run('state.data.bars.at(-1).turnoverRate'),last.turnoverRate);assert.match(t.nodes.get('tip').innerHTML,/星期/);assert.match(t.nodes.get('tip').innerHTML,/盘后量.*未提供/);
  for(const tf of ['周','月','季','年']){
    t.context.tf=tf;t.run('setTimeframe(tf);draw()');const start=t.run('dayKey(state.data.bars.at(-1).date)'),period=s.day.filter(b=>b.d>=start);assert.ok(Math.abs(t.run('state.data.bars.at(-1).amount')-period.reduce((n,b)=>n+b.amount,0))<.01);
  }
  rows.push({code:s.code,date:last.d,bars:s.day.length,amount:last.amount,turnoverRate:last.turnoverRate});
}
for(const ratio of [.2,.5,.8]){
  t.run("setTimeframe('日');state.view.count=90;state.view.end=199;draw()");const geom=t.run('state.geom'),x=geom.dataL+ratio*geom.step*geom.count,anchor=geom.start+(x-geom.dataL)/geom.step-.5;
  t.nodes.get('chart').handlers.wheel({clientX:x,clientY:geom.priceTop+10,deltaY:-120,preventDefault(){}});assert.ok(Math.abs(t.run('state.geom').xOf(anchor)-x)<=t.run('state.geom.step')/2+.001);
}
assert.equal(t.run('JSON.stringify(acc)'),accountBefore);assert.equal(t.stored.size,0);t.balanced();
const symbol=feed.symbols[0],snapshot=newReplay(symbol,{today:new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date())}),visible=replayView(snapshot).feed.symbols[0];
assert.equal(visible.day.at(-1).turnoverRate,symbol.day.find(b=>b.d===visible.day.at(-1).d).turnoverRate);
const current=createPaperIntraday({projectRoot:root}).status(symbol.code,'sina');
const report={ok:true,at:new Date().toISOString(),stocks:rows.length,bars:rows.reduce((n,r)=>n+r.bars,0),dates:[...new Set(rows.map(r=>r.date))],stocksWithAmount:rows.filter(r=>r.amount!=null).length,stocksWithTurnover:rows.filter(r=>r.turnoverRate!=null).length,periodAmountAggregationPassed:true,cursorAnchoredZoomPassed:true,newSnapshotKeepsExtras:true,ledgerUnchanged:true,ordersCreated:0,todayMinute:{code:symbol.code,state:current.state,count:current.data?.rows.length||0,sourceTime:current.data?.sourceTime||null},sample:rows.find(r=>r.code==='000001')};
const directory=join(root,'outputs/live-market-data/qa/paper-chart-details-20261203');mkdirSync(directory,{recursive:true});writeFileSync(join(directory,'selfcheck.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
