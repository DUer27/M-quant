import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperDesk} from '../paper-desk.mjs';
import {deskUI} from './paper-desk-ui-harness.mjs';
async function fixture(fn,options){const root=mkdtempSync(join(tmpdir(),'mquant-ui-')),desk=createPaperDesk({projectRoot:root,timers:false});try{const t=await deskUI(desk,options);return await fn(t,desk);}finally{desk.dispose();rmSync(root,{recursive:true,force:true});}}
test('continuous page has unique IDs, honest virtual/actual labels, and current data-center links',()=>{const html=readFileSync(new URL('../paper-terminal/continuous.html',import.meta.url),'utf8'),ids=[...html.matchAll(/id="([^"]+)"/g)].map(m=>m[1]);assert.equal(ids.length,new Set(ids).size);for(const word of ['虚拟行情','实际报价','T+1','完整交易日历','纸面估算成交','统一行情中心'])assert.ok(html.includes(word),word);assert.match(readFileSync(new URL('../paper-terminal/index.html',import.meta.url),'utf8'),/href="\/#paper"/);});
test('read-only page startup neither creates accounts nor enables execution',()=>fixture(async(t,desk)=>{assert.equal(desk.accounts().accounts.length,0);assert.equal(t.get('submit').disabled,true);assert.match(t.get('sourceBadge').textContent,/尚未/);assert.equal(t.calls.some(c=>c.options.method==='POST'),false);assert.equal(t.stored.size,0);}));

test('overview follows the workspace sequence and opens activity and review without writes',()=>fixture(async t=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const chain=html.match(/<ol class="paper-flow-chain">([\s\S]*?)<\/ol>/)[1];
  const steps=Array.from(chain.matchAll(/href="#paper\/(\w+)"/g),match=>match[1]);
  const desk=readFileSync(new URL('../paper-terminal/continuous.html',import.meta.url),'utf8');
  const tabs=desk.match(/<nav[^>]*id="workspaceFlow"[^>]*>([\s\S]*?)<\/nav>/)[1];
  assert.deepEqual(steps,Array.from(tabs.matchAll(/data-page-link="(\w+)"/g),match=>match[1]));
  assert.match(html,/href="#paper\/review"/);
  t.ui.navigate('activity');
  assert.equal(t.get('viewActivity').hidden,false);
  assert.equal(t.get('workspaceAccountToggle').getAttribute('aria-expanded'),'false');
  t.ui.navigate('review');
  assert.equal(t.get('viewReview').hidden,false);
  assert.equal(t.get('modulePrevious').dataset.pageLink,'activity');
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);
}));

test('the top return always points to the platform flow while the current-step highlight follows navigation',()=>fixture(async t=>{
  const pages=['screen','setup','execution','plan','monitor','activity'];
  const back=t.get('workspaceBackTop');
  assert.deepEqual(t.flowLinks.map(link=>link.dataset.pageLink),pages);
  for(const page of [...pages,'review','accounts','tools']){
    t.ui.navigate(page);
    assert.equal(back.hidden,false,page);
    assert.equal(back.href,'/#paper',page);
    assert.equal(back.target,'_top',page);
    assert.equal(back.dataset.pageLink,'flow',page);
    assert.equal(back.textContent,'← 返回模拟盘逻辑链',page);
    if(pages.includes(page)){
      const active=t.flowLinks.filter(link=>link.getAttribute('aria-current')==='step');
      assert.deepEqual(active.map(link=>link.dataset.pageLink),[page]);
    }
  }
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);
}));

test('top return delegates to the parent only in an embedded desk and preserves native standalone navigation',()=>fixture(async(t,desk)=>{
  t.ui.navigate('setup');
  assert.equal(t.clickLink(t.get('workspaceBackTop')),false);
  assert.equal(t.ui.getPage(),'setup');
  const frame=await deskUI(desk,{embedded:true});
  frame.ui.navigate('monitor');
  frame.messages.length=0;
  const back=frame.get('workspaceBackTop');
  assert.equal(frame.clickLink(back,{ctrlKey:true}),false);
  assert.equal(frame.messages.length,0);
  assert.equal(frame.clickLink(back),true);
  assert.deepEqual(frame.messages,[{origin:'http://localhost',data:{type:'paper-workspace:route',page:'flow'}}]);
  assert.equal(frame.calls.some(call=>call.options.method==='POST'),false);
}));

