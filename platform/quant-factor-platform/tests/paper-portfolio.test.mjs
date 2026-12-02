import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperReplay} from '../paper-replay.mjs';
import {portfolioHash} from '../paper-portfolio.mjs';

function symbols() {
  return ['000001','600036','600519'].map((code,k)=>({code,name:['平安银行','招商银行','贵州茅台'][k],provenance:{daily:'tdx.local.daily',adjust:'none'},
    day:Array.from({length:45},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:(k+1)*10,h:(k+1)*10+1,l:(k+1)*10-1,c:(k+1)*10,v:1000000,amount:100000000}))}));
}
async function fixture(fn,{edit=()=>{}}={}) {
  const root=mkdtempSync(join(tmpdir(),'paper-portfolio-')),data=symbols();edit(data);
  const options={projectRoot:root,market:{get:()=>({symbols:data})},now:()=>new Date('2026-12-01T04:00:00Z')};
  const api=createPaperReplay(options),v=api.begin({source:'tdx-history',codes:data.map(i=>i.code),start_date:'2026-10-21'});
  const action=b=>api.action({...b,id:api.status().id,expected_revision:api.status().revision});
  const file=()=>join(root,'outputs/live-market-data/paper-replay',api.status().id+'.json');
  try{await fn({api,root,data,options,v,action,file});}finally{rmSync(root,{recursive:true,force:true});}
}
test('portfolio uses one million once, holds independent symbols, and hides future bars',()=>fixture(f=>{
  assert.equal(f.v.initialCash,1000000);assert.equal(f.v.accountType,'portfolio');assert.equal(f.v.feed.symbols.length,3);assert.equal(f.v.integrity.ok,true);
  for(const symbol of f.v.feed.symbols){assert.equal(symbol.day.at(-1).d,f.v.date);assert.equal(symbol.day.length,21);assert.equal(f.v.positions[symbol.code].qty,0);}
  assert.equal(f.v.bars,undefined);assert.equal(f.v.instruments,undefined);assert.equal(f.v.liveExecutionAllowed,false);
}));
test('different symbols compete for one cash reservation and cannot spend planned sale proceeds',()=>fixture(f=>{
  f.action({action:'order',code:'000001',side:'buy',price:10,qty:50000});
  assert.throws(()=>f.action({action:'order',code:'600036',side:'buy',price:20,qty:30000}),/资金不足/);
  let v=f.action({action:'order',code:'600036',side:'buy',price:20,qty:20000});assert.ok(v.availableCash<100000);assert.equal(v.integrity.ok,true);
  v=f.action({action:'step'});assert.equal(v.trades.length,2);assert.equal(v.positions['000001'].qty,50000);assert.equal(v.positions['600036'].qty,20000);
  f.action({action:'order',code:'000001',side:'sell',price:10,qty:50000});assert.throws(()=>f.action({action:'order',code:'600519',side:'buy',price:30,qty:5000}),/资金不足/);
}));
test('cross-symbol fills follow global FIFO and all cash flows reconcile',()=>fixture(f=>{
  for(const [code,price] of [['600519',30],['000001',10],['600036',20]])f.action({action:'order',code,side:'buy',price,qty:100});
  const v=f.action({action:'step'});assert.deepEqual([...v.trades].reverse().map(t=>t.code),['600519','000001','600036']);assert.equal(v.date,'2026-10-22');assert.equal(v.integrity.ok,true);
  assert.equal(v.flows[0].balance,v.cash);assert.equal(v.trades.every(t=>t.date===v.date),true);assert.equal(v.reservedCash,0);
}));
test('sell reservations and T+1 are isolated by security; cancelling releases only that order',()=>fixture(f=>{
  for(const [code,price] of [['000001',10],['600036',20]])f.action({action:'order',code,side:'buy',price,qty:200});
  let v=f.action({action:'step'});assert.equal(v.positions['000001'].availableToday,0);assert.equal(v.positions['600036'].availableToday,0);
  v=f.action({action:'order',code:'000001',side:'sell',price:10,qty:200});assert.equal(v.positions['000001'].nextDayOrderable,0);assert.equal(v.positions['600036'].nextDayOrderable,200);
  assert.throws(()=>f.action({action:'order',code:'000001',side:'sell',price:10,qty:100}),/持仓不足/);
  v=f.action({action:'cancel',order_id:v.orders[0].id});assert.equal(v.positions['000001'].nextDayOrderable,200);
  f.action({action:'order',code:'600036',side:'sell',price:20,qty:200});v=f.action({action:'step'});assert.equal(v.positions['600036'].qty,0);assert.equal(v.positions['000001'].qty,200);assert.equal(v.integrity.ok,true);
}));
test('missing next date expires only affected symbol, keeps stale valuation explicit and blocks stale-price orders',()=>fixture(f=>{
  for(const [code,price] of [['000001',10],['600036',20]])f.action({action:'order',code,side:'buy',price,qty:100});
  f.action({action:'step'});
  f.action({action:'order',code:'000001',side:'sell',price:10,qty:100});f.action({action:'order',code:'600036',side:'sell',price:20,qty:100});
  let v=f.action({action:'step'});assert.equal(v.date,'2026-10-23');assert.equal(v.positions['000001'].qty,100);assert.equal(v.positions['600036'].qty,0);assert.equal(v.positions['000001'].stale,true);assert.equal(v.positions['000001'].valuationDate,'2026-10-22');
  assert.match(v.orders.find(o=>o.code==='000001'&&o.side==='sell').note,/缺少/);assert.equal(v.feed.symbols.find(i=>i.code==='000001').day.some(b=>b.d==='2026-10-23'),false);
  assert.throws(()=>f.action({action:'order',code:'000001',side:'buy',price:10,qty:100}),/缺少行情/);assert.equal(v.integrity.ok,true);
  v=f.action({action:'step'});assert.equal(v.positions['000001'].stale,false);
},{edit:data=>{data[0].day=data[0].day.filter(b=>b.d!=='2026-10-23');}}));
test('volume capacity accumulates per stock and does not consume another stock capacity',()=>fixture(f=>{
  for(const [code,price] of [['000001',10],['000001',10],['600036',20]])f.action({action:'order',code,side:'buy',price,qty:100});
  const v=f.action({action:'step'});assert.equal(v.trades.length,2);assert.equal(v.positions['000001'].qty,100);assert.equal(v.positions['600036'].qty,100);assert.equal(v.orders.filter(o=>o.status==='已失效').length,1);assert.equal(v.integrity.ok,true);
},{edit:data=>{for(const s of data)for(const b of s.day)b.v=100;}}));
test('unknown symbols, missing code, negative lots, future start and single-stock strategy paths fail',()=>fixture(f=>{
  for(const code of [undefined,'600000'])assert.throws(()=>f.action({action:'order',code,side:'buy',price:10,qty:100}),/组合/);
  assert.throws(()=>f.action({action:'order',code:'000001',side:'buy',price:10,qty:101}),/整数倍/);
  assert.throws(()=>f.action({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:true}),/组合账户/);
  assert.equal(f.action({action:'instruction-config',enabled:true}).instructions.enabled,true);assert.throws(()=>f.action({action:'strategy-evaluate'}),/组合账户/);
  const base={source:'tdx-history',expected_id:f.v.id,expected_revision:f.api.status().revision};
  for(const codes of [[],['000001'],['000001','000001'],['000001','600000'],Array(11).fill('000001')])assert.throws(()=>f.api.begin({...base,codes}));
  assert.throws(()=>f.api.begin({...base,codes:['000001','600036'],start_date:'2026-12-01'}),/起始日/);
}));
test('portfolio restart, archive restore and export keep shared account and pinned data',()=>fixture(f=>{
  f.action({action:'order',code:'000001',side:'buy',price:10,qty:100});f.action({action:'step'});
  const old=f.api.status(),restart=createPaperReplay({...f.options,market:{get(){throw Error('must use saved snapshots');}}});assert.deepEqual(restart.status(),old);
  for(const s of f.data)for(const b of s.day)b.o=999;
  assert.equal(restart.status().dataHash,old.dataHash);
  const ledger=restart.exportAccount();assert.equal(ledger.accountType,'portfolio');assert.equal(ledger.equity.at(-1).total,old.total);assert.equal(ledger.equity.at(-1).sharesByCode['000001'],100);assert.ok(ledger.equity.every(p=>p.date<=old.date));assert.equal(ledger.account.instruments,undefined);assert.equal(ledger.account.feed,undefined);
  assert.equal(restart.accounts().accounts[0].accountType,'portfolio');const idx=restart.accounts();const v=restart.restore({account_id:old.id,expected_id:idx.activeId,expected_revision:idx.activeRevision});assert.equal(v.integrity.ok,true);assert.equal(v.accountType,'portfolio');assert.equal(v.dataHash,old.dataHash);
}));
test('portfolio checks reject stale actions and detect cash, symbol holdings and snapshot tampering',()=>fixture(f=>{
  const stale={id:f.v.id,expected_revision:f.v.revision,action:'step'};f.action({action:'order',code:'000001',side:'buy',price:10,qty:100});assert.throws(()=>f.api.action(stale),/状态已变化/);
  f.action({action:'step'});const file=f.file(),raw=JSON.parse(readFileSync(file,'utf8'));
  for(const edit of [s=>s.cash--,s=>s.positions['600036'].qty++,s=>s.instruments[0].bars[30].c++,s=>s.flows[0].code='600036',s=>s.code='600000']){const changed=structuredClone(raw);edit(changed);writeFileSync(file,JSON.stringify(changed));assert.equal(f.api.status().integrity.ok,false);assert.throws(()=>f.action({action:'step'}),/核对失败/);writeFileSync(file,JSON.stringify(raw));}
}));
test('stale held prices appear in exported net equity without creating bars',()=>fixture(f=>{
  f.action({action:'order',code:'000001',side:'buy',price:10,qty:100});f.action({action:'step'});f.action({action:'step'});
  const out=f.api.exportAccount();assert.deepEqual(out.equity.at(-1).staleValuations,[{code:'000001',date:'2026-10-22'}]);assert.equal(out.equity.at(-1).total,f.api.status().total);
},{edit:data=>{data[0].day=data[0].day.filter(b=>b.d!=='2026-10-23');}}));
