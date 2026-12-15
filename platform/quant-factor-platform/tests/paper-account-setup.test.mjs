import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperDesk} from '../paper-desk.mjs';
import {analyzePaperAccountSetup,createPaperAccountSetup} from '../paper-account-setup.mjs';
import {newPaperExecution,executePaperAction,auditPaperExecution,paperHash} from '../paper-execution.mjs';
import {deskUI} from './paper-desk-ui-harness.mjs';
import {createPaperIntradayTrader} from '../paper-intraday-trader.mjs';
import {makeBatch} from './paper-quote-fixtures.mjs';

const signal=()=>({schema_version:'signal.v1',signal_id:'daily-one',strategy_id:'example',strategy_version:'v1',signal_date:'2026-12-02',effective_at:'2026-12-02T09:30:00+08:00',expires_at:'2026-12-02T15:00:00+08:00',action:'TARGET_PORTFOLIO',gate_status:'ready_controlled_paper_watch',portfolio:[{symbol:'000001',asset_type:'stock',target_weight:'0.1',target_quantity:null},{symbol:'600036',asset_type:'stock',target_weight:'0.1',target_quantity:null}],metadata:{strategy_name:'双股票策略'}});
function fixture(fn){const root=mkdtempSync(join(tmpdir(),'paper-account-setup-'));let clock=Date.parse('2026-12-02T02:00:00Z');const now=()=>new Date(clock),desk=createPaperDesk({projectRoot:root,timers:false,now}),setup=createPaperAccountSetup({desk,signalProvider:()=>signal(),now});return Promise.resolve().then(()=>fn({root,desk,setup,now,advance:ms=>clock+=ms})).finally(()=>{desk.dispose();rmSync(root,{force:true,recursive:true});});}
test('analysis derives synthetic mappings and targets without writing accounts or changing an existing account',()=>fixture(({desk,setup,root})=>{
  const old=desk.begin({request_id:'old'}),file=join(root,'outputs/live-market-data/paper-desk',old.id+'.json'),before=readFileSync(file);
  const preview=setup.preview({strategy_id:'example',mode:'virtual',initial_cash:100000});
  assert.equal(preview.count,2);assert.deepEqual(preview.codes,['SIM001','SIM002']);assert.deepEqual(preview.rows.map(row=>row.estimatedQuantity),[1000,500]);assert.equal(preview.cashWeight,.8);
  assert.deepEqual(readFileSync(file),before);assert.equal(desk.accounts().accounts.length,1);
}));
test('created custom account is named, paused, empty, version bound and repeat creation is idempotent',()=>fixture(({desk,setup})=>{
  const draft=setup.preview({strategy_id:'example',account_name:'我的演练',initial_cash:100000});
  const body={preview_id:draft.previewId,request_id:'create-custom',expected_id:null,expected_revision:null};
  const created=setup.create(body),repeated=setup.create(body);
  assert.equal(created.accountName,'我的演练');assert.equal(created.integrity.ok,true);assert.equal(created.tradingEnabled,false);assert.equal(created.signalsEnabled,false);assert.equal(created.running,false);
  assert.ok(created.positions.every(row=>row.qty===0));assert.equal(created.cash,100000);assert.equal(created.orders.length,0);assert.equal(repeated.id,created.id);assert.equal(repeated.duplicate,true);
  assert.equal(created.accountSetup.strategyVersion,'v1');assert.equal(created.accountSetup.sourceHash,draft.sourceHash);assert.equal(created.quotes[0].name,'000001 · 虚拟样本');
  assert.equal(desk.accounts().accounts[0].accountName,'我的演练');
}));
test('real quote setup keeps codes without generating quotes, positions, requests or enabling execution',()=>fixture(({setup})=>{
  const draft=setup.preview({strategy_id:'example',mode:'external'});
  assert.equal(draft.rows[0].estimatedQuantity,null);
  const created=setup.create({preview_id:draft.previewId,request_id:'external'});
  assert.deepEqual(created.quotes.map(row=>row.code),['000001','600036']);assert.equal(created.quotes[0].last,undefined);assert.equal(created.tradingEnabled,false);assert.equal(created.brokerExecutionAllowed,false);
}));
test('invalid JSON contracts, duplicate symbols, unsupported assets, bad quantities and excessive weights are blocked',()=>{
  for(const edit of [s=>s.schema_version='strategy-source',s=>s.portfolio=[],s=>s.portfolio[1].symbol='000001',s=>s.portfolio[0].asset_type='etf',s=>s.portfolio[0].symbol='688981',s=>s.portfolio[0].target_weight='',s=>s.portfolio[0].target_quantity=101,s=>s.portfolio[0].target_weight=1]){const s=signal();edit(s);assert.throws(()=>analyzePaperAccountSetup({}, {signal:s}));}
  assert.throws(()=>analyzePaperAccountSetup({risk:{orderBudget:1}},{signal:signal()}),/未知/);
});
test('manual target edits are preserved separately from the source signal and never lower risk checks',()=>fixture(({desk,setup})=>{
  const draft=setup.preview({signal:signal(),targets:[{symbol:'000001',target_weight:.5}],initial_cash:20000});assert.equal(draft.modified,true);assert.equal(draft.sourceKind,'imported');assert.equal(draft.allocationScale,.38);assert.equal(draft.rows[0].effectiveWeight,.19);
  const created=setup.create({preview_id:draft.previewId,request_id:'edited'});
  assert.equal(created.accountSetup.targets.length,1);assert.equal(created.accountSetup.originalTargets.length,2);assert.equal(created.risk.orderBudget,.2);
  const stored=desk.exportAccount().account;assert.equal(stored.initialCash,20000);
}));
test('rounded equal weights in the editor preserve the original strategy identity and explicit share targets',()=>{
  const s=signal();s.portfolio=Array.from({length:15},(_,i)=>({symbol:'600'+String(i+1).padStart(3,'0'),asset_type:'stock',target_weight:'0.066666666666',target_quantity:i===0?100:null}));
  const result=analyzePaperAccountSetup({targets:s.portfolio.map(row=>({symbol:row.symbol,target_weight:Number((Number(row.target_weight)*100).toFixed(8))/100}))},{signal:s});
  assert.equal(result.modified,false);assert.equal(result.rows[0].target_quantity,100);assert.ok(result.cashWeight>=0);
});
test('expired draft and stale active revision cannot create or switch accounts',()=>fixture(({desk,setup,advance})=>{
  const draft=setup.preview({strategy_id:'example'});const created=desk.begin({request_id:'before'});
  assert.throws(()=>setup.create({preview_id:draft.previewId,request_id:'stale',expected_id:null,expected_revision:null}),/变化/);assert.equal(desk.accounts().accounts.length,1);
  advance(16*60000);assert.throws(()=>setup.create({preview_id:draft.previewId,request_id:'expired',expected_id:created.id,expected_revision:created.revision}),/失效/);
}));
test('imported configurations and additional out-of-strategy symbols do not gain automatic execution admission',()=>fixture(({root,desk,setup,now})=>{
  const center={status:()=>({collection:{running:true}}),subscribe:()=>{throw Error('must not subscribe');}};
  const trader=createPaperIntradayTrader({projectRoot:root,desk,marketCenter:center,now,signalProvider:()=>signal()});
  try{
    const imported=setup.preview({signal:signal(),mode:'external'}),account=setup.create({preview_id:imported.previewId,request_id:'imported-config'});
    assert.throws(()=>trader.start({account_id:account.id,expected_revision:account.revision,strategy_id:'example',provider:'sina'}),/导入JSON/);
    const edited=setup.preview({strategy_id:'example',mode:'external',targets:[{symbol:'600000',target_weight:.1}]}),next=setup.create({preview_id:edited.previewId,request_id:'edited-config',expected_id:account.id,expected_revision:account.revision});
    assert.throws(()=>trader.start({account_id:next.id,expected_revision:next.revision,strategy_id:'example',provider:'sina'}),/原策略未选中/);
    assert.equal(trader.status().running,false);assert.equal(desk.status().orders.length,0);
  }finally{trader.dispose();}
}));

