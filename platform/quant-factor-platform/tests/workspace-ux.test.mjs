import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {terminal} from './paper-terminal-harness.mjs';

const feed=()=>({meta:{mode:'tdx-history'},defaultSymbol:'000001',symbols:[{code:'000001',name:'平安银行',prevClose:10,quote:{last:10,open:10,high:11,low:9,volume:1,amount:1000},day:[{d:'2026-12-01',o:10,h:11,l:9,c:10,v:1}],min:[],depth:{asks:[],bids:[]},provenance:{quote:'historical.close',daily:'tdx.local.daily',adjust:'none',sourceDate:'2026-12-01'}}]});
test('observation shows no account/trading panel, no empty flow/tape/book, and stock list retains its own workspace',()=>{
  const t=terminal();t.load(feed());
  for(const id of ['accountSummary','executionDock','replayWorkflow','flowSection','tapeSection','bookPanel'])assert.equal(t.nodes.get(id).hidden,true,id);
  assert.match(t.nodes.get('sourceCapability').textContent,/历史收盘.*不复权/);assert.equal(t.nodes.get('watchlist').hidden,undefined);assert.equal(t.stored.size,0);
});
test('replay preparation exposes ordered workflow but cannot enable trading or write accounts',()=>{
  const t=terminal();t.load(feed());t.run("paperUX.intent='replay';renderReplayControls();");
  assert.equal(t.nodes.get('replayWorkflow').hidden,false);assert.equal(t.nodes.get('replayBegin').hidden,false);assert.equal(t.nodes.get('replayStep').hidden,true);assert.equal(t.nodes.get('executionDock').hidden,true);assert.equal(t.nodes.get('btnSubmit').disabled,true);assert.equal(t.stored.size,0);
});
test('live network depth remains visible and minute-only source offers only supported periods',()=>{
  const t=terminal(),f=feed();f.meta.mode='network';f.symbols[0].day=[];f.symbols[0].min=[{t:'2026-12-01 09:31',o:10,h:11,l:9,c:10,p:10,v:1}];f.symbols[0].depth.bids=[[9.9,1]];t.load(f);
  assert.equal(t.nodes.get('bookPanel').hidden,false);assert.equal(t.run("JSON.stringify(availableTimeframes(market.get('000001')))"),'["分时","1分"]');
  assert.equal(t.nodes.get('flowSection').hidden,true);
});
test('historical source offers daily periods and stock filter is local, no new requests',()=>{
  const t=terminal(),f=feed();f.symbols.push({...structuredClone(f.symbols[0]),code:'600519',name:'贵州茅台'});t.load(f);
  assert.equal(t.run("JSON.stringify(availableTimeframes(market.get('000001')))"),'["日","周","月","季","年"]');
  t.nodes.get('watchFilter').value='600519';t.run('buildWatchlist()');assert.equal(t.nodes.get('wlCount').textContent,'1/2 只');assert.match(t.nodes.get('watchlist').innerHTML,/贵州茅台/);assert.doesNotMatch(t.nodes.get('watchlist').innerHTML,/平安银行/);
});
test('collection keeps acquisition and history evidence in manual tasks, separate from source configuration',()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8'),paper=readFileSync(new URL('../paper-terminal/index.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/data-tdx-history="sync"|data-tdx-history="reload"/);
  const sources=html.slice(html.indexOf('id="collection-leaf-config-sources"'),html.indexOf('id="collection-leaf-config-plans"'));
  assert.match(sources,/id="source-catalog-panel"/);assert.doesNotMatch(sources,/id="tdx-history-panel"/);
  const manual=html.slice(html.indexOf('id="collection-leaf-tasks-manual"'),html.indexOf('id="collection-leaf-tasks-records"'));
  assert.match(manual,/id="tdx-history-panel"/);assert.equal((manual.match(/data-source-control="fetch"/g)||[]).length,1);
  assert.match(manual,/<details class="source-detail"><summary>查看逐股数据与来源说明/);
  assert.equal((paper.match(/data-source-control="cache"/g)||[]).length,1);assert.match(paper,/value="replay" hidden disabled/);assert.match(paper,/id="modeObserve"/);assert.match(paper,/id="modeReplay"/);
});


test('explicit mode switch prepares replay without starting an account, and returns to observation safely',async()=>{
  const t=terminal();t.context.fetch=async url=>({ok:true,json:async()=>url.endsWith('/state')?{available:false}:feed()});t.load(feed());t.run('bindReplayUI()');
  await new Promise(r=>setImmediate(r));t.nodes.get('modeReplay').click();
  assert.equal(t.nodes.get('replayWorkflow').hidden,false);assert.equal(t.nodes.get('executionDock').hidden,true);assert.equal(t.run('paperUX.intent'),'replay');
  t.nodes.get('modeObserve').click();await new Promise(r=>setImmediate(r));assert.equal(t.nodes.get('replayWorkflow').hidden,true);assert.equal(t.nodes.get('accountSummary').hidden,true);assert.equal(t.stored.size,0);
  t.run('paperUX.acquiring=true;renderReplayControls()');assert.equal(t.nodes.get('modeReplay').disabled,true);assert.equal(t.nodes.get('modeObserve').disabled,true);
});
