import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperDesk} from '../paper-desk.mjs';
let serial=0;
function fixture(fn){const root=mkdtempSync(join(tmpdir(),'mquant-desk-test-')),now=()=>new Date('2026-12-02T01:30:00Z'),desk=createPaperDesk({projectRoot:root,timers:false,now});try{return fn(desk,root,now);}finally{desk.dispose();rmSync(root,{recursive:true,force:true});}}
const begin=(desk,body={})=>{const list=desk.accounts();return desk.begin({request_id:'create-'+(++serial),expected_id:list.activeId,expected_revision:list.activeRevision,count:3,...body});};
const action=(desk,body)=>{const v=desk.status();return desk.action({account_id:v.id,expected_revision:v.revision,request_id:'action-'+(++serial),...body});};
const buy=desk=>action(desk,{action:'order',code:'SIM001',side:'buy',price:10.5,qty:300});
test('desk persists shared cash, a partial fill, fee ledger and request receipts across restart',()=>fixture((desk,root,now)=>{const v=begin(desk);buy(desk);action(desk,{action:'step'});const before=desk.status();assert.ok(before.trades.length);const restarted=createPaperDesk({projectRoot:root,timers:false,now});const after=restarted.status();assert.equal(after.cash,before.cash);assert.deepEqual(after.orders,before.orders);assert.equal(after.tradingEnabled,false);assert.equal(after.running,false);assert.equal(after.signalsEnabled,false);assert.equal(after.integrity.ok,true);assert.equal(desk.receipt({request_id:'missing',account_id:v.id}).processed,false);restarted.dispose();}));
test('read-only precheck does not write cash, orders, revision or a request record',()=>fixture((desk,root)=>{const v=begin(desk),path=join(root,'outputs/live-market-data/paper-desk',v.id+'.json'),before=readFileSync(path,'utf8'),body={account_id:v.id,expected_revision:v.revision,request_id:'preview-only',code:'SIM001',side:'buy',price:10.05,qty:300};const preview=desk.preview(body);assert.equal(preview.preview.order.qty,300);assert.ok(preview.preview.reservedCashAfter>3000);assert.equal(readFileSync(path,'utf8'),before);assert.equal(desk.receipt({request_id:body.request_id,account_id:v.id}).processed,false);}));
test('stable create retry does not make extra accounts and changed content is rejected',()=>fixture(desk=>{const b={request_id:'fixed-create',count:3},v=desk.begin(b);assert.equal(desk.begin(b).duplicate,true);assert.equal(desk.accounts().accounts.length,1);assert.equal(desk.receipt({request_id:b.request_id}).accountId,v.id);assert.throws(()=>desk.begin({...b,count:4}),/冲突/);begin(desk);assert.throws(()=>desk.begin(b),/账户已切换/);}));
test('automatic virtual advance is explicit and pause stops account writes',()=>fixture((desk,root)=>{begin(desk);desk.autoTick();assert.equal(desk.status().revision,1);action(desk,{action:'run'});desk.autoTick();assert.equal(desk.status().quotes[0].sequence,1);const v=action(desk,{action:'pause'}),path=join(root,'outputs/live-market-data/paper-desk',v.id+'.json'),bytes=readFileSync(path,'utf8');desk.autoTick();assert.equal(readFileSync(path,'utf8'),bytes);}));
test('restore preserves all fills and reservations while disabling execution and signals',()=>fixture(desk=>{const old=begin(desk);buy(desk);action(desk,{action:'step'});const saved=action(desk,{action:'signals',enabled:true});begin(desk);const list=desk.accounts(),body={request_id:'restore-once',account_id:old.id,expected_id:list.activeId,expected_revision:list.activeRevision};const v=desk.restore(body);assert.equal(v.tradingEnabled,false);assert.equal(v.running,false);assert.equal(v.signalsEnabled,false);assert.deepEqual(v.trades,saved.trades);assert.equal(v.reservedCash,saved.reservedCash);assert.equal(desk.restore(body).duplicate,true);assert.equal(desk.receipt({account_id:old.id,request_id:body.request_id}).processed,true);}));
test('stale version cannot submit to a different or newer account',()=>fixture(desk=>{const v=begin(desk);buy(desk);assert.throws(()=>desk.action({account_id:v.id,expected_revision:v.revision,request_id:'stale',action:'step'}),/版本/);begin(desk);assert.throws(()=>desk.action({account_id:v.id,expected_revision:v.revision,request_id:'old',action:'step'}),/切换/);assert.equal(desk.status().orders.length,0);}));
test('corrupt account remains untouched and a healthy archived account can be recovered',()=>fixture((desk,root)=>{const healthy=begin(desk),bad=begin(desk),path=join(root,'outputs/live-market-data/paper-desk',bad.id+'.json');writeFileSync(path,'{broken');assert.throws(()=>desk.status());assert.equal(desk.accounts().accounts.find(a=>a.id===bad.id).integrity.ok,false);const list=desk.accounts();const v=desk.restore({request_id:'recover-good',account_id:healthy.id,expected_id:list.activeId,expected_revision:list.activeRevision});assert.equal(v.integrity.ok,true);assert.equal(readFileSync(path,'utf8'),'{broken');}));
test('corrupt active index can be repaired by selecting an intact saved account',()=>fixture((desk,root)=>{const v=begin(desk),path=join(root,'outputs/live-market-data/paper-desk/active.json');writeFileSync(path,'{broken-index');assert.equal(desk.accounts().activeId,null);assert.ok(desk.accounts().indexProblem);assert.equal(desk.restore({account_id:v.id,expected_id:null,expected_revision:null,request_id:'recover-index'}).integrity.ok,true);}));
test('exports include source identity, realized and unrealized reconciliation and all receipts',()=>fixture(desk=>{begin(desk);buy(desk);action(desk,{action:'step'});action(desk,{action:'next-day'});action(desk,{action:'order',code:'SIM001',side:'sell',price:9.5,qty:100});action(desk,{action:'step'});const r=desk.exportAccount();assert.equal(r.account.source,'virtual');assert.equal(r.account.integrity.ok,true);assert.equal(r.account.flows.length,r.account.trades.length);assert.ok(Math.abs(r.account.realized+r.account.unrealized-r.account.pnl)<1e-8);assert.equal(r.requests.length,5);assert.ok(r.maxDrawdown>=0);assert.equal(r.account.brokerExecutionAllowed,false);}));
test('external account stays quote-empty until explicit binding, source tick validation and trading activation',()=>fixture(desk=>{const v=begin(desk,{source:'external',codes:['000001','600036']});assert.equal(v.quotes.every(q=>!q.last),true);assert.throws(()=>action(desk,{action:'step'}),/不能生成/);assert.throws(()=>action(desk,{action:'resume-trading'}),/有效行情/);action(desk,{action:'bind-source',binding:'external.test.v1',metadata_verified:true});assert.equal(desk.contract().priceUnit,'cent');assert.equal(desk.status().tradingEnabled,false);assert.equal(desk.contract().brokerExecutionAllowed,false);}));