test('account budget, selected subset and manual weights affect execution without rewriting the strategy',()=>fixture(async({root,desk,setup,now})=>{
  let consumer,active=signal();
  const center={status:()=>({collection:{running:true}}),subscribe:(_id,fn)=>{consumer=fn;return()=>{};}};
  const draft=setup.preview({strategy_id:'example',mode:'external',initial_cash:100000,allocation_scale:.5,targets:[{symbol:'000001',target_weight:.3}]}),account=setup.create({preview_id:draft.previewId,request_id:'custom-execution'});
  const trader=createPaperIntradayTrader({projectRoot:root,desk,marketCenter:center,now,signalProvider:()=>active});
  try{
    trader.start({account_id:account.id,expected_revision:account.revision,strategy_id:'example',provider:'sina'});
    const batch=makeBatch('2026-12-02T02:00:00Z');desk.acceptSnapshots({account_id:account.id,batch,provider:'sina',calendar:['2026-12-02']});await consumer(batch);
    assert.equal(trader.status().lastError,null);assert.equal(desk.status().orders.length,1);assert.equal(desk.status().orders[0].qty,1200);
    assert.equal(desk.status().accountSetup.originalTargets[0].target_weight,.1);assert.equal(active.portfolio[0].target_weight,'0.1');
    active={...signal(),signal_id:'invalid-new',portfolio:[{...signal().portfolio[0],target_weight:''},signal().portfolio[1]]};await consumer(batch);assert.match(trader.status().lastError,/权重无效/);
    active={...signal(),signal_id:'new-version',strategy_version:'v2'};await consumer(batch);assert.match(trader.status().lastError,/版本/);
    active={...signal(),signal_id:'new-pool',portfolio:[{symbol:'600000',target_weight:.1}]};await consumer(batch);assert.match(trader.status().lastError,/股票池已变化/);
    assert.equal(desk.status().orders.length,1);
  }finally{trader.dispose();}
}));

