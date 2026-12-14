import test from 'node:test';
import assert from 'node:assert/strict';
import {scanPaperCandidates, demoMinuteHistory} from '../paper-auto-scan.mjs';
import {newPaperExecution, executePaperAction, paperExecutionView, paperHash} from '../paper-execution.mjs';
import {makeBatch} from './paper-quote-fixtures.mjs';

const codes = ['SIM001','SIM002','SIM003','SIM004','SIM005'];
const intent = row => ({action:'order',code:row.code,side:row.side,qty:row.qty,type:'market'});
function execute(state, body, now=state.clock) {
  return executePaperAction(state, {...body,request_id:'exit-test-'+state.revision,account_id:state.id,
    expected_revision:state.revision}, {now}).state;
}
function targets(s, symbols) {
  return {schema_version:'signal.v1',signal_id:'adjust-'+s.day,strategy_id:'test',strategy_version:'v2',
    gate_status:'ready_local_paper_watch',signal_date:s.day,effective_at:s.day+'T09:30:00+08:00',
    expires_at:s.day+'T15:00:00+08:00',action:'TARGET_PORTFOLIO',
    portfolio:symbols.map(symbol => ({symbol,asset_type:'stock',target_weight:1/symbols.length}))};
}
function held(next=true) {
  let s = newPaperExecution({codes});
  s = execute(s,{action:'order',code:'SIM001',side:'buy',type:'market',qty:200});
  s = execute(s,{action:'step'});
  if (next) s = execute(s,{action:'next-day'});
  assert.equal(s.positions.SIM001.qty,200);
  return {s,account:paperExecutionView(s),signal:targets(s,['SIM002'])};
}
const sells = f => scanPaperCandidates(f).candidates.filter(c=>c.side==='sell');

test('先平离池持仓再开仓，未成交卖单不提前释放名额或资金', () => {
  const f = held(), before = structuredClone(f);
  const r = scanPaperCandidates(f);
  assert.deepEqual(f,before);
  assert.deepEqual(r.candidates.map(c=>[c.side,c.code]),[['sell','SIM001'],['buy','SIM002']]);
  assert.equal(r.candidates[0].qty,200);
  assert.equal(r.candidates[0].targetQuantity,0);
  assert.equal(r.candidates[0].reserve,0);
  assert.match(r.candidates[0].reason,/移出/);
  const next = execute(f.s,intent(r.candidates[0]));
  assert.equal(next.orders[0].cap,Math.round(r.candidates[0].cap*100));
  assert.equal(next.trades.length,1);
  assert.equal(scanPaperCandidates({...f,maxPositions:1}).candidates.length,1);
  f.account.availableCash = 0;
  assert.equal(scanPaperCandidates(f).candidates.length,1);
  const filled = execute(next,{action:'step'});
  assert.equal(filled.trades.at(-1).side,'sell');
  assert.ok(filled.trades.at(-1).qty > 0);
  assert.ok(paperExecutionView(filled).integrity.ok);
});

test('按目标股数、权重、可卖数量减仓，T+1、在途委托和排除列表阻止重复卖出', () => {
  const f = held();
  f.signal = targets(f.s,['SIM001']);
  assert.equal(sells(f).length,0);
  const row=f.signal.portfolio[0];
  row.target_quantity=100;
  assert.equal(sells(f)[0].qty,100);
  row.target_quantity=null;
  row.target_weight=.0012;
  assert.equal(sells(f)[0].qty,100);
  row.target_weight=0;
  f.signal.portfolio.push({symbol:'SIM002',target_weight:.2});
  assert.equal(sells(f)[0].qty,200);
  f.account.positions[0].sellable=100;
  assert.equal(sells(f)[0].qty,100);
  assert.match(sells(f)[0].reason,/部分减仓/);
  assert.equal(sells({...f,excludedCodes:{SIM001:'已跳过'}}).length,0);
  for(const side of ['buy','sell']) {
    const pending=execute(f.s,{action:'order',code:'SIM001',side,qty:100,type:'market'});
    assert.equal(sells({...f,account:paperExecutionView(pending)}).length,0);
  }
  const same = held(false);
  assert.equal(sells(same).length,0);
  assert.match(scanPaperCandidates(same).skipped.find(x=>x.code==='SIM001').reason,/T\+1/);
});

