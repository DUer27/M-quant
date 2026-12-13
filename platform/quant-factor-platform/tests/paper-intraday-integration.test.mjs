import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMarketCenter} from '../market-center.mjs';
import {createPaperDesk} from '../paper-desk.mjs';
import {createPaperLiveFeed} from '../paper-live-feed.mjs';
import {createPaperIntradayTrader} from '../paper-intraday-trader.mjs';
import {createPaperAccountSetup} from '../paper-account-setup.mjs';
import {centerBatch} from './paper-quote-fixtures.mjs';

test('strategy setup, shared feed, repeated intraday signals, takeover and restart form an isolated paper workflow',async()=>{
  const root=mkdtempSync(join(tmpdir(),'mquant-intraday-workflow-'));mkdirSync(join(root,'outputs/live-market-data'),{recursive:true});writeFileSync(join(root,'outputs/live-market-data/calendar.json'),JSON.stringify({dates:['2026-12-02']}));
  let ms=Date.parse('2026-12-02T05:40:00Z'),volume=100000,signal={schema_version:'signal.v1',strategy_id:'workflow',strategy_version:'v1',signal_id:'workflow:open:1',signal_date:'2026-12-02',effective_at:'2026-12-02T13:00:00+08:00',expires_at:'2026-12-02T15:00:00+08:00',action:'TARGET_PORTFOLIO',gate_status:'ready_controlled_paper_watch',portfolio:[{symbol:'000001',asset_type:'stock',target_weight:.2,target_quantity:null}]};
  const now=()=>new Date(ms),desk=createPaperDesk({projectRoot:root,now,timers:false}),hub=createMarketCenter({projectRoot:root,now,timers:false,fetchQuotes:async()=>{const batch=centerBatch(now().toISOString(),volume);volume+=30000;return batch;}}),feed=createPaperLiveFeed({projectRoot:root,now,desk,marketCenter:hub,timers:false});
  const setup=createPaperAccountSetup({desk,now,signalProvider:()=>signal}),trader=createPaperIntradayTrader({projectRoot:root,desk,marketCenter:hub,now,signalProvider:()=>signal});let restarted;
  const body=()=>({account_id:desk.status().id,expected_revision:desk.status().revision,provider:'sina',strategy_id:'workflow',min_signal_interval_ms:5000});
  const cycle=async()=>{await hub.cycle();for(let n=0;n<12;n++)await new Promise(resolve=>setImmediate(resolve));assert.equal(hub.status().consumers.some(c=>c.busy),false);};
  try{
    const draft=setup.preview({strategy_id:'workflow',mode:'external',initial_cash:100000,allocation_scale:.5}),created=setup.create({preview_id:draft.previewId,request_id:'workflow-create'});
    assert.equal(created.tradingEnabled,false);assert.equal(created.signalsEnabled,false);assert.equal(created.positions[0].qty,0);assert.equal(hub.status().collection.running,false);
    feed.start(body());trader.startWithFeed(body(),feed);trader.startWithFeed(body(),feed);await cycle();
    assert.equal(trader.status().lastError,null);assert.equal(desk.status().orders.length,1);assert.equal(desk.status().orders[0].qty,800);assert.equal(desk.status().strategyReceiptCount,1);
    ms+=3000;await cycle();assert.equal(desk.status().trades.length,1);assert.equal(desk.status().trades[0].qty,300);assert.equal(desk.status().orders[0].status,'已失效');
    signal={...signal,signal_id:'workflow:open:2'};ms+=3000;await cycle();assert.equal(desk.status().orders.length,2);assert.equal(desk.status().strategyReceiptCount,2);assert.equal(desk.status().orders[0].qty,500);
    const before=desk.status();desk.action({...body(),request_id:'workflow-takeover',action:'manual-takeover'});trader.pause('人工接管');
    assert.equal(desk.status().orders[0].status,'已撤单');assert.equal(desk.status().trades.length,before.trades.length);assert.equal(desk.status().reservedCash,0);assert.equal(desk.status().signalsEnabled,false);assert.equal(hub.status().collection.running,true);
    trader.dispose();restarted=createPaperIntradayTrader({projectRoot:root,desk,marketCenter:hub,now,signalProvider:()=>signal});assert.equal(restarted.status().running,false);restarted.startWithFeed(body(),feed);ms+=3000;await cycle();
    assert.equal(restarted.status().lastEvent.result,'recovered');assert.equal(desk.status().orders.length,2);assert.equal(desk.status().strategyReceiptCount,2);assert.equal(desk.status().integrity.ok,true);assert.equal(desk.status().brokerExecutionAllowed,false);
  }finally{restarted?.dispose();trader.dispose();feed.dispose();hub.dispose();desk.dispose();rmSync(root,{recursive:true,force:true});}
});