test('full allocation receives a budget suggestion while explicit quantities can be cleared to automatic sizing',()=>{
  const s=signal();s.portfolio=Array.from({length:10},(_,i)=>({symbol:'600'+String(i+1).padStart(3,'0'),target_weight:.1}));
  const draft=analyzePaperAccountSetup({initial_cash:100000},{signal:s});assert.ok(Math.abs(draft.targetWeight-.89)<1e-9);assert.ok(Math.abs(draft.allocationScale-.89)<1e-9);
  const explicit=signal();explicit.portfolio[0].target_quantity=700;
  const preserved=analyzePaperAccountSetup({allocation_scale:.5},{signal:explicit});assert.equal(preserved.rows[0].estimatedQuantity,700);
  const cleared=analyzePaperAccountSetup({allocation_scale:.5,initial_cash:100000,targets:[{symbol:'000001',target_weight:.1,target_quantity:null}]},{signal:explicit});assert.equal(cleared.rows[0].estimatedQuantity,500);assert.equal(cleared.configuration.targets[0].target_quantity,null);assert.equal(cleared.configuration.originalTargets[0].target_quantity,700);
  for(const value of [0,-1,1.1,'0.5',NaN])assert.throws(()=>analyzePaperAccountSetup({allocation_scale:value},{signal:signal()}),/资金使用比例/);
});