test('缺少有效目标、行情、成交量、准入或账本核对时不卖出', () => {
  const base = held();
  for(const change of [
    f=>{f.signal.portfolio=[];}, f=>{f.signal.portfolio[0].target_weight=-1;},
    f=>{f.signal.portfolio[0].target_weight=0;}, f=>{f.signal.cash_target_weight=' ';},
    f=>{f.signal.action='RECORD_ONLY';}, f=>{f.signal.gate_status='closed';},
    f=>{f.signal.expires_at=f.s.clock;}, f=>{f.signal.signal_date='2026-12-02';},
    f=>{f.account.quotes[0].availableVolume=0;}, f=>{delete f.account.quotes[0].availableVolume;},
    f=>{f.account.quotes[0].sourceTime='2026-12-02T01:30:00Z';}, f=>{f.account.quotes[0].status='suspended';},
    f=>{f.account.quotes.splice(1,1);}, f=>{f.account.integrity.ok=false;}, f=>{f.account.halted=true;},
    f=>{f.account.risk.maxOrders=f.account.orders.length;}
  ]) {
    const f=structuredClone(base);
    change(f);
    assert.deepEqual(sells(f),[],String(change));
  }
});

test('AI 演练按模拟日重新计算，首日建仓，次日仅在有效样本确认低分后退出', () => {
  let s=newPaperExecution({codes});
  const run=()=>scanPaperCandidates({mode:'ai',account:paperExecutionView(s),signal:targets(s,codes),
    history:demoMinuteHistory(codes,s.clock)});
  const dayOne=run();
  assert.ok(dayOne.candidates.every(c=>c.side==='buy' && c.score>50));
  for(const row of dayOne.candidates) s=execute(s,intent(row));
  s=execute(s,{action:'step'});
  assert.ok(s.trades.length>0);
  s=execute(s,{action:'next-day'});
  const candidates=run().candidates;
  const exits=candidates.filter(c=>c.side==='sell');
  assert.equal(exits.length,s.trades.length);
  assert.ok(exits.every(c=>c.score<=50 && c.evidence?.trainingHash && c.qty===200));
  assert.ok(candidates.some(c=>c.side==='buy' && c.score>50));
  const f={mode:'ai',account:paperExecutionView(s),signal:targets(s,['SIM002'])};
  assert.equal(sells(f).length,0);
  f.history=demoMinuteHistory(codes,s.clock);
  for(const bars of Object.values(f.history)) bars.at(-1).v=0;
  assert.equal(sells(f).length,0);
});

function externalPosition() {
  let s=newPaperExecution({codes:['000001'],source:'external',executionPolicy:'snapshot-delta-paper.v1'});
  const feed=(time,volume)=>s=execute(s,{action:'snapshot-batch',calendar:['2026-12-02','2026-12-03'],provider:'sina',
    batch:makeBatch(time,volume)},time);
  feed('2026-12-02T05:40:00.000Z',100000);
  s=execute(s,{action:'resume-trading'});
  s=execute(s,{action:'order',code:'000001',side:'buy',type:'market',qty:200});
  feed('2026-12-02T05:40:05.000Z',130000);
  feed('2026-12-03T05:40:00.000Z',100000);
  feed('2026-12-03T05:40:05.000Z',130000);
  const account=paperExecutionView(s,{now:s.clock});
  assert.equal(account.positions[0].sellable,200);
  const signal=targets(s,['000001']);
  signal.portfolio[0].target_quantity=100;
  account.accountSetup={sourceKind:'platform',strategyId:'test',strategyVersion:'v2',action:signal.action,allocationScale:1,
    originalTargets:structuredClone(signal.portfolio),targets:structuredClone(signal.portfolio),
    signalIdentityHash:paperHash(signal),signalId:signal.signal_id,signalDate:signal.signal_date};
  return {account,signal,now:new Date(s.clock)};
}

test('外部旧绑定账户不启用卖出，动态账户只处理已同步的完整目标', () => {
  const f=externalPosition();
  assert.equal(sells(f).length,0);
  f.account.accountSetup.dynamic=true;
  assert.equal(sells(f)[0].qty,100);
  f.signal.generated_at=f.now.toISOString();
  assert.equal(sells(f)[0].qty,100);
  f.signal.portfolio[0].target_quantity=200;
  assert.match(scanPaperCandidates(f).blocked,/不一致/);
  assert.equal(sells(f).length,0);
  f.signal.portfolio[0].target_quantity=0;
  assert.match(scanPaperCandidates(f).blocked,/保留持仓/);
});

test('外部 AI 持仓必须有已闭合、非合成且有效的分钟样本才可卖出', () => {
  const f=externalPosition();
  f.account.accountSetup.dynamic=true;
  f.mode='ai';
  const rows=Array.from({length:38},(_,i)=>{
    const c=12.1+(Math.abs(i%8-4)-4)/100;
    return {t:'2026-12-03 13:'+String(i+2).padStart(2,'0'),o:c,h:c,l:c,c,v:123,closureVerified:true};
  });
  f.history={'000001':rows};
  assert.ok(sells(f)[0].qty>0);
  for(const value of [false,undefined]) {
    rows.at(-1).closureVerified=value;
    assert.equal(sells(f).length,0);
  }
  rows.at(-1).closureVerified=true;
  rows.at(-1).synthetic=true;
  assert.equal(sells(f).length,0);
});
