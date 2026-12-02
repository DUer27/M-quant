import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperReplay} from '../paper-replay.mjs';
function fixture(fn,{portfolio=false}={}) {
  const root=mkdtempSync(join(tmpdir(),'paper-manage-'));
  const symbols=['000001','600036'].map((code,k)=>({code,name:'fixture'+k,provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:45},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10+k*10,h:11+k*10,l:9+k*10,c:10+k*10,v:1000000,amount:100000000}))}));
  const options={projectRoot:root,market:{get:()=>({symbols})},now:()=>new Date('2026-12-01T04:00:00Z')},api=createPaperReplay(options);
  const initial=api.begin({source:'tdx-history',...(portfolio?{codes:symbols.map(s=>s.code)}:{code:'000001'}),start_date:'2026-10-21'});
  const act=b=>api.action({...b,id:api.status().id,expected_revision:api.status().revision});
  const file=()=>join(root,'outputs/live-market-data/paper-replay',initial.id+'.json');
  try{fn({api,act,file,options});}finally{rmSync(root,{recursive:true,force:true});}
}
test('amend is atomic cancel-and-replace with exact new reservation and immutable original price/qty',()=>fixture(f=>{
  let v=f.act({action:'order',side:'buy',price:10,qty:100}),id=v.orders[0].id;
  v=f.act({action:'amend-order',order_id:id,price:10.1,qty:200});const old=v.orders.find(o=>o.id===id),next=v.orders[0];
  assert.equal(old.status,'已撤单');assert.equal(old.qty,100);assert.equal(old.price,10);assert.equal(old.reserve,0);assert.equal(old.replacementOrderId,next.id);assert.equal(next.replacesOrderId,id);assert.equal(next.qty,200);assert.equal(v.reservedCash,next.reserve);assert.equal(v.trades.length,0);assert.equal(v.integrity.ok,true);
}));
test('failed price/lot/funds amendment preserves original file and reservation byte for byte',()=>fixture(f=>{
  let v=f.act({action:'order',side:'buy',price:10,qty:100});const id=v.orders[0].id,before=readFileSync(f.file(),'utf8');
  for(const body of [{price:99,qty:100},{price:10,qty:101},{price:10,qty:1000000},{price:10,qty:100}]){assert.throws(()=>f.act({action:'amend-order',order_id:id,...body}));assert.equal(readFileSync(f.file(),'utf8'),before);}
}));
test('amend loses FIFO priority and cannot modify completed or strategy-origin orders',()=>fixture(f=>{
  let v=f.act({action:'order',side:'buy',price:10,qty:100}),first=v.orders[0].id;v=f.act({action:'order',side:'buy',price:10,qty:100});const second=v.orders[0].id;
  v=f.act({action:'amend-order',order_id:first,price:10,qty:200});const amended=v.orders[0].id;v=f.act({action:'step'});assert.deepEqual([...v.trades].reverse().map(t=>t.id),[second,amended]);
  assert.throws(()=>f.act({action:'amend-order',order_id:amended,price:10,qty:100}),/待成交/);
  v=f.act({action:'order',side:'buy',price:10,qty:100});const file=f.file(),raw=JSON.parse(readFileSync(file,'utf8'));raw.orders[0].strategyId='example';writeFileSync(file,JSON.stringify(raw));
  assert.throws(()=>f.act({action:'amend-order',order_id:v.orders[0].id,price:10,qty:200}),/策略委托/);
}));
test('deleting pending cancels and releases reservation; restoring only shows cancelled record',()=>fixture(f=>{
  let v=f.act({action:'order',side:'buy',price:10,qty:100}),id=v.orders[0].id;
  v=f.act({action:'archive-order',order_id:id});assert.equal(v.orders[0].archived,true);assert.equal(v.orders[0].status,'已撤单');assert.equal(v.reservedCash,0);assert.equal(v.cash,v.initialCash);
  v=f.act({action:'restore-order',order_id:id});assert.equal(v.orders[0].archived,false);assert.equal(v.orders[0].status,'已撤单');assert.equal(v.reservedCash,0);v=f.act({action:'step'});assert.equal(v.trades.length,0);assert.equal(v.integrity.ok,true);
}));
test('deleting/restoring filled history preserves trades, cash, holdings and exported reconciliation',()=>fixture(f=>{
  f.act({action:'order',side:'buy',price:10,qty:100});let v=f.act({action:'step'}),id=v.orders[0].id;const {cash,position,trades,flows}=v;
  v=f.act({action:'archive-order',order_id:id});assert.equal(v.orders[0].archived,true);assert.equal(v.orders[0].status,'已成交');assert.equal(v.cash,cash);assert.deepEqual(v.position,position);assert.deepEqual(v.trades,trades);assert.deepEqual(v.flows,flows);
  assert.equal(f.api.exportAccount().account.orders[0].archived,true);assert.equal(f.api.exportAccount().integrity.ok,true);v=f.act({action:'restore-order',order_id:id});assert.equal(v.cash,cash);assert.equal(v.orders[0].archived,false);
}));
test('portfolio amendments respect other symbols cash and cannot change the original security/side',()=>fixture(f=>{
  f.act({action:'order',code:'600036',side:'buy',price:20,qty:40000});let v=f.act({action:'order',code:'000001',side:'buy',price:10,qty:100}),id=v.orders[0].id;
  const before=readFileSync(f.file(),'utf8');assert.throws(()=>f.act({action:'amend-order',order_id:id,price:10,qty:30000}),/资金不足/);assert.equal(readFileSync(f.file(),'utf8'),before);
  assert.throws(()=>f.act({action:'amend-order',order_id:id,code:'600036',side:'sell',price:10,qty:200}),/不能改变/);
  v=f.act({action:'amend-order',order_id:id,price:10,qty:200});assert.equal(v.orders[0].code,'000001');assert.equal(v.orders[0].side,'buy');assert.equal(v.integrity.ok,true);
},{portfolio:true}));
test('portfolio sell amendment replaces only that reservation, and deletion frees only that stock',()=>fixture(f=>{
  for(const [code,price] of [['000001',10],['600036',20]])f.act({action:'order',code,side:'buy',price,qty:300});f.act({action:'step'});
  let v=f.act({action:'order',code:'000001',side:'sell',price:10,qty:100}),id=v.orders[0].id;
  f.act({action:'order',code:'600036',side:'sell',price:20,qty:100});v=f.act({action:'amend-order',order_id:id,price:10,qty:200});
  assert.equal(v.positions['000001'].reservedShares,200);assert.equal(v.positions['600036'].reservedShares,100);id=v.orders[0].id;v=f.act({action:'archive-order',order_id:id});assert.equal(v.positions['000001'].reservedShares,0);assert.equal(v.positions['600036'].reservedShares,100);assert.equal(v.integrity.ok,true);
},{portfolio:true}));
test('unknown IDs, stale revisions, repeat delete and broken amend/hidden metadata are rejected',()=>fixture(f=>{
  let v=f.act({action:'order',side:'buy',price:10,qty:100}),id=v.orders[0].id;const stale={id:v.id,expected_revision:v.revision,action:'archive-order',order_id:id};f.act({action:'amend-order',order_id:id,price:10,qty:200});assert.throws(()=>f.api.action(stale),/状态已变化/);
  assert.throws(()=>f.act({action:'archive-order',order_id:'unknown'}),/不存在/);
  v=f.act({action:'archive-order',order_id:id});assert.throws(()=>f.act({action:'archive-order',order_id:id}),/已删除/);
  const file=f.file(),raw=JSON.parse(readFileSync(file,'utf8'));
  for(const edit of [s=>s.orders[0].archived=true,s=>s.orders[0].replacesOrderId='missing']){const changed=structuredClone(raw);edit(changed);writeFileSync(file,JSON.stringify(changed));assert.equal(f.api.status().integrity.ok,false);assert.throws(()=>f.act({action:'step'}),/核对失败/);writeFileSync(file,JSON.stringify(raw));}
}));
test('amended and deleted metadata survive restart and remain in export',()=>fixture(f=>{
  let v=f.act({action:'order',side:'buy',price:10,qty:100});v=f.act({action:'amend-order',order_id:v.orders[0].id,price:10,qty:200});v=f.act({action:'archive-order',order_id:v.orders[0].id});
  const restart=createPaperReplay(f.options);assert.deepEqual(restart.status(),v);assert.equal(restart.exportAccount().account.orders.length,2);assert.equal(v.integrity.ok,true);
}));