test('lot-size shortfalls, missing prices and invalid quote timestamps are reported honestly',()=>{
  const low=analyzePaperAccountSetup({initial_cash:1000},{signal:signal()});assert.equal(low.estimatedHoldingCount,0);assert.equal(low.estimatedInvestment,0);assert.ok(low.warnings.some(w=>w.includes('2只股票')));
  const missing=analyzePaperAccountSetup({mode:'external'},{signal:signal()});assert.equal(missing.estimatedInvestment,null);assert.equal(missing.estimatedHoldingCount,null);
  const invalidTime=analyzePaperAccountSetup({mode:'external'},{signal:signal(),quotes:[{code:'000001',last:12,source_time:'invalid'}]});assert.equal(invalidTime.rows[0].stale,true);
});
test('manual takeover cancels only strategy remainder, preserves fills and manual reservations',()=>{
  let s=newPaperExecution();let serial=0;const apply=body=>{s=executePaperAction(s,{account_id:s.id,expected_revision:s.revision,request_id:'takeover-'+(++serial),...body},{now:s.clock}).state;};
  apply({action:'signals',enabled:true});apply({action:'signal',source_binding:s.sourceBinding,strategy_id:'example',signal_id:'one',code:'SIM001',side:'buy',price:10.05,qty:300});apply({action:'order',code:'SIM002',side:'buy',price:19,qty:100});apply({action:'step'});
  const trades=paperHash(s.trades),cash=s.cash,positions=paperHash(s.positions);apply({action:'manual-takeover'});
  assert.equal(s.signalsEnabled,false);assert.equal(s.running,false);assert.equal(s.orders.find(o=>o.strategyId).status,'已撤单');assert.equal(s.orders.find(o=>!o.strategyId).status,'待成交');assert.equal(paperHash(s.trades),trades);assert.equal(s.cash,cash);assert.equal(paperHash(s.positions),positions);assert.equal(auditPaperExecution(s).ok,true);
});
test('setup UI analyzes read-only, invalidates edited previews and creates one paused named account',()=>fixture(async({desk,setup,now})=>{
  const t=await deskUI(desk,{accountSetup:setup,setupCatalog:{strategies:[{strategy_id:'example',strategy_name:'双股票策略',selected_count:2,action:'TARGET_PORTFOLIO'}]},now});
  await t.click('setupLoad');t.get('setupStrategy').value='example';await t.get('setupStrategy').onchange();await t.click('setupAnalyze');assert.equal(desk.accounts().accounts.length,0);assert.match(t.get('setupSummary').textContent,/2只股票/);assert.equal(t.get('setupCreate').disabled,false);
  t.get('initialCash').value='100000';t.get('initialCash').oninput();assert.equal(t.get('setupCreate').disabled,true);await t.click('setupAnalyze');await t.click('setupCreate');assert.equal(desk.accounts().accounts.length,1);assert.equal(desk.status().tradingEnabled,false);assert.equal(desk.status().initialCash,100000);assert.match(t.get('accountHeading').textContent,/双股票策略/);
  await t.click('workspaceTabStocks');assert.match(t.get('workspaceStockRows').innerHTML,/SIM001 ← 000001/);assert.match(t.get('workspaceStockRows').innerHTML,/10%/);assert.doesNotMatch(t.get('workspaceStockRows').innerHTML,/未设目标/);
}));

test('setup UI exposes explicit shares, automatic sizing and budget changes before creation',()=>fixture(async({desk,setup,now})=>{
  const t=await deskUI(desk,{accountSetup:setup,now});t.get('setupStrategy').value='example';t.get('setupMode').value='external';
  t.get('setupTargets').value='000001 30 500\n600036 10 auto';t.get('setupAllocation').value='50';await t.click('setupAnalyze');assert.match(t.get('setupSummary').textContent,/资金比例 50%/);assert.match(t.get('setupRows').innerHTML,/显式股数优先/);
  t.get('setupTargets').value='000001 30 auto';t.get('setupTargets').oninput();assert.equal(t.get('setupCreate').disabled,true);await t.click('setupAnalyze');await t.click('setupCreate');
  assert.equal(desk.status().accountSetup.allocationScale,.5);assert.equal(desk.status().accountSetup.targets[0].target_quantity,null);assert.equal(desk.status().accountSetup.targets[0].target_weight,.3);assert.equal(desk.status().trades.length,0);
}));

test('blank optional inputs name the account after its strategy and explain equal, weighted and quantity targets',()=>{
  const source=signal(),before=paperHash(source),draft=analyzePaperAccountSetup({account_name:'  ',allocation_scale:' ',targets:''},{signal:source});
  assert.equal(draft.accountName,'双股票策略');assert.equal(draft.strategyName,'双股票策略');assert.equal(draft.recommendation.targetType,'equal_weight');assert.equal(draft.recommendation.suggestedScale,1);assert.equal(paperHash(source),before);
  const weighted=signal();weighted.portfolio[0].target_weight=.3;const w=analyzePaperAccountSetup({},{signal:weighted});assert.equal(w.recommendation.targetType,'weighted');assert.ok(Math.abs(w.suggestedScale-.19/.3)<1e-9);
  const mixed=signal();mixed.portfolio[0].target_quantity=500;assert.equal(analyzePaperAccountSetup({},{signal:mixed}).recommendation.targetType,'mixed');mixed.portfolio[1].target_quantity=300;assert.equal(analyzePaperAccountSetup({},{signal:mixed}).recommendation.targetType,'explicit_quantity');
});