test('recycle survives restart, preserves identical names and rejects stale or repeated mutations',()=>fixture((desk,root,now)=>{
  const a=begin(desk,{accountName:'同名',initialCash:120000}),b=begin(desk,{accountName:'同名',initialCash:230000});
  const file=join(root,'outputs/live-market-data/paper-desk',a.id+'.json'),bytes=readFileSync(file);
  const del={action:'recycle',account_id:a.id,expected_id:b.id,target_revision:a.revision,bin_revision:0,request_id:'remove'};
  assert.throws(()=>desk.manage({...del,account_id:b.id}),/当前账户/);
  assert.throws(()=>desk.manage({...del,target_revision:999}),/变化/);
  assert.throws(()=>desk.manage({...del,expected_id:a.id}),/更新/);
  assert.equal(desk.manage(del).deleted[0].id,a.id);
  assert.equal(desk.manage(del).duplicate,true);
  assert.equal(desk.receipt(del).processed,true);
  assert.throws(()=>desk.manage({...del,action:'recover'}),/冲突/);
  const next=createPaperDesk({projectRoot:root,now,timers:false});
  try{
    assert.equal(next.accounts().accounts.length,1);
    const restore={account_id:a.id,request_id:'restore',expected_id:b.id,expected_revision:next.status().revision,target_revision:a.revision};
    assert.throws(()=>next.restore(restore),/回收站/);
    const recover={...del,action:'recover',request_id:'recover'};
    assert.throws(()=>next.manage(recover),/更新/);
    assert.equal(next.manage({...recover,bin_revision:1}).deleted.length,0);
    assert.deepEqual(bytes,readFileSync(file));
    assert.equal(next.status().id,b.id);
    assert.throws(()=>next.restore({...restore,target_revision:0}),/版本/);
    const restored=next.restore(restore);
    assert.equal(restored.initialCash,120000);
    assert.equal(restored.tradingEnabled,false);
    assert.equal(next.accounts().accounts.find(p=>p.id===b.id).initialCash,230000);
  }finally{next.dispose();}
}));
test('open orders and invalid ledgers cannot be recycled',()=>fixture((desk,root)=>{
  begin(desk);const a=buy(desk),b=begin(desk);
  const body={action:'recycle',account_id:a.id,expected_id:b.id,target_revision:a.revision,bin_revision:0,request_id:'reject'};
  assert.throws(()=>desk.manage(body),/未完成/);
  const file=join(root,'outputs/live-market-data/paper-desk',a.id+'.json');
  const ledger=JSON.parse(readFileSync(file));ledger.cash=0;writeFileSync(file,JSON.stringify(ledger));
  assert.throws(()=>desk.manage(body),/异常/);
  assert.equal(desk.accounts().deleted.length,0);
}));
