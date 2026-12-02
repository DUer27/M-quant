import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperReplay} from '../paper-replay.mjs';
import {auditReplay,recoverLegacyPending} from '../paper-account.mjs';
function run(fn) {
  const root=mkdtempSync(join(tmpdir(),'paper-account-'));
  const symbol={code:'000001',name:'fixture',provenance:{daily:'tdx.local.daily',adjust:'none'},day:Array.from({length:40},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:10,h:11,l:9,c:10,v:100000,amount:100000000}))};
  const api=createPaperReplay({projectRoot:root,market:{get:()=>({symbols:[symbol]})},now:()=>new Date('2026-12-01T04:00:00Z')});
  const first=api.begin({source:'tdx-history',code:'000001',start_date:'2026-10-21'});
  const act=b=>api.action({...b,id:api.status().id,expected_revision:api.status().revision});
  const file=id=>join(root,'outputs/live-market-data/paper-replay',id+'.json');
  const begin=()=>{const old=api.status();return api.begin({source:'tdx-history',code:'000001',expected_id:old.id,expected_revision:old.revision});};
  try{fn({root,api,act,file,first,begin});}finally{rmSync(root,{recursive:true,force:true});}
}
test('account reconciliation follows buy, partial holding sale, fees, cancellation and reserved funds',()=>run(f=>{
  f.act({action:'order',side:'buy',price:10,qty:300});f.act({action:'step'});f.act({action:'order',side:'sell',price:10,qty:100});let v=f.act({action:'step'});assert.equal(v.integrity.ok,true);assert.equal(v.position.qty,200);
  v=f.act({action:'order',side:'sell',price:10,qty:100});assert.equal(v.integrity.ok,true);v=f.act({action:'cancel',order_id:v.orders[0].id});assert.equal(v.integrity.ok,true);
}));
test('audit identifies altered cash, cost, lots, snapshots, reservations and missing trade records',()=>run(f=>{
  f.act({action:'order',side:'buy',price:10,qty:100});f.act({action:'step'});const raw=JSON.parse(readFileSync(f.file(f.first.id),'utf8'));
  for(const mutate of [s=>s.cash--,s=>s.position.cost++,s=>s.position.lots[0].day='2026-10-01',s=>s.bars[30].c++,s=>s.trades=[],s=>s.flows[0].balance++]){const s=structuredClone(raw);mutate(s);assert.equal(auditReplay(s).ok,false);}
  f.act({action:'order',side:'buy',price:10,qty:100});const pending=JSON.parse(readFileSync(f.file(f.first.id),'utf8'));pending.orders[0].reserve=0;assert.equal(auditReplay(pending).ok,false);
}));
test('archive lists old accounts without future bars and restore preserves manual orders but pauses external ones',()=>run(f=>{
  f.act({action:'instruction-config',enabled:true});let v=f.api.status();
  const instruction={schema:'paper.order.v1',instruction_id:'archive-test',strategy_id:'external',strategy_version:'v1',signal_id:'s1',mode:'historical',code:v.code,signal_date:v.date,data_hash:v.dataHash,side:'buy',order_type:'limit',limit_price:10,quantity:100};
  f.api.submitInstruction({account_id:v.id,expected_revision:v.revision,instruction});const old=f.api.status();f.begin();
  const index=f.api.accounts();assert.equal(index.accounts.length,2);assert.equal(JSON.stringify(index).includes('bars'),false);
  v=f.api.restore({account_id:old.id,expected_id:index.activeId,expected_revision:index.activeRevision});assert.equal(v.instructions.enabled,false);assert.equal(v.strategy.enabled,false);assert.equal(v.orders[0].status,'已撤单');assert.equal(v.reservedCash,0);assert.ok(v.revision>old.revision);assert.equal(v.integrity.ok,true);
  f.act({action:'order',side:'buy',price:10,qty:100});const manual=f.api.status();f.begin();const list=f.api.accounts();v=f.api.restore({account_id:manual.id,expected_id:list.activeId,expected_revision:list.activeRevision});assert.equal(v.orders[0].status,'待成交');assert.ok(v.reservedCash>0);
}));
test('restoring an example strategy account pauses strategy and cancels its pending orders',()=>run(f=>{
  f.act({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:true});f.act({action:'strategy-evaluate'});const old=f.api.status();f.begin();const idx=f.api.accounts();
  const v=f.api.restore({account_id:old.id,expected_id:idx.activeId,expected_revision:idx.activeRevision});assert.equal(v.strategy.enabled,false);assert.equal(v.integrity.ok,true);
}));
test('stale account restore and traversal are rejected; corrupt target is kept untouched',()=>run(f=>{
  const idx=f.api.accounts();f.act({action:'step'});assert.throws(()=>f.api.restore({account_id:f.first.id,expected_id:idx.activeId,expected_revision:idx.activeRevision}),/已变化/);
  let i=f.api.accounts();assert.throws(()=>f.api.restore({account_id:'../active',expected_id:i.activeId,expected_revision:i.activeRevision}),/标识/);
  f.begin();const path=f.file(f.first.id),raw=JSON.parse(readFileSync(path,'utf8'));raw.cash--;writeFileSync(path,JSON.stringify(raw));i=f.api.accounts();const before=readFileSync(path,'utf8');assert.throws(()=>f.api.restore({account_id:f.first.id,expected_id:i.activeId,expected_revision:i.activeRevision}),/核对失败/);assert.equal(readFileSync(path,'utf8'),before);
}));
test('healthy archive can be restored even when current account JSON is unreadable',()=>run(f=>{
  const good=f.first.id;const broken=f.begin().id;writeFileSync(f.file(broken),'{broken');const idx=f.api.accounts();assert.equal(idx.activeRevision,null);assert.ok(idx.accounts.some(a=>!a.integrity.ok));
  const v=f.api.restore({account_id:good,expected_id:idx.activeId,expected_revision:idx.activeRevision});assert.equal(v.id,good);assert.equal(v.integrity.ok,true);assert.equal(readFileSync(f.file(broken),'utf8'),'{broken');
}));
test('export reconciles net equity with account and never contains future snapshot bars',()=>run(f=>{
  f.act({action:'order',side:'buy',price:10,qty:100});f.act({action:'step'});const v=f.api.status(),out=f.api.exportAccount();assert.equal(out.integrity.ok,true);assert.equal(out.equity.at(-1).total,v.total);assert.equal(out.equity.at(-1).shares,v.position.qty);assert.ok(out.equity.every(p=>p.date<=v.date));assert.equal(JSON.stringify(out).includes('2026-11-09'),false);assert.equal(out.account.feed,undefined);assert.equal(out.account.bars,undefined);assert.ok(out.maxDrawdown>0);
}));