test('unavailable reference quotes do not prevent generating named account targets',()=>fixture(({desk,now})=>{
  const setup=createPaperAccountSetup({desk,now,signalProvider:()=>signal(),quoteProvider:()=>{throw Error('cache unavailable');}}),draft=setup.preview({strategy_id:'example',mode:'external'});
  assert.equal(draft.count,2);assert.equal(draft.accountName,'双股票策略');assert.equal(draft.rows[0].estimatedQuantity,null);assert.ok(draft.warnings.some(row=>row.includes('参考报价暂不可用')));assert.equal(desk.accounts().accounts.length,0);
}));

test('source choice analyzes automatically, blank fields re-generate advice and actual quote creation preserves the strategy',()=>fixture(async({desk,setup,now})=>{
  const t=await deskUI(desk,{accountSetup:setup,now});t.get('setupMode').value='external';t.get('setupStrategy').value='example';await t.get('setupStrategy').onchange();await t.flush();
  assert.equal(t.get('setupName').value,'双股票策略');assert.equal(t.get('setupAllocation').value,'100');assert.equal(t.get('setupTargets').value,'000001 10 auto\n600036 10 auto');assert.match(t.get('setupAdvice').textContent,/等权组合/);assert.equal(t.get('liveCodes').value,'000001,600036');assert.equal(t.get('liveCodes').readOnly,true);assert.equal(t.get('intradayStrategyId').value,'example');
  t.get('setupAllocation').value='';t.get('setupAllocation').oninput();t.get('setupTargets').value='';t.get('setupTargets').oninput();await t.click('setupAnalyze');assert.equal(t.get('setupCreate').disabled,false);assert.equal(t.get('setupAllocation').value,'100');
  t.get('setupName').value='手工别名';t.get('setupName').oninput();await t.click('setupAnalyze');await t.click('liveBegin');
  const created=desk.status();assert.equal(created.accountName,'手工别名');assert.equal(created.accountSetup.strategyId,'example');assert.deepEqual(created.quotes.map(row=>row.code),['000001','600036']);assert.equal(created.tradingEnabled,false);assert.equal(created.trades.length,0);assert.equal(t.calls.filter(call=>call.url.endsWith('/setup-create')).length,1);assert.equal(t.calls.filter(call=>call.url.endsWith('/begin')).length,0);
}));

test('generated allocation recalculates after target edits while manual settings persist until advice is restored',()=>fixture(async({desk,setup,now})=>{
  const t=await deskUI(desk,{accountSetup:setup,now});t.get('setupStrategy').value='example';await t.get('setupStrategy').onchange();
  t.get('setupTargets').value='000001 50 auto';t.get('setupTargets').oninput();await t.click('setupAnalyze');assert.equal(t.get('setupAllocation').value,'38');
  t.get('setupAllocation').value='25';t.get('setupAllocation').oninput();t.get('setupTargets').value='000001 40 auto';t.get('setupTargets').oninput();await t.click('setupAnalyze');assert.equal(t.get('setupAllocation').value,'25');assert.match(t.get('setupTargets').value,/000001 40 auto/);
  await t.click('setupSuggest');assert.equal(t.get('setupAllocation').value,'100');assert.equal(t.get('setupTargets').value,'000001 10 auto\n600036 10 auto');assert.equal(t.get('setupName').value,'双股票策略');
}));

test('expired login shows a local error, retains the source and restores inputs without auto-writing on reload',()=>fixture(async({desk,setup,now})=>{
  const stored=new Map(),t=await deskUI(desk,{accountSetup:setup,now,stored,setupAuthExpired:true});t.get('setupMode').value='external';t.get('setupStrategy').value='example';await t.get('setupStrategy').onchange();
  assert.match(t.get('setupStatus').textContent,/登录会话已过期/);assert.equal(t.get('setupLogin').hidden,false);assert.equal(t.get('setupCreate').disabled,true);assert.equal(t.get('liveBegin').disabled,true);assert.equal(desk.accounts().accounts.length,0);
  const reloaded=await deskUI(desk,{accountSetup:setup,now,stored});assert.equal(reloaded.calls.some(call=>call.options.method==='POST'),false);assert.equal(reloaded.get('setupMode').value,'external');await reloaded.click('setupAnalyze');assert.equal(reloaded.get('setupLogin').hidden,true);assert.equal(reloaded.get('setupCreate').disabled,false);assert.equal(reloaded.get('setupName').value,'双股票策略');
}));

