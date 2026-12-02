import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),runtime=join(root,'outputs/live-market-data/tdx-history'),base='http://127.0.0.1:5555';
const get=async(path,status=200,options)=>{const r=await fetch(base+path,options);assert.equal(r.status,status,path);return r;};
const status=await(await get('/market-data-api/tdx/history/status')).json();
assert.equal(status.active,false);assert.equal(status.state,'synced');assert.equal(status.current_config,true);
assert.equal(status.report.coverage.ready,50);assert.equal(status.report.coverage.failed,0);assert.equal(status.report.coverage.limited,0);
const data=await(await get('/paper/api/market?source=tdx-history')).json();assert.equal(data.symbols.length,50);assert.equal(data.meta.executionAllowed,false);
const page=await(await get('/')).text(),header=page.slice(page.indexOf('<header'),page.indexOf('</header>'));
assert.doesNotMatch(header,/href="\/paper\//);assert.match(page,/class="paper-side-column"/);
await get('/assets/paper-sidebar.js');
const t=terminal();assert.equal(t.load(data),true);t.flush();
let candles=0;
for(const s of data.symbols) {
  const saved=JSON.parse(readFileSync(join(runtime,'cache',s.code+'.json'),'utf8'));
  assert.equal(saved.count,250);assert.equal(saved.rows.length,250);assert.equal(saved.last_returned_count,250);assert.equal(saved.run_id,status.report.run_id);
  assert.equal(saved.date_review.state,'dates_match');assert.equal(new Set(saved.rows.map(r=>r.date)).size,250);
  for(let i=0;i<250;i++) {
    const r=saved.rows[i],b=s.day[i];
    assert.deepEqual([b.d,b.o,b.h,b.l,b.c,b.v,b.amount],[r.date,r.open,r.high,r.low,r.close,r.volume_shares/100,r.amount_yuan]);candles++;
  }
  t.context.code=s.code;t.run('setSymbol(code)');
  for(const tf of ['日','周','月'])for(const ind of ['MACD','KDJ','BOLL']){
    t.context.tf=tf;t.context.ind=ind;t.run('setTimeframe(tf);state.ind=ind;updateLegend();draw();');t.flush();t.balanced();t.calls.length=0;
  }
}
assert.equal(t.stored.size,0);
await get('/market-data-api/tdx/history/sync',405);
await get('/market-data-api/tdx/history/sync',403,{method:'POST',headers:{Origin:'https://example.invalid','Content-Type':'application/json'},body:JSON.stringify({expected_library_version:status.pool_version})});
await get('/market-data-api/tdx/history/sync',400,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({expected_library_version:status.pool_version-1})});
const before=JSON.parse(readFileSync(join(runtime,'before.json'),'utf8'));
for(const [path,hash] of Object.entries(before))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),hash,path);
const original=await(await get('/market-data-api/intraday/status')).json();assert.equal(original.automatic_enabled,false);
const validation=JSON.parse(readFileSync(join(root,'outputs/live-market-data/intraday-trial/validation-session.json'),'utf8'));assert.equal(validation.id,'46f1b580-dc3a-4a36-bcda-d7ef0d4f211b');
const runs=readdirSync(join(runtime,'runs')).map(n=>JSON.parse(readFileSync(join(runtime,'runs',n),'utf8'))).filter(r=>r.coverage.total===50 && r.state==='synced');
const report={ok:true,checkedAt:new Date().toISOString(),coverage:status.report.coverage,candles,source:'tdx.local.daily',adjust:'none',lastDate:[...new Set(data.symbols.map(s=>s.provenance.sourceDate))],
  preservedFiles:Object.keys(before).length,originalAutomaticEnabled:original.automatic_enabled,validationSession:validation.id,accountWrites:t.stored.size,
  runs:runs.map(r=>({run_id:r.run_id,elapsed_seconds:r.elapsed_seconds,added:r.results.reduce((n,s)=>n+s.changes.added,0),revised:r.results.reduce((n,s)=>n+s.changes.revised,0),unchanged:r.results.reduce((n,s)=>n+s.changes.unchanged,0)})),
  visualAcceptance:false,note:'Actual HTTP response and all 50 stocks validated against persisted source OHLC/volume/amount; daily/week/month Canvas and three indicators checked. Browser access unavailable.'};
writeFileSync(join(runtime,'selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