test('legacy pending-ID recovery makes a separate healthy account without changing funds, quantities or original',()=>run(f=>{
  f.act({action:'order',side:'buy',price:10,qty:100});f.act({action:'order',side:'buy',price:10,qty:100});const s=JSON.parse(readFileSync(f.file(f.first.id),'utf8'));delete s.orderOperations; /* Legacy files predate operation receipts. */ s.orders.forEach(o=>o.id=s.id);const before=structuredClone(s);
  assert.deepEqual(auditReplay(s).errors,['委托ID重复']);const next=recoverLegacyPending(s);assert.deepEqual(s,before);assert.notEqual(next.id,s.id);assert.equal(auditReplay(next).ok,true);assert.equal(new Set(next.orders.map(o=>o.id)).size,2);assert.equal(next.cash,s.cash);assert.equal(next.position.qty,s.position.qty);assert.deepEqual(next.orders.map(o=>[o.qty,o.price,o.reserve,o.status]),s.orders.map(o=>[o.qty,o.price,o.reserve,o.status]));assert.equal(next.instructions.enabled,false);
  const bad=structuredClone(s);bad.cash--;assert.throws(()=>recoverLegacyPending(bad),/不符合/);bad.cash++;bad.trades.push({});assert.throws(()=>recoverLegacyPending(bad),/不符合/);
}));
