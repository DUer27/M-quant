// Actual saved data, isolated accounts only. Never enables a strategy in the user's session.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createPaperReplay} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),out=join(root,'outputs/live-market-data/replay-strategy'),base='http://127.0.0.1:5555';
const get=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.json();};
const original=await get('/paper/api/replay/state'),data=await get('/paper/api/market?source=tdx-history');
const html=await(await fetch(base+'/paper/')).text();assert.match(html,/id="replayStrategy"/);assert.match(html,/id="strategyEvaluate"/);
const temp=mkdtempSync(join(tmpdir(),'mquant-strategy-real-'));const results=[];
try{
  const api=createPaperReplay({projectRoot:temp,market:{get:()=>data}});
  for(const code of ['000001','600519','600036']) {
    const previous=api.status();let v=api.begin({source:'tdx-history',code,expected_id:previous.id,expected_revision:previous.revision});
    const act=body=>v=api.action({...body,id:v.id,expected_revision:v.revision});
    assert.equal(v.strategy.enabled,false);const hash=v.dataHash;
    act({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:true});
    assert.equal(v.orders.length,0);
    while(v.remaining>0)act({action:'step'});
    const logs=v.strategy.logs,days=new Set(logs.map(l=>l.date));assert.equal(days.size,logs.length);assert.equal(hash,v.dataHash);assert.equal(v.liveExecutionAllowed,false);
    for(const o of v.orders) {
      const log=logs.find(l=>l.id===o.signalId);assert.ok(log);assert.equal(log.orderId,o.id);
      if(o.side==='buy')assert.ok(o.reserve===0);
      const fill=v.trades.find(t=>t.id===o.id);
      if(fill){assert.ok(fill.date>log.date);assert.equal(fill.strategyId,'ma5-20.v1');assert.equal(fill.signalId,log.id);}
    }
    for(const log of logs) {
      assert.ok(log.date<=v.date);
      if(log.status==='queued'&&log.signal==='BUY') {
        const amount=log.limitPrice*log.qty,fee=Math.max(amount*.00025,5)+Math.round(amount*.00001*100)/100;
        assert.ok(amount+fee<=log.risk.maxEntryBudget+.02);assert.ok(amount+fee<=log.risk.availableCash+.02);
      }
    }
    const t=terminal();t.context.view=v;t.run('applyReplay(view)');t.flush();t.balanced();assert.equal(t.stored.size,0);assert.match(t.nodes.get('strategyLogs').innerHTML,/信号日/);
    act({action:'strategy-config',strategy_id:'ma5-20.v1',enabled:false});assert.equal(v.strategy.enabled,false);
    results.push({code,evaluatedDays:logs.length,signals:logs.filter(l=>l.signal!=='HOLD').length,queued:logs.filter(l=>l.status==='queued').length,blocked:logs.filter(l=>l.status==='blocked').length,
      orders:v.orders.length,fills:v.trades.length,expired:v.orders.filter(o=>o.status==='已失效').length,lastDate:v.date,entryBudgetChecked:true});
  }
}finally{rmSync(temp,{recursive:true,force:true});}
assert.deepEqual(await get('/paper/api/replay/state'),original);
const before=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));
for(const [path,hash] of Object.entries(before))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),hash,path);
assert.equal((await get('/market-data-api/intraday/status?light=1')).automatic_enabled,false);
assert.ok(results.some(r=>r.fills>0),'At least one actual-source isolated run must exercise execution');
const report={ok:true,checkedAt:new Date().toISOString(),results,protectedFiles:Object.keys(before).length,userAccountWrites:0,newCollectionRequests:0,liveExecutionAllowed:false,visualAcceptance:false};
writeFileSync(join(out,'selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
