import test from 'node:test';
import assert from 'node:assert/strict';
import {scanPaperCandidates, demoMinuteHistory} from '../paper-auto-scan.mjs';
import {newPaperExecution, executePaperAction, paperExecutionView, paperHash} from '../paper-execution.mjs';
import {makeBatch} from './paper-quote-fixtures.mjs';

const codes = ['SIM001','SIM002','SIM003','SIM004','SIM005'];
function request(state, body, now=state.clock) {
  return executePaperAction(state, {...body, request_id:'scan-test-' + state.revision,
    account_id:state.id, expected_revision:state.revision}, {now}).state;
}
function fixture(list=codes) {
  const state = newPaperExecution({codes:list});
  const account = paperExecutionView(state);
  const signal = {
    schema_version:'signal.v1', signal_id:'example', strategy_id:'scan', strategy_version:'v1',
    gate_status:'ready_local_paper_watch', signal_date:account.day, effective_at:account.clock,
    expires_at:'2026-12-02T15:00:00+08:00', action:'TARGET_PORTFOLIO',
    portfolio:list.map((symbol,i) => ({symbol, target_weight:0.15, rank:i+1})),
  };
  return {state,account,signal,history:demoMinuteHistory(list,account.clock)};
}

test('策略与 AI 同时遵守来源、准入、时钟、权重、账本和风控门禁', () => {
  const base = fixture();
  for (const mode of ['strategy','ai']) {
    for (const change of [
      f => { f.signal.action = 'RECORD_ONLY'; },
      f => { f.signal.gate_status = 'unknown'; },
      f => { f.signal.strategy_version = ''; },
      f => { f.signal.effective_at = f.signal.expires_at; },
      f => { f.signal.expires_at = f.account.clock; },
      f => { f.signal.signal_date = '2026-11-30'; },
      f => { f.signal.portfolio[0].symbol = 'SIM002'; },
      f => { f.signal.portfolio[0].target_weight = -1; },
      f => { f.signal.portfolio[0].target_quantity = 150; },
      f => { f.signal.cash_target_weight = .3; },
      f => { f.account.halted = true; },
      f => { f.account.integrity.ok = false; },
      f => { f.account.sourceBinding = 'unknown'; },
      f => { f.account.brokerExecutionAllowed = true; },
    ]) {
      const f = structuredClone(base);
      change(f);
      const result = scanPaperCandidates({...f,mode});
      assert.equal(result.candidates.length,0, String(change));
      assert.equal(result.skipped.length,5);
      assert.ok(result.blocked);
      assert.equal(result.brokerExecutionAllowed,false);
    }
  }
});

test('扫描按来源排名和账户配置生成整手候选且不会更改账户、原始信号或行情', () => {
  const f = fixture();
  f.signal.portfolio[3].rank = 1;
  f.signal.portfolio[0].rank = 4;
  f.signal.portfolio[3].target_quantity = 200;
  const before = structuredClone(f);
  const r = scanPaperCandidates({...f,maxPositions:2});
  assert.deepEqual(f,before);
  assert.equal(r.sourceHash,paperHash(f.signal));
  assert.deepEqual(r.candidates.map(c => c.code),['SIM004','SIM002']);
  const next = scanPaperCandidates({...f,maxPositions:1,excludedCodes:{SIM004:'本信号已跳过'}});
  assert.deepEqual(next.candidates.map(c => c.code),['SIM002']);
  assert.equal(next.skipped.find(item => item.code === 'SIM004').reason,'本信号已跳过');
  assert.equal(r.candidates[0].qty,200);
  assert.equal(r.skipped.length,3);
  assert.ok(r.candidates.every(c => c.qty%100===0 && c.reserve <= f.account.total*.10 && c.sequence === 0));
  const profile = {action:'TARGET_PORTFOLIO',strategyId:'scan',strategyVersion:'v1',
    originalTargets:f.signal.portfolio, targets:[f.signal.portfolio[1]],allocationScale:.2};
  f.account.accountSetup = profile;
  const filtered = scanPaperCandidates(f);
  assert.deepEqual(filtered.candidates.map(c => c.code),['SIM002']);
  assert.equal(filtered.candidates[0].targetQuantity,1500);
  profile.strategyVersion = 'v2';
  assert.match(scanPaperCandidates(f).blocked,/版本/);
});

test('预估资金含市价保护及费用，可按同一顺序通过现有引擎，挂单和持仓不重复开仓', () => {
  const f = fixture();
  let s = f.state;
  const result = scanPaperCandidates({...f,budgetPct:20});
  for (const row of result.candidates) {
    s = request(s,{action:'order',type:'market',side:'buy',qty:row.qty,code:row.code});
    assert.equal(s.orders[0].reserve, Math.round(row.reserve * 100));
    assert.equal(s.orders[0].cap, Math.round(row.cap * 100));
  }
  assert.equal(scanPaperCandidates({...f,account:paperExecutionView(s)}).candidates.length,0);
  s = request(s,{action:'step'});
  assert.ok(s.trades.length);
  const next = scanPaperCandidates({...f,account:paperExecutionView(s)});
  for (const position of Object.entries(s.positions).filter(([,p]) => p.qty > 0)) {
    assert.ok(!next.candidates.some(c => c.code === position[0]));
  }
  f.account.availableCash = 1000;
  assert.equal(scanPaperCandidates(f).candidates.length,0);
  f.account.availableCash = f.account.cash;
  f.account.mv = f.account.total * .9;
  assert.equal(scanPaperCandidates(f).candidates.length,0);
});

