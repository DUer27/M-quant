import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaperDesk } from '../paper-desk.mjs';
import { createPaperIntradayTrader } from '../paper-intraday-trader.mjs';
import { makeBatch } from './paper-quote-fixtures.mjs';

async function fixture(fn, {codes=['000001']}={}) {
  const root = mkdtempSync(join(tmpdir(), 'mquant-paper-intraday-'));
  mkdirSync(join(root, 'outputs', 'live-market-data'), { recursive: true });
  writeFileSync(join(root, 'outputs', 'live-market-data', 'calendar.json'), JSON.stringify({ dates: ['2026-12-02'] }));
  let currentMs = Date.parse('2026-12-02T05:40:02.000Z');
  const now = () => new Date(currentMs);
  const desk = createPaperDesk({ projectRoot: root, timers: false, now });
  let subscriber = null;
  const center = {
    status: () => ({ collection: { running: true }, brokerExecutionAllowed: false }),
    subscribe: (id, fn) => { subscriber = fn; return () => { subscriber = null; }; },
  };
  let activeSignal = {
    schema_version: 'signal.v1', signal_id: 'signal-open-1', strategy_id: 'demo_strategy', strategy_version: 'v1',
    generated_at: '2026-12-02T05:39:00.000Z', signal_date: '2026-12-02', effective_at: '2026-12-02T05:30:00+08:00', expires_at: '2026-12-02T15:00:00+08:00',
    action: 'TARGET_PORTFOLIO', gate_status: 'ready_controlled_paper_watch', planned_weight: '0.1', cash_target_weight: '0.9',
    portfolio: [{ symbol: '000001', asset_type: 'stock', target_weight: '0.1', target_quantity: null, rank: 1 }], provenance: { source: 'test', source_date: '2026-12-02', run_id: 'test-run' }, metadata: {},
  };
  const index = desk.accounts();
  const created = desk.begin({ source: 'external', codes, provider: 'sina', executionPolicy: 'snapshot-delta-paper.v1', initialCash: 1000000, request_id: 'create-intraday', expected_id: index.activeId, expected_revision: index.activeRevision });
  const trader = createPaperIntradayTrader({ projectRoot: root, desk, marketCenter: center, now, signalProvider: () => activeSignal });
  try { return await fn({ root, desk, trader, center, created, baseSignal: activeSignal, now, setSignal: value => { activeSignal = value; }, advance: ms => { currentMs += ms; }, push: async batch => { desk.acceptSnapshots({ account_id: created.id, batch, provider: 'sina', calendar: ['2026-12-02'] }); await subscriber?.(batch, {}); } }); }
  finally { trader.dispose(); desk.dispose(); rmSync(root, { recursive: true, force: true }); }
}

test('opens paper strategy execution after the first valid quote and submits one target intent', async () => fixture(async ({ desk, trader, created, push }) => {
  const started = trader.start({ account_id: created.id, expected_revision: desk.status().revision, provider: 'sina', strategy_id: 'demo_strategy' });
  assert.equal(started.running, true);
  await push(makeBatch('2026-12-02T05:40:00.000Z', 100000));
  const view = desk.status();
  assert.equal(view.tradingEnabled, true);
  assert.equal(view.signalsEnabled, true);
  assert.equal(view.orders.length, 1);
  assert.equal(view.orders[0].strategyId, 'demo_strategy');
  assert.equal(view.orders[0].signalId, 'signal-open-1');
  assert.match(view.orders[0].intentId, /^pi-/);
  assert.equal(trader.status().lastPlan.intentCount, 1);
}));

test('repeated market batches do not duplicate a consumed signal and may fill its existing IOC', async () => fixture(async ({ desk, trader, created, push, advance }) => {
  trader.start({ account_id: created.id, expected_revision: desk.status().revision, provider: 'sina', strategy_id: 'demo_strategy' });
  await push(makeBatch('2026-12-02T05:40:00.000Z', 100000));
  advance(3000);
  await push(makeBatch('2026-12-02T05:40:03.000Z', 130000));
  advance(3000);
  await push(makeBatch('2026-12-02T05:40:06.000Z', 160000));
  const view = desk.status();
  assert.equal(view.orders.length, 1);
  assert.equal(view.trades.length, 1);
  assert.equal(trader.status().consumedSignals.length, 1);
  assert.equal(trader.status().lastPlan.intentCount, 1);
}));

