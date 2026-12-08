import test from 'node:test';
import assert from 'node:assert/strict';
import {terminal} from './paper-terminal-harness.mjs';
import {newReplay,replayOrder,stepReplay,replayView} from '../paper-replay.mjs';
function account(){return newReplay({code:'000001',name:'隔离测试',provenance:{daily:'mquant.unified.daily.raw',adjust:'none'},day:Array.from({length:110},(_,i)=>({d:new Date(Date.UTC(2026,7,1+i)).toISOString().slice(0,10),o:10,h:11,l:9,c:10,v:100000,amount:100000000}))},{today:'2026-12-01',startDate:'2026-09-29',id:'11111111-1111-4111-8111-111111111111',timestamp:'fixture'});}
function apply(t,state){t.context.sample=replayView(state);t.run('applyReplay(sample)');t.flush();}
function setup(state=account()){const t=terminal({tradePoints:true});apply(t,state);return t;}
test('新空账户明确没有成交，实际成交点与明细不再保持假勾选',()=>{
  const t=setup();assert.match(t.nodes.get('tradePointHint').textContent,/尚无委托和实际成交/);assert.equal(t.nodes.get('tradePointShow').checked,false);assert.equal(t.nodes.get('tradePointShow').disabled,true);assert.equal(t.nodes.get('tradePointExpand').checked,false);assert.equal(t.nodes.get('tradePointExpand').disabled,true);assert.equal(t.nodes.get('tradePointExpandLabel').hidden,true);assert.equal(t.nodes.get('tradePointPrev').hidden,true);assert.equal(t.run('nativeTradePoints.hits.length'),0);t.balanced();
});
test('复现六笔失效委托：显示实际未成交原因，查看委托只切表格不修改账户',()=>{
  let state=account();for(let i=0;i<6;i++)state=replayOrder(state,{side:'buy',price:9.5,qty:100,id:'expired-'+i});state=stepReplay(state);
  const t=setup(state),before=t.run('JSON.stringify(replayUI.current)');assert.match(t.nodes.get('tradePointHint').textContent,/6笔委托.*尚无实际成交.*已失效.*未满足限价/);assert.equal(t.nodes.get('tradePointOrders').hidden,false);assert.match(t.nodes.get('tradePointOrders').textContent,/6/);t.nodes.get('tradePointOrders').click();assert.equal(t.run('state.tab'),'ord');assert.equal(t.run('replayUI.orderFilter.symbol'),'000001');assert.equal(t.run('replayUI.showArchivedOrders'),true);assert.equal(t.run('JSON.stringify(replayUI.current)'),before);assert.equal(t.stored.size,0);assert.equal(t.run('nativeTradePoints.hits.length'),0);t.balanced();
});
test('账户从无成交到有成交时启用真实标记，定位会恢复被隐藏的成交点',()=>{
  let state=account();const t=setup(state);state=stepReplay(replayOrder(state,{side:'buy',price:10,qty:100,id:'buy'}));apply(t,state);assert.equal(t.nodes.get('tradePointShow').disabled,false);assert.equal(t.nodes.get('tradePointShow').checked,true);assert.equal(t.run('nativeTradePoints.hits.length'),1);
  t.nodes.get('tradePointShow').handlers.change({target:{checked:false}});assert.equal(t.run('nativeTradePoints.hits.length'),0);assert.match(t.nodes.get('tradePointHint').textContent,/已隐藏/);t.nodes.get('tradePointLocate').click();assert.equal(t.nodes.get('tradePointShow').checked,true);assert.equal(t.run('nativeTradePoints.hits.length'),1);assert.equal(t.nodes.get('tradePointDetail').hidden,false);t.balanced();
});
test('在最新K线缩放后推进回放继续跟随；主动查看旧区间则保留并显示日期差别',()=>{
  let state=account();const t=setup(state);t.run('state.view.count=40;state.view.end=state.geom.end;draw()');const before=t.run('state.data.bars.length');state=stepReplay(state);apply(t,state);assert.equal(t.run('state.data.bars.length'),before+1);assert.equal(t.run('state.view.end'),null);assert.equal(t.run('state.geom.end'),before);
  t.run('state.view.end=40;draw()');const end=t.run('dayKey(state.data.bars[state.geom.end].date)');state=stepReplay(state);apply(t,state);assert.equal(t.run('state.view.end'),40);assert.equal(t.run('dayKey(state.data.bars[state.geom.end].date)'),end);assert.match(t.nodes.get('tradePointRange').textContent,/较早区间/);assert.equal(t.nodes.get('tradePointLatest').hidden,false);t.nodes.get('tradePointLatest').click();assert.equal(t.run('state.view.end'),null);assert.equal(t.run('dayKey(state.data.bars[state.geom.end].date)'),replayView(state).date);assert.equal(t.nodes.get('tradePointLatest').hidden,true);t.balanced();
});
test('当前窗口未包含历史成交时明确提示并提供最近成交定位',()=>{
  let state=stepReplay(replayOrder(account(),{side:'buy',price:10,qty:100,id:'buy'}));const t=setup(state);t.run('state.view.count=38;state.view.end=40;draw()');assert.equal(t.run('nativeTradePoints.hits.length'),0);assert.match(t.nodes.get('tradePointHint').textContent,/当前区间没有成交点/);t.nodes.get('tradePointLocate').click();assert.equal(t.run('nativeTradePoints.hits.length'),1);assert.match(t.nodes.get('tradePointDetail').innerHTML,/buy/);t.balanced();
});
