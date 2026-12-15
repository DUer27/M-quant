import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {collectionDailyView,collectionIssueKind,collectionCount,collectionSections} from '../assets/collection-model.js';
import {parseCollectionRoute,parseDeepLinkHash} from '../assets/view-route.js';
import {mountCollectionWorkspace} from '../assets/collection-workspace.js';

test('older successful coverage is never presented as current target-day validation',()=>{
  const view=collectionDailyView({state:'stale',expected_date:'2026-12-07',checked_date:'2026-12-04',coverage:{total:5582,fresh:5569,stale:13,failed:0},expansion:{pool_size:5582,published_size:5569,published_target:'2026-12-04'}});
  assert.equal(view.previous,true);assert.equal(view.checked,'2026-12-04');assert.equal(view.target,'2026-12-07');assert.equal(view.publishedDate,'2026-12-04');assert.equal(view.held,13);
  const active=collectionDailyView({state:'running',running:true,expected_date:'2026-12-07',checked_date:'2026-12-04'});assert.equal(active.checked,'2026-12-07');assert.equal(active.previous,false);
});

test('date gaps, source conflicts and missing fields have distinct issue labels',()=>{
  assert.equal(collectionIssueKind({data_date:'2026-12-03'},'2026-12-04'),'日期缺口');
  assert.equal(collectionIssueKind({data_date:'2026-12-04',conflicts:[{date:'2026-11-20'}]},'2026-12-04'),'来源差异');
  assert.equal(collectionIssueKind({data_date:'2026-12-04',field_complete:false},'2026-12-04'),'字段待核验');
  assert.equal(collectionIssueKind({state:'failed'},'2026-12-04'),'请求或读取失败');
  assert.equal(collectionCount(undefined),'—');assert.equal(collectionCount(0),'0');
});

test('every canonical subpage has a stable allowlisted route and old routes remain supported',()=>{
  for(const [view,sections]of Object.entries(collectionSections))for(const section of sections){const hash='#data-collection/'+view+'/'+section;assert.deepEqual(parseCollectionRoute(hash),{view,section});assert.equal(parseDeepLinkHash(hash),'data-collection');}
  assert.deepEqual(parseCollectionRoute('#data-collection/stocks'),{view:'config',section:'stocks'});
  assert.equal(parseDeepLinkHash('#data-collection/tasks/not-real'),null);assert.equal(parseDeepLinkHash('#data-collection/config/stocks/extra'),null);
});

test('collection markup keeps the native operations once and gives the table a bounded scroll area',()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8'),css=readFileSync(new URL('../assets/collection-workspace.css',import.meta.url),'utf8');
  assert.equal((html.match(/data-collection-target=/g)||[]).length,Object.keys(collectionSections).length);
  for(const name of ['prepare','review-gaps','preview','apply','detail','detail-close'])assert.equal((html.match(new RegExp('data-stock-library="'+name+'"','g'))||[]).length,1,name);
  assert.match(html,/stock-config-editor/);assert.match(html,/数据总览/);assert.match(html,/data-center-host="consumers"/);
  assert.match(css,/max-height:360px/);assert.doesNotMatch(css,/\bzoom\s*:|transform:\s*scale/);
});

test('workspace refresh is read-only, escapes evidence, and preserves counts when a request fails',async()=>{
  const nodes=new Map(),root={querySelector(selector){const key=selector.match(/"([^"]+)"/)[1];if(!nodes.has(key))nodes.set(key,{textContent:'',innerHTML:''});return nodes.get(key);}};
  let fail=false,visible=true;const calls=[];
  const status={state:'partial',checked_date:'2026-12-04',expected_date:'2026-12-04',coverage:{total:2,fresh:1,stale:1,failed:0},expansion:{pool_size:2,published_size:1,published_target:'2026-12-04'},recent_failures:[{code:'920001',name:'<img src=x>',data_date:'2026-12-04',conflicts:[{date:'2026-11-20',reason:'price mismatch'}]}]};
  const ui=mountCollectionWorkspace({root,isVisible:()=>visible,setPoll:()=>0,fetcher:async(url,options)=>{calls.push({url,options});return{ok:!fail,status:fail?503:200,json:async()=>url.includes('all-market')?status:{ok:true}};}});
  await ui.refresh();assert.equal(nodes.get('asset-published').textContent,'1 只');assert.match(nodes.get('quality-rows').innerHTML,/来源差异/);assert.match(nodes.get('quality-rows').innerHTML,/&lt;img/);assert.doesNotMatch(nodes.get('quality-rows').innerHTML,/<img/);
  ui.acceptDaily({...status,state:'running',running:true,expected_date:'2026-12-07',coverage:{total:2,processed:1,fresh:1,stale:0,failed:0},recent_failures:[]});
  assert.match(nodes.get('daily-progress').textContent,/已检查 1 \/ 2/);assert.match(nodes.get('daily-held').textContent,/已发现异常 0/);assert.match(nodes.get('daily-dates').textContent,/本轮核验目标：2026-12-07/);
  assert.match(nodes.get('quality-rows').innerHTML,/未检查股票不能当作通过/);
  fail=true;await ui.refresh();assert.equal(nodes.get('asset-published').textContent,'1 只');assert.match(nodes.get('quality-note').textContent,/保留此前显示/);
  const before=calls.length;visible=false;await ui.refresh();assert.equal(calls.length,before);assert.ok(calls.every(call=>!call.options.method));
});