test('market screening lights the first step independently of the selected page and plan',async()=>{
  const screen={running:true,processed:3,total:10,coverage:{}};
  await fixture(async t=>{
    t.ui.navigate('setup');
    const first=t.flowLinks[0];
    assert.equal(first.dataset.running,'true');
    assert.equal(first.getAttribute('aria-current'),null);
    assert.equal(t.get('workspacePlanStatus').dataset.running,'false');
    screen.running=false;
    for(const tick of t.intervals)tick();
    await t.flush();
    assert.equal(first.dataset.running,'false');
    assert.equal(t.calls.some(call=>call.options.method==='POST'),false);
  },{marketScreen:{status:()=>screen}});
});

async function planFixture(){
  const account={available:true,id:'account-a',source:'external',sourceBinding:'market.live.sina.daily',revision:1,
    executionPolicy:'paper',integrity:{ok:true},quotes:[{code:'000001',name:'样本'}],
    positions:[{code:'000001',qty:0,sellable:0,reservedShares:0}],
    accountSetup:{sourceKind:'platform',strategyId:'test',targets:[{symbol:'000001',target_weight:0.2}]}};
  const live={accountId:account.id,running:false,collectorRunning:false};
  const trader={accountId:account.id,running:false,active:false,strategyId:'test'};
  const collection={accountId:account.id,enabled:false,phase:'paused',strategyId:'test'};
  const desk={status:()=>account,accounts:()=>({accounts:[account],activeId:account.id})};
  const t=await deskUI(desk,{
    liveFeed:{status:()=>live},collectionLink:{status:()=>collection},
    intradayTrader:{status:()=>{if(trader.offline)throw Error('状态读取失败');return trader;}},
  });
  const step=name=>t.flowLinks.find(link=>link.dataset.pageLink===name);
  function checkStatus(text,running){
    const indicator=t.get('workspacePlanStatus');
    assert.equal(indicator.textContent,text);
    assert.equal(indicator.dataset.running,String(running));
    assert.equal(step('plan').dataset.running==='true',running);
  }
  return {t,account,live,trader,collection,step,checkStatus};
}

test('plan status follows the service through waiting, activation, navigation, pause and quote-only collection',async()=>{
  const {t,live,trader,collection,step,checkStatus}=await planFixture();
  t.ui.navigate('plan');
  checkStatus('未运行',false);
  Object.assign(collection,{enabled:true,phase:'waiting'});
  await t.ui.refresh();
  checkStatus('已启用 · 等待开盘',false);
  assert.equal(step('plan').dataset.waiting,'true');
  assert.equal(t.get('workspacePlanStatus').dataset.waiting,'true');
  assert.equal(t.get('workspaceRunStatus').dataset.tone,'waiting');
  assert.equal(t.get('workspaceRunStatus').textContent,'已启用 · 等待开盘');
  for(const page of ['execution','monitor','activity'])assert.equal(step(page).dataset.running,'false');
  collection.phase='running';
  Object.assign(live,{running:true,collectorRunning:true});
  Object.assign(trader,{running:true,active:true});
  await t.ui.refresh();
  checkStatus('正常运行',true);
  assert.equal(t.get('workspacePlanStatus').dataset.waiting,'false');
  t.ui.navigate('activity');
  assert.equal(step('activity').getAttribute('aria-current'),'step');
  assert.equal(step('plan').getAttribute('aria-current'),null);
  assert.equal(step('monitor').dataset.running,'true');
  assert.equal(step('activity').dataset.running,'true');
  checkStatus('正常运行',true);
  Object.assign(collection,{enabled:false,phase:'paused'});
  Object.assign(trader,{running:false,active:false});
  await t.ui.refresh();
  checkStatus('未运行',false);
  assert.equal(t.get('workspacePlanStatus').dataset.waiting,'false');
  assert.equal(step('execution').dataset.running,'true');
  assert.notEqual(step('monitor').dataset.running,'true');
  assert.notEqual(step('activity').dataset.running,'true');
  live.running=false;
  await t.ui.refresh();
  assert.notEqual(step('execution').dataset.running,'true');
  checkStatus('未运行',false);
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);
});

test('a waiting schedule only appears ready for its own healthy account',async()=>{
  const {t,collection,trader,checkStatus}=await planFixture();
  Object.assign(collection,{enabled:true,phase:'waiting',lastError:'调度异常'});
  await t.ui.refresh();
  checkStatus('运行受阻',false);
  assert.equal(t.get('workspacePlanStatus').dataset.waiting,'false');
  collection.lastError=null;
  trader.offline=true;
  await t.ui.refresh();
  checkStatus('状态未知',false);
  assert.match(t.get('intradayStatus').textContent,/读取失败/);
  trader.offline=false;
  collection.accountId='other';
  await t.ui.refresh();
  checkStatus('未运行',false);
  assert.equal(t.get('workspacePlanStatus').dataset.waiting,'false');
  assert.doesNotMatch(t.get('intradayStatus').textContent,/等待开盘/);
});