test('AI 仅拟合可见的已完成分钟，保留可复核的输入、权重与样本哈希', () => {
  const f = {...fixture(), mode:'ai'};
  const result = scanPaperCandidates(f);
  assert.ok(result.candidates.length && result.skipped.length);
  assert.equal(result.candidates[0].evidence.samples,36);
  const {input, weights, trainingHash} = result.candidates[0].evidence;
  assert.match(trainingHash,/^[a-f0-9]{64}$/);
  const logit = weights.reduce((s,w,i) => s + w * input[i], 0);
  assert.equal(result.candidates[0].score,Number((100/(1 + Math.exp(-logit))).toFixed(2)));
  assert.ok(result.candidates.every(c => c.score > result.model.threshold));
  assert.ok(result.skipped.every(c => c.score <= result.model.threshold));
  for (const bars of Object.values(f.history)) {
    bars.push({...bars.at(-1), t:f.account.clock, c:1000000});
    bars.push({...bars.at(-1), t:f.signal.expires_at, c:NaN});
  }
  assert.deepEqual(scanPaperCandidates(f),result);
  assert.throws(() => demoMinuteHistory(['000001'],f.account.clock),/SIM/);
});

test('AI 缺样本、乱序、过期和午间空档不会补造数据或跨缺口训练', () => {
  const f = {...fixture(['SIM001']),mode:'ai'};
  const rows = f.history.SIM001;
  for (const bars of [[], rows.slice(-19), rows.slice(0,-10), rows.toReversed(), [...rows,rows.at(-1)],
    rows.filter((_,i)=>i!==38), rows.map(b => ({...b,o:10,l:10,h:10,c:10}))]) {
    const result = scanPaperCandidates({...f,history:{SIM001:bars}});
    assert.equal(result.candidates.length,0);
    assert.ok(result.skipped[0]?.reason);
  }
  const gap = rows.filter((_,i) => i!==20);
  const r = scanPaperCandidates({...f,history:{SIM001:gap}});
  assert.equal((r.candidates[0] || r.skipped[0]).evidence.samples,31);
});

test('真实行情账户要求最新双源校验、正确时间和来源，拒绝虚拟训练样本', () => {
  const {signal} = fixture(['SIM001']);
  const now = new Date('2026-12-02T05:40:02.000Z');
  const s = newPaperExecution({codes:['000001'],source:'external',executionPolicy:'snapshot-delta-paper.v1'});
  const loaded = request(s,{action:'snapshot-batch',calendar:['2026-12-02'],provider:'sina',batch:makeBatch()},now.toISOString());
  const account = paperExecutionView(loaded,{now:now.toISOString()});
  signal.portfolio[0].symbol = '000001';
  const f = {account,signal,now};
  assert.match(scanPaperCandidates(f).blocked,/平台策略/);
  account.accountSetup = {sourceKind:'imported',strategyId:'scan',strategyVersion:'v1',
    originalTargets:signal.portfolio, targets:[...signal.portfolio],allocationScale:1,action:signal.action};
  assert.match(scanPaperCandidates(f).blocked,/平台策略/);
  account.accountSetup.sourceKind = 'market-screen';
  account.accountSetup.targets.push({symbol:'000002',target_weight:.1});
  assert.match(scanPaperCandidates(f).blocked,/原策略外/);
  account.accountSetup.targets.pop();
  assert.equal(scanPaperCandidates(f).candidates[0].price,12.1);
  account.accountSetup.sourceKind = 'platform';
  assert.equal(scanPaperCandidates(f).candidates[0].price,12.1);
  const history = {'000001':demoMinuteHistory(['SIM001'],now).SIM001};
  assert.match(scanPaperCandidates({...f,mode:'ai',history}).skipped[0].reason,/演练样本/);
  const rows = Array.from({length:38}, (_,i) => {
    const c = 12.1 + (Math.abs(i % 8 - 4) - 4) / 100;
    return {t:'2026-12-02 13:' + String(i+2).padStart(2,'0'),o:c,h:c,l:c,c,v:123,closureVerified:true};
  });
  const confirmed = scanPaperCandidates({...f,mode:'ai',history:{'000001':rows}});
  assert.equal((confirmed.candidates[0] || confirmed.skipped[0]).evidence.samples,34);
  rows.at(-1).closureVerified = false;
  assert.match(scanPaperCandidates({...f,mode:'ai',history:{'000001':rows}}).skipped[0].reason,/闭合/);
  assert.equal(scanPaperCandidates({...f,now:new Date(+now + 20000)}).candidates.length,0);
  account.lastSnapshot.acceptedCodes = [];
  assert.equal(scanPaperCandidates(f).candidates.length,0);
});
