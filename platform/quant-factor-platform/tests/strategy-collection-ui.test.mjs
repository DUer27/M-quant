import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {terminal} from './paper-terminal-harness.mjs';

test('strategy observation identifies its current pool and hides old-account charts until the new feed arrives',()=>{
  const t=terminal();t.run(readFileSync(new URL('../paper-terminal/assets/js/strategy-collection.js',import.meta.url),'utf8'));
  t.context.binding={ready:true,enabled:true,poolRevision:'one',targetCount:1,accountName:'当前策略',collector:{automaticEnabled:true}};
  t.context.data={meta:{mode:'strategy-collection',source:'策略行情',poolVersion:'strategy-one',strategyCollection:t.context.binding,coverage:{total:1,daily:1,minutes:1,freshMinutes:0}},symbols:[{code:'000001',name:'测试',prevClose:10,quote:{last:11,open:10,high:11,low:10,volume:1,amount:100},day:[{d:'2026-12-11',o:10,h:11,l:10,c:11,v:1}],min:[],depth:{asks:[],bids:[]},provenance:{adjust:'none',sourceDate:'2026-12-11'}}]};
  t.run("strategyCollectionUI.binding=binding;bridge.source='strategy-collection';start(data);");
  assert.equal(t.nodes.get('paperApp').dataset.strategySource,'true');assert.equal(t.nodes.get('paperApp').dataset.strategyWaiting,'false');assert.match(t.nodes.get('strategyCollectionStatus').textContent,/时效合格 0只/);
  t.run("strategyCollectionUI.binding={...binding,poolRevision:'two',accountName:'新策略'};renderStrategyCollectionSource();");
  assert.equal(t.nodes.get('paperApp').dataset.strategyWaiting,'true');assert.match(t.nodes.get('strategyCollectionTitle').textContent,/新策略/);
  t.run("bridge.source='a-share-unified';renderStrategyCollectionSource();");assert.equal(t.nodes.get('strategyCollectionControls').hidden,true);assert.equal(t.nodes.get('paperApp').dataset.strategyWaiting,'false');assert.equal(t.stored.size,0);
});