test('a new signal id after the cooldown creates a new residual target intent', async () => fixture(async ({ desk, trader, created, push, advance, setSignal, baseSignal }) => {
  trader.start({ account_id: created.id, expected_revision: desk.status().revision, provider: 'sina', strategy_id: 'demo_strategy', min_signal_interval_ms: 5000 });
  await push(makeBatch('2026-12-02T05:40:00.000Z', 100000));
  setSignal({ ...baseSignal, signal_id: 'signal-open-2', planned_weight: '0.2', cash_target_weight: '0.8', portfolio: [{ ...baseSignal.portfolio[0], target_weight: '0.2' }] });
  advance(31000);
  await push(makeBatch('2026-12-02T05:40:31.000Z', 130000));
  const view = desk.status();
  assert.equal(view.orders.length, 2);
  assert.equal(view.orders.filter(order => order.signalId === 'signal-open-2').length, 1);
  assert.equal(trader.status().consumedSignals.length, 2);
}));

test('expired strategy signal is blocked without creating an order', async () => fixture(async ({ desk, trader, created, push, setSignal, baseSignal }) => {
  const expired = { ...baseSignal, signal_id: 'signal-expired', effective_at: '2026-12-02T05:00:00+08:00', expires_at: '2026-12-02T13:00:00+08:00' };
  setSignal(expired);
  trader.start({ account_id: created.id, expected_revision: desk.status().revision, provider: 'sina', strategy_id: 'demo_strategy' });
  await push(makeBatch('2026-12-02T05:40:00.000Z', 100000));
  assert.equal(desk.status().orders.length, 0);
  assert.match(trader.status().lastError, /过期/);
}));

test('manual pause while a signal response is pending prevents late auto-enabling or submitting',()=>fixture(async({desk,trader,created,push,setSignal,baseSignal})=>{
  let release;setSignal(new Promise(resolve=>{release=resolve;}));
  trader.start({account_id:created.id,expected_revision:desk.status().revision,provider:'sina',strategy_id:'demo_strategy'});
  const work=push(makeBatch('2026-12-02T05:40:00.000Z',100000));
  trader.pause('人工接管');release(baseSignal);await work;
  assert.equal(desk.status().orders.length,0);assert.equal(desk.status().tradingEnabled,false);assert.equal(trader.status().running,false);
}));

const startBody=(desk,strategy_id='demo_strategy')=>({account_id:desk.status().id,expected_revision:desk.status().revision,provider:'sina',strategy_id});
function twoStockBatch(time,volume){const b=makeBatch(time,volume);b.codes.push('600036');for(const p of b.providers)p.data.push({...structuredClone(p.data[0]),code:'600036'});return b;}

test('existing feed is reused, duplicate start is harmless and a conflicting feed is refused',()=>fixture(({desk,trader,created})=>{
  let calls=0;const feed={status:()=>({running:true,accountId:created.id,provider:'sina',collectorRunning:true}),start:()=>{calls++;},pause:()=>{throw Error('must not pause existing feed');}};
  assert.equal(trader.startWithFeed(startBody(desk),feed).trader.running,true);assert.equal(trader.startWithFeed(startBody(desk),feed).trader.running,true);assert.equal(calls,0);
  assert.throws(()=>trader.startWithFeed(startBody(desk),{...feed,status:()=>({...feed.status(),provider:'tencent'})}),/其他账户或来源/);
}));

test('persistent ledger receipt prevents resubmission after controller loss and rejects changed content under the same ID',()=>fixture(async({root,desk,trader,center,created,push,now,baseSignal})=>{
  trader.start(startBody(desk));await push(makeBatch('2026-12-02T05:40:00Z'));assert.equal(desk.status().strategyReceiptCount,1);trader.dispose();
  unlinkSync(join(root,'outputs/live-market-data/paper-intraday/controller.json'));
  let signal={...baseSignal,generated_at:'2026-12-02T05:40:02Z'};
  const restarted=createPaperIntradayTrader({projectRoot:root,desk,marketCenter:center,now,signalProvider:()=>signal});
  try{assert.equal(restarted.status().running,false);restarted.start(startBody(desk));await push(makeBatch('2026-12-02T05:40:00Z'));assert.equal(desk.status().orders.length,1);assert.equal(restarted.status().lastEvent.result,'recovered');
    signal={...signal,portfolio:[{...signal.portfolio[0],target_weight:.15}]};await push(makeBatch('2026-12-02T05:40:00Z'));assert.match(restarted.status().lastError,/内容已经变化/);assert.equal(desk.status().orders.length,1);assert.equal(desk.status().id,created.id);
  }finally{restarted.dispose();}
}));