test('a failed status read, blocked strategy or account change clears a previously running indicator',async()=>{
  const {t,account,live,trader,collection,step,checkStatus}=await planFixture();
  Object.assign(collection,{enabled:true,phase:'running'});
  Object.assign(live,{running:true,collectorRunning:true});
  Object.assign(trader,{running:true,active:true});
  await t.ui.refresh();
  checkStatus('正常运行',true);
  trader.offline=true;
  await t.ui.refresh();
  checkStatus('状态未知',false);
  trader.offline=false;
  trader.lastError='模拟信号未通过检查';
  await t.ui.refresh();
  checkStatus('运行受阻',false);
  trader.lastError=null;
  await t.ui.refresh();
  checkStatus('正常运行',true);
  account.halted=true;
  await t.ui.refresh();
  checkStatus('风控暂停',false);
  account.halted=false;
  account.id='account-b';
  await t.ui.refresh();
  checkStatus('未运行',false);
  assert.notEqual(step('execution').dataset.running,'true');
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);
});

test('paper opens on the flow and navigating functions retains draft inputs without creating accounts or starting work',()=>fixture(async(t,desk)=>{
  assert.equal(t.ui.getPage(),'flow');
  const views=['viewScreen','viewSetup','viewExecution','viewMonitor','viewReview','viewAccounts','viewTools'];
  assert.ok(views.every(id=>t.get(id).hidden));assert.equal(t.get('moduleHeading').hidden,true);
  t.ui.navigate('setup');t.get('setupName').value='保留的账户草案';t.get('setupTargets').value='000001 10 auto';
  for(const page of ['screen','execution','plan','monitor','review','accounts','tools','flow']){
    t.ui.navigate(page);assert.equal(t.ui.getPage(),page);
    assert.equal(views.filter(id=>!t.get(id).hidden).length,page==='flow'?0:1);
  }
  t.ui.navigate('setup');assert.equal(t.get('setupName').value,'保留的账户草案');assert.equal(t.get('setupTargets').value,'000001 10 auto');
  assert.equal(t.get('moduleNext').dataset.pageLink,'execution');assert.equal(t.get('modulePrevious').dataset.pageLink,'screen');
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);assert.equal(desk.accounts().accounts.length,0);
}));
test('account workspace tabs and saved-account inspection are read-only; only explicit restore changes the active account',()=>fixture(async(t,desk)=>{
  await t.click('begin');const first=desk.status().id;await t.click('begin');const second=desk.status().id;
  t.ui.navigate('plan');const revision=desk.status().revision,writes=t.calls.filter(c=>c.options.method==='POST').length;
  await t.click('workspaceTabStocks');assert.equal(t.get('workspaceStocksPanel').hidden,false);assert.equal(t.get('workspaceContent').hidden,true);assert.match(t.get('workspaceStockRows').innerHTML,/SIM001/);
  await t.click('workspaceTabRecords');assert.equal(t.get('workspaceRecordsPanel').hidden,false);assert.match(t.get('workspaceRecordIdentity').textContent,new RegExp(second));
  await t.get('workspaceAccountList').onclick({target:{closest:()=>({dataset:{workspaceAccount:first}})}});
  assert.equal(t.get('workspaceAccountPreview').hidden,false);assert.equal(t.get('workspaceRestore').disabled,false);assert.equal(desk.status().id,second);assert.equal(desk.status().revision,revision);assert.equal(t.calls.filter(c=>c.options.method==='POST').length,writes);
  await t.click('workspaceRestore');assert.equal(desk.status().id,first);assert.equal(desk.status().tradingEnabled,false);assert.equal(desk.status().signalsEnabled,false);assert.equal(t.get('workspaceAccountPreview').hidden,true);
  t.ui.navigate('execution');assert.equal(t.get('workspaceContent').hidden,false);assert.equal(t.get('moduleNext').dataset.pageLink,'plan');
}));