test('market screen source and stock codes survive catalogue reload and empty reanalysis',()=>fixture(async({desk,now})=>{
  const screenId='11111111-1111-4111-8111-111111111111',s=signal();s.strategy_id='paper_kline_adjusted_screen_v1';s.metadata={source_strategy_id:'kline_assisted_confirmation',source_strategy_name:'K线辅助确认策略'};
  const setup=createPaperAccountSetup({desk,now,screenProvider:id=>{assert.equal(id,screenId);return s;}}),result={id:screenId,dataDate:'2026-11-27',selected:[{code:'000001',name:'股票1',rank:1,score:.8,values:{weighted_kline_score:.8,trend_context:.8,distribution_risk:.1},reason:'fixture'},{code:'600036',name:'股票2',rank:2,score:.7,values:{weighted_kline_score:.7,trend_context:.7,distribution_risk:.1},reason:'fixture'}],universe:{published:2,sourceMembers:2,eligible:2},matched:2,rejectionCounts:{},note:'fixture'},marketScreen={status:()=>({state:'ready',running:false,coverage:{},result})};
  const t=await deskUI(desk,{accountSetup:setup,marketScreen,now});await t.click('screenUse');assert.equal(t.get('setupName').value,'K线辅助确认策略');assert.match(t.get('setupStrategy').innerHTML,/市场筛选/);assert.match(t.get('setupAdvice').textContent,/日线K线筛选/);assert.equal(t.get('liveCodes').value,'000001,600036');
  await t.click('setupLoad');assert.equal(t.get('setupStrategy').value,'__market_screen__');t.get('setupAllocation').value='';t.get('setupAllocation').oninput();t.get('setupTargets').value='';t.get('setupTargets').oninput();await t.click('setupAnalyze');assert.equal(t.get('setupCreate').disabled,false);assert.equal(desk.accounts().accounts.length,0);
}));

test('a delayed setup response cannot enable creation or synchronize stale codes after a field edit',()=>fixture(async({desk,setup,now})=>{
  let release;const t=await deskUI(desk,{accountSetup:{preview:body=>new Promise(resolve=>{release=()=>resolve(setup.preview(body));})},now});t.get('setupStrategy').value='example';t.get('setupMode').value='external';
  const work=t.get('setupAnalyze').onclick();await t.flush();assert.equal(typeof release,'function');t.get('initialCash').value='200000';t.get('initialCash').oninput();release();await work;await t.flush();assert.equal(t.get('setupCreate').disabled,true);assert.equal(t.get('liveBegin').disabled,true);assert.equal(t.get('setupPreview').hidden,true);assert.equal(t.get('liveCodes').value,'000001,600036,600519');assert.equal(desk.accounts().accounts.length,0);
}));

test('opening an existing strategy account fills configuration and connects execution without creating or restoring accounts',()=>fixture(async({desk,setup,root,now})=>{
  const draft=setup.preview({strategy_id:'example',mode:'external',account_name:'已保存配置',initial_cash:200000,allocation_scale:.5,targets:[{symbol:'000001',target_weight:.3,target_quantity:500}]}),created=setup.create({preview_id:draft.previewId,request_id:'saved-setup',expected_id:null,expected_revision:null});
  const file=join(root,'outputs/live-market-data/paper-desk',created.id+'.json'),before=readFileSync(file),t=await deskUI(desk,{accountSetup:setup,now});
  assert.equal(t.get('setupName').value,'已保存配置');assert.equal(t.get('setupMode').value,'external');assert.equal(t.get('initialCash').value,'200000');assert.equal(t.get('setupAllocation').value,'50');assert.equal(t.get('setupTargets').value,'000001 30 500');
  assert.equal(t.get('liveCodes').value,'000001');assert.equal(t.get('liveCodes').readOnly,true);assert.equal(t.get('liveBegin').hidden,true);assert.match(t.get('setupContext').textContent,/已关联当前账户/);assert.match(t.get('liveAccountContext').textContent,/已保存配置.*1只/);assert.equal(t.get('liveDraftContext').hidden,true);
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);assert.deepEqual(readFileSync(file),before);assert.equal(t.get('setupCreate').disabled,true);
  t.get('setupTargets').value='000001 10 auto';t.get('setupTargets').oninput();await t.ui.refresh();assert.equal(t.get('setupTargets').value,'000001 10 auto');assert.equal(t.get('liveCodes').value,'000001');assert.equal(t.get('liveDraftContext').hidden,false);
  await t.click('setupUseCurrent');assert.equal(t.get('setupTargets').value,'000001 30 500');assert.equal(t.get('liveDraftContext').hidden,true);assert.deepEqual(readFileSync(file),before);
}));