test('no-change signals have durable receipts and Windows-safe evidence paths',()=>fixture(async({root,desk,trader,push,setSignal,baseSignal})=>{
  setSignal({...baseSignal,signal_id:'demo:2026-12-02:14:00',portfolio:[{...baseSignal.portfolio[0],target_weight:0}]});trader.start(startBody(desk));await push(makeBatch('2026-12-02T05:40:00Z'));
  assert.equal(desk.status().orders.length,0);assert.equal(desk.status().strategyReceiptCount,1);assert.equal(trader.status().lastPlan.result,'no_change');
  const receipt=desk.strategyReceipt({account_id:desk.status().id,strategy_id:'demo_strategy',signal_id:'demo:2026-12-02:14:00'});assert.equal(receipt.outcome,'no_change');
  const files=readdirSync(join(root,'outputs/live-market-data/paper-intraday/evidence'));assert.equal(files.length,1);assert.match(files[0],/^[a-f0-9]{64}\.json$/);
  await push(makeBatch('2026-12-02T05:40:00Z'));assert.equal(desk.status().strategyReceiptCount,1);assert.equal(desk.status().integrity.ok,true);
}));

test('missing stock quotes wait for a complete plan without consuming the signal',()=>fixture(async({desk,trader,push,setSignal,baseSignal})=>{
  setSignal({...baseSignal,portfolio:[baseSignal.portfolio[0],{symbol:'600036',target_weight:.1}]});trader.start(startBody(desk));await push(makeBatch('2026-12-02T05:40:00Z'));
  assert.equal(trader.status().lastEvent.result,'waiting');assert.equal(trader.status().consumedSignals.length,0);assert.equal(desk.status().orders.length,0);assert.equal(desk.status().strategyReceiptCount,0);
  await push(twoStockBatch('2026-12-02T05:40:01Z',110000));assert.equal(desk.status().orders.length,2);assert.equal(desk.status().strategyReceiptCount,1);
},{codes:['000001','600036']}));

test('a later risk failure rejects the entire multi-stock batch without writing the first order',()=>fixture(async({desk,trader,push,setSignal,baseSignal})=>{
  setSignal({...baseSignal,portfolio:[baseSignal.portfolio[0],{symbol:'600036',target_weight:.4}]});trader.start(startBody(desk));await push(twoStockBatch('2026-12-02T05:40:00Z',100000));
  assert.match(trader.status().lastError,/20%/);assert.equal(desk.status().orders.length,0);assert.equal(desk.status().reservedCash,0);assert.equal(desk.status().strategyReceiptCount,0);assert.equal(trader.status().consumedSignals.length,0);assert.equal(desk.status().integrity.ok,true);
},{codes:['000001','600036']}));

test('corrupt controller is preserved and automatic execution stays blocked',()=>fixture(({root,desk,trader,center,now,baseSignal})=>{
  trader.dispose();const file=join(root,'outputs/live-market-data/paper-intraday/controller.json'),corrupt='{broken controller';writeFileSync(file,corrupt);
  const restarted=createPaperIntradayTrader({projectRoot:root,desk,marketCenter:center,now,signalProvider:()=>baseSignal});
  try{assert.match(restarted.status().storageProblem,/损坏/);assert.throws(()=>restarted.start(startBody(desk)),/损坏/);restarted.pause();assert.equal(readFileSync(file,'utf8'),corrupt);assert.equal(desk.status().orders.length,0);}finally{restarted.dispose();}
}));

test('new signals cannot reuse rejected duplicate quotes and unsupported admission remains blocked',()=>fixture(async({desk,trader,push,setSignal,baseSignal,advance})=>{
  trader.start({...startBody(desk),min_signal_interval_ms:5000});await push(makeBatch('2026-12-02T05:40:00Z'));setSignal({...baseSignal,signal_id:'new-on-duplicate'});advance(6000);
  await push(makeBatch('2026-12-02T05:40:00Z'));assert.equal(desk.status().orders.length,1);assert.equal(trader.status().lastEvent.result,'waiting');
  setSignal({...baseSignal,signal_id:'not-admitted',gate_status:'blocked'});await push(makeBatch('2026-12-02T05:40:06Z',130000));assert.match(trader.status().lastError,/准入状态/);assert.equal(desk.status().strategyReceiptCount,1);
}));