test('account workspace preserves draft configuration while visiting steps and tabs',()=>fixture(async(t,desk)=>{
  await t.click('begin');t.get('setupName').value='尚未保存的配置';t.ui.navigate('plan');await t.click('workspaceTabStocks');t.ui.navigate('setup');
  assert.equal(t.get('setupName').value,'尚未保存的配置');assert.equal(t.get('workspaceTabStocks').hidden,false);assert.equal(t.get('workspaceStocksPanel').hidden,true);assert.match(t.get('workspaceAccountList').innerHTML,/当前账户/);
  assert.equal(t.get('workspacePositionCount').textContent,'0');assert.equal(desk.status().orders.length,0);
}));
test('page creates virtual account, previews without write, submits once, fills new event and renders finite chart',()=>fixture(async(t,desk)=>{await t.click('begin');assert.equal(desk.status().quotes.length,3);t.get('price').value=10.5;const rev=desk.status().revision;await t.click('preview');assert.equal(desk.status().revision,rev);assert.match(t.get('previewResult').textContent,/预检通过/);await t.submit('orderForm');assert.equal(desk.status().orders.length,1);assert.equal(desk.status().trades.length,0);await t.click('step');assert.ok(desk.status().trades.length);assert.match(t.get('orders').innerHTML,/部分成交/);assert.match(t.get('quotes').innerHTML,/SIM001/);assert.ok(t.canvas.some(c=>c[0]==='lineTo'));assert.match(t.get('tradeStats').textContent,/已实现/);assert.equal(t.stored.size,0);}));
test('amend from table keeps partial fill and delete/restore never reexecutes it',()=>fixture(async(t,desk)=>{await t.click('begin');t.get('price').value=10.5;await t.submit('orderForm');await t.click('step');const id=desk.status().orders[0].id,oldFill=desk.status().orders[0].filled;await t.get('orders').onclick({target:{closest:()=>({disabled:false,dataset:{orderAction:'amend',orderId:id}})}});assert.equal(t.get('amendPanel').hidden,false);t.get('amendQty').value=100;await t.submit('amendForm');assert.equal(desk.status().orders.find(o=>o.id===id).filled,oldFill);const fresh=desk.status().orders[0].id;for(const action of ['archive','restore-order']){t.get('orders').onclick({target:{closest:()=>({disabled:false,dataset:{orderAction:action,orderId:fresh}})}});await t.flush();}assert.equal(desk.status().orders[0].status,'已撤单');assert.equal(desk.status().orders[0].archived,false);assert.equal(desk.status().integrity.ok,true);}));
test('lost successful response retains exact request and retry does not duplicate order',()=>fixture(async(t,desk)=>{await t.click('begin');await t.submit('orderForm');assert.equal(desk.status().orders.length,1);assert.equal(t.stored.size,1);assert.equal(t.get('uncertain').hidden,false);assert.equal(t.get('submit').disabled,true);const pending=JSON.parse([...t.stored.values()][0]);await t.click('retry');assert.equal(desk.status().orders.length,1);assert.equal(t.stored.size,0);const writes=t.calls.filter(c=>c.url.endsWith('/action'));assert.equal(writes[0].options.body,writes[1].options.body);assert.ok(pending.body.request_id);},{failAfterCommit:true}));
test('reload with unresolved request can query durable receipt without retrying mutation',()=>fixture(async(t,desk)=>{await t.click('begin');await t.submit('orderForm');const reloaded=await deskUI(desk,{stored:t.stored});assert.equal(reloaded.get('uncertain').hidden,false);await reloaded.click('resolve');assert.equal(t.stored.size,0);assert.equal(desk.status().orders.length,1);assert.equal(reloaded.calls.filter(c=>c.options.method==='POST').length,0);},{failAfterCommit:true}));
test('signal UI requires explicit enable and strategy orders preserve signal IDs',()=>fixture(async(t,desk)=>{await t.click('begin');assert.equal(t.get('sendSignal').disabled,true);await t.click('signals');t.get('price').value=10.5;t.get('signalId').value='virtual-001';await t.click('sendSignal');await t.click('step');assert.equal(desk.status().trades[0].signalId,'virtual-001');await t.click('signals');assert.equal(desk.status().signalsEnabled,false);assert.match(t.get('events').innerHTML,/已关闭/);}));
test('export UI contains fills and CSV protects formula-like text',()=>fixture(async(t)=>{await t.click('begin');t.get('price').value=10.5;await t.submit('orderForm');await t.click('step');await t.click('exportJson');await t.click('exportTrades');await t.click('exportFlows');assert.ok(t.downloads.filter(d=>d.parts).length===3);assert.ok(t.downloads.some(d=>d.parts?.[0].includes('paper.execution-report.v1')));assert.match(t.ui.csv([['=CMD()','@a',-3]]),/"'=CMD\(\)"/);assert.match(t.ui.csv([['=CMD()','@a',-3]]),/"-3"/);}));
test('external account UI stays empty, blocks auto virtual data and exposes metadata binding',()=>fixture(async(t,desk)=>{await t.click('beginExternal');assert.equal(desk.status().source,'external');assert.equal(t.get('step').disabled,true);assert.equal(t.get('bindingPanel').hidden,false);assert.equal(t.get('submit').disabled,true);assert.equal(desk.status().trades.length,0);await t.click('contract');assert.match(t.get('contractText').textContent,/availableVolume/);t.get('verified').checked=true;await t.click('bind');assert.equal(desk.status().metadataVerified,true);assert.equal(desk.status().tradingEnabled,false);}));