test('empty strategy choices report local reasons without mixing a new draft into current-account data',()=>fixture(async({desk,setup,now})=>{
  const draft=setup.preview({strategy_id:'example',mode:'external'});setup.create({preview_id:draft.previewId,request_id:'original',expected_id:null,expected_revision:null});
  const t=await deskUI(desk,{accountSetup:setup,now,setupCatalog:{strategies:[{strategy_id:'empty',strategy_name:'空策略',selected_count:0},{strategy_id:'other',strategy_name:'新策略',selected_count:2}]}});
  assert.match(t.get('setupStrategy').innerHTML,/value="empty" disabled/);t.get('setupStrategy').value='empty';await t.get('setupStrategy').onchange();
  assert.match(t.get('setupStatus').textContent,/0只股票/);assert.doesNotMatch(t.get('setupSource').textContent,/正在自动分析/);assert.notEqual(t.get('notice').className,'bad');assert.equal(t.get('liveCodes').value,'000001,600036');assert.equal(t.get('setupCreate').disabled,true);
  t.get('setupStrategy').value='other';await t.get('setupStrategy').onchange();assert.match(t.get('setupTargets').value,/000001/);assert.equal(t.get('liveCodes').value,'000001,600036');assert.match(t.get('liveDraftContext').textContent,/尚未创建/);
  assert.equal(desk.accounts().accounts.length,1);assert.equal(desk.status().tradingEnabled,false);
}));

test('execution reads the collection association for the exact account pool and keeps cache coverage separate from admitted quotes',()=>fixture(async({desk,setup,now,advance})=>{
  const draft=setup.preview({strategy_id:'example',mode:'external'}),account=setup.create({preview_id:draft.previewId,request_id:'collection-view',expected_id:null,expected_revision:null});
  let value={accountId:account.id,codes:['600036','000001'],targetCount:2,enabled:true,collector:{automaticEnabled:true,nextSessionAt:'2026-12-03T09:30:00+08:00'}};
  const t=await deskUI(desk,{accountSetup:setup,now,strategyCollection:{status:()=>value}});t.ui.navigate('execution');await t.flush();
  assert.match(t.get('liveCollectionContext').textContent,/已跟随当前账户.*2只.*下次/);assert.match(t.get('liveCollectionContext').textContent,/有效报价仍以上方检查为准/);
  await t.ui.refresh();await t.ui.refresh();assert.equal(t.calls.filter(call=>call.url==='/paper/api/strategy-collection/status').length,1);
  advance(16000);value={...value,codes:['000001','600519']};await t.ui.refresh();await t.flush();assert.match(t.get('liveCollectionContext').textContent,/关联尚待核对/);
  advance(16000);value={...value,codes:['000001','600036'],enabled:false};await t.ui.refresh();await t.flush();assert.match(t.get('liveCollectionContext').textContent,/尚未开启数据跟随/);
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);assert.equal(desk.status().revision,account.revision);assert.equal(desk.status().tradingEnabled,false);
}));

