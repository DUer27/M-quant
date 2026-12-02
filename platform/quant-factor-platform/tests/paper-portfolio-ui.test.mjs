import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {terminal} from './paper-terminal-harness.mjs';
import {createPaperReplay} from '../paper-replay.mjs';
async function fixture(fn,{missing=false,poolSize=3}={}) {
  const root=mkdtempSync(join(tmpdir(),'paper-multi-ui-'));
  const codes=['000001','600036','600519',...Array.from({length:Math.max(0,poolSize-3)},(_,i)=>'002'+String(i).padStart(3,'0'))];
  const data=codes.map((code,k)=>({code,name:'股票'+k,provenance:{daily:'tdx.local.daily',adjust:'none'},prevClose:(k+1)*10,quote:{last:(k+1)*10,open:(k+1)*10,high:(k+1)*10+1,low:(k+1)*10-1},min:[],depth:{asks:[],bids:[]},day:Array.from({length:45},(_,i)=>({d:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),o:(k+1)*10,h:(k+1)*10+1,l:(k+1)*10-1,c:(k+1)*10,v:100000,amount:100000000}))}));
  if(missing)data[0].day=data[0].day.filter(b=>b.d!=='2026-10-23');
  const api=createPaperReplay({projectRoot:root,market:{get:()=>({symbols:data})},now:()=>new Date('2026-12-01T04:00:00Z')});
  let old=api.begin({source:'tdx-history',code:'000001',start_date:'2026-10-21'});old=api.action({id:old.id,expected_revision:old.revision,action:'order',side:'buy',price:10,qty:100});
  const oldPath=join(root,'outputs/live-market-data/paper-replay',old.id+'.json'),original=readFileSync(oldPath,'utf8'),t=terminal(),requests=[];
  t.context.fetch=async(url,opts)=>{
    const path=url.split('/').at(-1),body=opts?.body?JSON.parse(opts.body):null;requests.push({path,body});
    try{const value=url.includes('/paper/api/market?')?{meta:{mode:'tdx-history',requested:data.length,source:'通达信历史日线'},defaultSymbol:'000001',symbols:data}:path==='state'?api.status():path==='begin'?api.begin({...body,start_date:'2026-10-21'}):path==='accounts'?api.accounts():path==='action'?api.action(body):api.restore(body);return{ok:true,json:async()=>value};}
    catch(e){return{ok:false,json:async()=>({error:e.message})};}
  };
  t.run("bridge.source='tdx-history'");t.load({meta:{mode:'tdx-history'},defaultSymbol:'000001',symbols:data});t.run('bindReplayUI()');await new Promise(r=>setImmediate(r));
  const create=async()=>{t.run("paperUX.intent='replay';replayUI.portfolioSelection=['000001','600036','600519'];renderReplayControls()");assert.equal(await t.run('beginPortfolioReplay()'),true);};
  try{await fn({...t,api,old,requests,create,original,oldPath});}finally{rmSync(root,{recursive:true,force:true});}
}
test('portfolio setup uses explicit selection and new account, preserving old pending orders',()=>fixture(async t=>{
  assert.equal(t.api.status().id,t.old.id);assert.match(t.nodes.get('portfolioStockPicker').innerHTML,/600519/);
  await t.nodes.get('overviewNewPortfolio').click();assert.equal(t.nodes.get('portfolioSetup').open,true);assert.equal(t.nodes.get('replayWorkflow').hidden,false);assert.equal(t.api.status().id,t.old.id);
  t.nodes.get('portfolioDefaults').click();assert.match(t.nodes.get('portfolioSelectionStatus').textContent,/已选 3/);assert.equal(t.api.status().id,t.old.id);
  await t.create();assert.equal(t.api.status().accountType,'portfolio');assert.equal(t.nodes.get('portfolioAccount').hidden,false);assert.equal(t.nodes.get('portfolioSetup').hidden,true);assert.match(t.nodes.get('portfolioAccountSummary').textContent,/3只/);assert.equal(t.api.status().initialCash,1000000);assert.equal(readFileSync(t.oldPath,'utf8'),t.original);assert.equal(t.api.accounts().accounts.length,2);
}));
test('exit is visible, releases only the UI selection and preserves pending orders and stored account',()=>fixture(async t=>{
  await t.create();t.nodes.get('inpPrice').value='10';t.nodes.get('inpQty').value='100';await t.run('submitReplayOrder()');
  const before=t.api.status(),file=join(t.oldPath,'..',before.id+'.json'),bytes=readFileSync(file,'utf8');assert.equal(t.nodes.get('replayLeave').hidden,false);assert.equal(t.nodes.get('portfolioCancel').hidden,true);t.requests.length=0;
  await t.nodes.get('replayLeave').click();assert.equal(t.run('isReplayActive()'),false);assert.equal(t.nodes.get('replayLeave').hidden,true);assert.equal(t.nodes.get('marketSource').disabled,false);assert.equal(t.nodes.get('executionDock').hidden,true);assert.equal(readFileSync(file,'utf8'),bytes);assert.equal(t.api.status().orders[0].status,'待成交');assert.ok(t.requests.every(r=>!r.body));
  await t.run('restoreReplay()');assert.equal(t.run('isReplayActive()'),true);assert.equal(t.api.status().id,before.id);assert.equal(t.api.status().revision,before.revision);assert.equal(t.api.status().reservedCash,before.reservedCash);
}));
test('fifty-stock selection supports search beyond shortcut stocks, clear and cancel without new accounts',()=>fixture(async t=>{
  await t.nodes.get('overviewNewPortfolio').click();assert.equal(t.nodes.get('portfolioCancel').hidden,false);assert.equal((t.nodes.get('portfolioStockPicker').innerHTML.match(/data-portfolio-code=/g)||[]).length,50);assert.match(t.nodes.get('portfolioPoolStatus').textContent,/50只可开户/);
  t.nodes.get('portfolioStockFilter').value='002046';t.nodes.get('portfolioStockFilter').handlers.input();assert.equal((t.nodes.get('portfolioStockPicker').innerHTML.match(/data-portfolio-code=/g)||[]).length,1);
  t.nodes.get('portfolioStockPicker').handlers.change({target:{dataset:{portfolioCode:'002046'},checked:true}});assert.equal(t.run('replayUI.portfolioSelection[0]'),'002046');t.nodes.get('portfolioClearSelection').click();assert.equal(t.run('replayUI.portfolioSelection.length'),0);assert.equal(t.nodes.get('portfolioBegin').disabled,true);
  t.nodes.get('portfolioDefaults').click();assert.equal(t.run('replayUI.portfolioSelection.length'),3);t.run('paperUX.acquiring=true;renderReplayControls()');assert.equal(t.nodes.get('portfolioCancel').disabled,false);t.requests.length=0;await t.nodes.get('portfolioCancel').click();assert.equal(t.run('paperUX.intent'),'observe');assert.equal(t.run('replayUI.portfolioSelection.length'),0);assert.equal(t.nodes.get('portfolioStockFilter').value,'');assert.equal(t.nodes.get('replayWorkflow').hidden,true);assert.equal(t.api.status().id,t.old.id);assert.equal(t.api.accounts().accounts.length,1);assert.ok(t.requests.every(r=>!r.body));
},{poolSize:50}));
test('a fifty-stock pool still enforces the explicit ten-stock limit per account',()=>fixture(async t=>{
  await t.nodes.get('overviewNewPortfolio').click();t.run("replayUI.portfolioSelection=['000001','600036','600519','002000','002001','002002','002003','002004','002005','002006'];renderPortfolioControls(false)");const target={dataset:{portfolioCode:'002007'},checked:true};t.nodes.get('portfolioStockPicker').handlers.change({target});assert.equal(target.checked,false);assert.equal(t.run('replayUI.portfolioSelection.length'),10);assert.equal(t.api.accounts().accounts.length,1);
},{poolSize:50}));
test('switching symbols submits correct code with shared cash and displays all holdings after one step',()=>fixture(async t=>{
  await t.create();t.nodes.get('inpQty').value='100';t.run("setSymbol('000001')");await t.run('submitReplayOrder()');
  t.run("setSymbol('600036')");assert.equal(t.run('state.code'),'600036');await t.run('submitReplayOrder()');
  assert.deepEqual(t.api.status().orders.map(o=>o.code),['600036','000001']);assert.equal(t.api.status().trades.length,0);assert.match(t.nodes.get('availLine').textContent,/已预留/);
  await t.run("replayAction({action:'step'})");assert.equal(t.api.status().trades.length,2);assert.equal(t.run('Object.keys(acc.positions).length'),2);assert.equal(t.run('state.code'),'600036');assert.equal(t.run('calcAccount().total'),t.api.status().total);assert.match(t.nodes.get('portfolioPositions').innerHTML,/100股/);assert.equal(t.nodes.get('overviewAccount').textContent,'3股组合账户 · 共用资金');assert.equal(t.stored.size,0);t.flush();t.balanced();
}));
test('portfolio UI isolates stock selling availability and blocks old-price trading visibly',()=>fixture(async t=>{
  await t.create();t.nodes.get('inpQty').value='100';t.run("setSymbol('000001')");await t.run('submitReplayOrder()');await t.run("replayAction({action:'step'})");
  t.run("setSide('sell');setSymbol('600036')");assert.match(t.nodes.get('availLine').textContent,/次日可委托 0股/);
  t.run("setSymbol('000001')");assert.match(t.nodes.get('availLine').textContent,/次日可委托 100股.*当日可卖 0股/);
  await t.run("replayAction({action:'step'})");assert.equal(t.nodes.get('btnSubmit').disabled,true);assert.match(t.nodes.get('sourceCapability').textContent,/旧价，禁止委托/);assert.match(t.nodes.get('portfolioPositions').innerHTML,/旧价估值/);
  t.run("setSymbol('600036')");assert.equal(t.nodes.get('btnSubmit').disabled,false);
},{missing:true}));
test('portfolio exposes opt-in external order controls while single-stock example remains unavailable',()=>fixture(async t=>{
  await t.create();assert.equal(t.nodes.get('replayStrategy').hidden,true);assert.equal(t.nodes.get('externalInstructions').hidden,false);assert.equal(t.nodes.get('overviewViewInstructions').disabled,false);assert.match(t.nodes.get('overviewInstructions').textContent,/接收已关闭/);
  assert.equal(t.api.status().instructions.enabled,false);assert.match(t.nodes.get('instructionRiskSummary').textContent,/共用资金/);
  const original=t.api.status();assert.equal(await t.run("replayAction({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:true})"),false);assert.equal(t.api.status().revision,original.revision);
}));
