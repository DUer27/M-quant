import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/sina-combined');
const json=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.json();};
const options=await json('/market-data-api/source-options');assert.deepEqual(options.sources.map(s=>s.id),['tdx-history','tdx','sina']);
const data=await json('/paper/api/market?source=sina'),network=await json('/paper/api/market?source=network'),history=await json('/paper/api/market?source=history');
assert.equal(data.symbols.length,50);assert.equal(data.meta.executionAllowed,false);
const t=terminal();assert.equal(t.load(data),true);t.flush();t.balanced();
let minutes=0,daily=0;
for(const s of data.symbols) {
  const n=network.symbols.find(v=>v.code===s.code),h=history.symbols.find(v=>v.code===s.code);
  assert.deepEqual(s.day,h.day);assert.deepEqual(s.min,n.min);assert.deepEqual(s.quote,n.quote);assert.deepEqual(s.depth,n.depth);
  assert.equal(s.provenance.dailyAdjust,'qfq');assert.equal(s.provenance.minuteAdjust,'none');assert.equal(s.provenance.strategyEligible,false);
  minutes+=s.min.length;daily+=s.day.length;
  t.context.code=s.code;t.run('setSymbol(code)');
  for(const tf of ['分时','1分','日','周','月','季','年']) {
    t.context.tf=tf;t.run('setTimeframe(tf)');assert.ok(t.run('state.data'));
    assert.equal(t.run('state.data.adjust'),['分时','1分'].includes(tf)?'none':'qfq');
    if(tf==='分时')assert.equal(t.run('state.data.prevClose'),s.prevClose);
    t.flush();t.balanced();t.calls.length=0;
  }
}
assert.equal(t.stored.size,0);assert.equal(t.nodes.get('executionDock').hidden,true);
const html=await(await fetch(base+'/paper/')).text();assert.match(html,/option value="sina"/);assert.doesNotMatch(html,/option value="(?:network|history)"/);
const baseline=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));
for(const [path,hash] of Object.entries(baseline))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),hash,path);
const status=await json('/market-data-api/intraday/status?light=1');assert.equal(status.automatic_enabled,false);
const report={ok:true,checkedAt:new Date().toISOString(),stocks:50,dailyBars:daily,minuteBars:minutes,periods:['分时','1分','日','周','月','季','年'],originalValuesUnchanged:true,perSeriesAdjustmentVerified:true,
  strategyEligible:false,accountWrites:0,protectedFiles:Object.keys(baseline).length,newCollectionRequests:0,automaticEnabled:false,visualAcceptance:false};
writeFileSync(join(out,'selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