test('a delayed collection association cannot label a different active account and the new account is checked immediately',()=>fixture(async({desk,setup,now})=>{
  const draft=setup.preview({strategy_id:'example',mode:'external'}),old=setup.create({preview_id:draft.previewId,request_id:'old-association',expected_id:null,expected_revision:null});
  let release,count=0;const strategyCollection={status:()=>{count++;if(count===1)return new Promise(resolve=>{release=()=>resolve({accountId:old.id,codes:['000001','600036'],targetCount:2,enabled:true});});const current=desk.status();return {accountId:current.id,codes:current.quotes.map(q=>q.code),targetCount:current.quotes.length,enabled:false};}};
  const t=await deskUI(desk,{accountSetup:setup,now,strategyCollection});t.ui.navigate('execution');await t.flush();
  const next=setup.preview({strategy_id:'example',mode:'external',targets:[{symbol:'000001',target_weight:.1,target_quantity:null}]});
  const active=setup.create({preview_id:next.previewId,request_id:'new-association',expected_id:old.id,expected_revision:old.revision});await t.ui.refresh();
  assert.match(t.get('liveCollectionContext').textContent,/正在核对当前账户/);release();await t.flush();
  assert.equal(count,2);assert.equal(t.ui.getState().id,active.id);assert.equal(t.get('liveCodes').value,'000001');assert.match(t.get('liveCollectionContext').textContent,/尚未开启数据跟随/);assert.doesNotMatch(t.get('liveCollectionContext').textContent,/已跟随当前账户/);
  assert.equal(t.calls.some(call=>call.options.method==='POST'),false);assert.equal(desk.status().tradingEnabled,false);
}));

test('new setup stays empty on polling and reload, preserves draft through disconnect and checks active identity',()=>fixture(async({desk,setup,now})=>{
  const draft=setup.preview({strategy_id:'example',mode:'external',account_name:'旧配置',initial_cash:200000});
  const a=setup.create({preview_id:draft.previewId,request_id:'original'});
  assert.throws(()=>desk.action({action:'signal',account_id:a.id,expected_revision:a.revision,request_id:'other',strategy_id:'foreign'}),/其他策略/);
  const t=await deskUI(desk,{accountSetup:setup,now});
  await t.click('workspaceNew');await t.ui.refresh();
  const next=await deskUI(desk,{accountSetup:setup,now,stored:t.stored});
  for(const page of [t,next]){
    for(const id of ['setupStrategy','setupName','setupTargets','setupAllocation'])assert.equal(page.get(id).value,'',id);
    assert.equal(page.get('initialCash').value,'1000000');assert.equal(page.get('setupMode').value,'virtual');
    assert.equal(page.get('setupCreate').disabled,true);
    assert.equal(page.calls.some(call=>call.options.method==='POST'),false);
  }
  next.get('setupName').value='新草稿';next.get('setupName').oninput();
  const status=desk.status;desk.status=()=>{throw Error('断开连接');};
  await next.ui.refresh();assert.match(next.get('workspaceAccountCompact').textContent,/旧配置/);
  assert.equal(next.get('begin').disabled,true);assert.equal(next.get('deskOffline').hidden,false);
  desk.status=status;await next.ui.refresh();assert.equal(next.get('setupName').value,'新草稿');
  const other=desk.begin({expected_id:a.id,expected_revision:a.revision,request_id:'parallel'});
  await next.click('begin');assert.equal(desk.status().id,other.id);
  assert.equal(desk.accounts().accounts.length,2);
}));
test('desk UI confirms delete and recovery before switching same-name accounts, with a persistent receipt',()=>fixture(async({desk,setup,now})=>{
  const t=await deskUI(desk,{accountSetup:setup,now});
  const select=id=>t.get('workspaceAccountList').onclick({target:{closest:()=>({dataset:{workspaceAccount:id}})}});
  for(const amount of ['45000','56000']){
    await t.click('workspaceNew');
    t.get('setupStrategy').value='example';await t.get('setupStrategy').onchange();
    t.get('initialCash').value=amount;t.get('initialCash').oninput();
    await t.click('setupAnalyze');await t.click('setupCreate');
  }
  const b=desk.status(),a=desk.accounts().accounts.find(x=>x.id!==b.id);
  assert.ok(a);assert.match(t.get('deskFeedback').textContent,/已保存/);
  await t.click('workspaceAccountToggle');await select(a.id);await t.click('deskDelete');
  assert.equal(desk.accounts().deleted.length,0);await t.click('deskDelete');
  assert.equal(desk.accounts().deleted.length,1);await t.click('deskBin');await select(a.id);
  await t.click('workspaceRestore');assert.equal(desk.status().id,b.id);
  await select(a.id);await t.click('workspaceRestore');await t.ui.refresh();
  assert.equal(desk.status().initialCash,45000);assert.equal(t.get('initialCash').value,'45000');
  assert.ok(t.get('deskFeedback').textContent.includes(b.id.slice(0,8)));assert.equal(desk.status().accountSetup.strategyId,'example');
}));
