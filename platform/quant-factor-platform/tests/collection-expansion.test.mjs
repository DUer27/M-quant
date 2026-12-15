import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mountCollectionExpansion} from '../assets/collection-expansion.js';

function fixture(){
  const fields=new Map(),polls=[],calls=[];
  const field=name=>{if(!fields.has(name))fields.set(name,{textContent:'—',addEventListener(_name,fn){this.click=fn;}});return fields.get(name);};
  const root={dataset:{},querySelector:s=>field(s.match(/"([^"]+)"/)[1])};
  let visible=true,fail=false,opened=0,status={state:'ready',checked_date:'2026-12-04',expected_date:'2026-12-04',run_id:'ready-run',stage_size:500,coverage:{fresh:500,total:500},expansion:{initial_size:50,pool_size:500,added_size:450,published_size:500,published_target:'2026-12-04'}};
  const ui=mountCollectionExpansion({root,isVisible:()=>visible,onOpen:()=>opened++,setPoll:fn=>{polls.push(fn);return 1;},fetcher:async(url,options)=>{calls.push({url,options});if(fail)throw Error('offline');return{ok:true,json:async()=>status};}});
  return {ui,field,root,polls,calls,opened:()=>opened,setVisible:value=>visible=value,setStatus:value=>status=value,setFailure:()=>fail=true,flush:()=>new Promise(r=>setImmediate(r))};
}

test('expansion counters show current pool, explicitly based growth, and actual simulation publication',async()=>{
  const f=fixture();await f.flush();
  assert.equal(f.field('pool').textContent,'500 只');assert.equal(f.field('added').textContent,'+450 只');
  assert.equal(f.field('baseline').textContent,'初始 50 只 → 当前 500 只');assert.equal(f.field('published').textContent,'500 只');
  assert.equal(f.field('verified').textContent,'已保存核验通过 500 / 500 只 · 2026-12-04');assert.match(f.field('target').textContent,/2026-12-04/);
  assert.match(f.field('note').textContent,/100 只/);assert.ok(f.calls.every(c=>c.url==='/market-data-api/all-market'&&!c.options.method));
});
test('future expansion updates targets without presenting uncompleted targets as published records',async()=>{
  const f=fixture();await f.flush();f.setStatus({state:'running',expected_date:'2026-12-07',run_id:'pending-run',stage_size:1000,coverage:{fresh:600,total:1000},expansion:{initial_size:50,pool_size:1000,added_size:950,published_size:500,published_target:'2026-12-04'}});await f.polls[0]();
  assert.equal(f.field('pool').textContent,'1,000 只');assert.equal(f.field('published').textContent,'500 只');
  assert.equal(f.field('state').textContent,'日K核验中');assert.equal(f.field('verified').textContent,'已保存核验通过 600 / 1,000 只 · 2026-12-07');
});
test('hidden collection pages stop reading, and the detail button only opens the existing daily tab',async()=>{
  const f=fixture();await f.flush();const count=f.calls.length;f.setVisible(false);await f.polls[0]();assert.equal(f.calls.length,count);
  f.field('details').click();assert.equal(f.opened(),1);assert.equal(f.calls.length,count);
});
test('CSI 500 reports the current member count separately from all historical securities',async()=>{
  const f=fixture();await f.flush();
  const show=async csi500=>{f.setStatus({state:'ready',csi500});await f.ui.refresh();return f.field('csi500').textContent;};
  assert.ok((await show({state:'collecting',processed:30,total:550})).includes('30 / 550'));
  assert.match(await show({state:'ready',through:'2026-12-14',sessions:20,members:500,suspended:1,st:0,benchmarkDays:260}),/2026-12-14.*20 个交易日.*500 只.*停牌 1 只.*260 日/);
  assert.match(await show({state:'failed',through:'2026-12-11'}),/等待重试.*2026-12-11/);
});
test('failed status reads retain previous counters and disclose that refresh failed',async()=>{
  const f=fixture();await f.flush();f.setFailure();await f.ui.refresh();assert.equal(f.field('pool').textContent,'500 只');
  assert.equal(f.field('published').textContent,'500 只');assert.equal(f.root.dataset.state,'stale');assert.match(f.field('note').textContent,/保留上次/);
});
test('expansion overview sits above tab-specific controls and has unique native labels',()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  assert.ok(html.indexOf('id="collection-expansion"')<html.indexOf('id="collection-source-controls"'));
  for(const label of ['当前日 K 获取池','较初始扩展','已同步模拟盘','查看日K任务'])assert.ok(html.includes(label),label);
  assert.equal([...html.matchAll(/id="collection-expansion"/g)].length,1);
});
