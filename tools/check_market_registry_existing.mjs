// Read-only production recheck. It never starts collectors, fetches market data, or submits orders.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {snapshotPhase} from '../platform/quant-factor-platform/paper-snapshot.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),dir=join(root,'outputs/live-market-data/market-center-acceptance');
const read=p=>JSON.parse(readFileSync(p,'utf8').replace(/^\uFEFF/,''));
const before=read(join(dir,'registry-before.json')),original=read(join(dir,'registry-selfcheck.json'));
const api=async path=>{const r=await fetch('http://127.0.0.1:5555'+path,{signal:AbortSignal.timeout(10000)});assert.equal(r.status,200,path);return r.json();};
const [state,account,live,replay,collector,registry]=await Promise.all(['/market-center/api/status','/paper/api/desk/state','/paper/api/desk/live-state','/paper/api/replay/state','/market-data-api/intraday/status?light=1','/market-center/api/registry'].map(api));
assert.equal(state.capabilities.perProviderOutcomes,true,'restart the service to load current statistics');
assert.equal(state.masterCount,5920);assert.equal(registry.latestImport.state,'imported');
assert.equal(state.collection.running,false);assert.equal(state.collection.active,false);assert.deepEqual(state.collection.codes,before.centerCodes);
assert.equal(account.id,before.accountId);assert.equal(account.integrity.ok,true);assert.equal(live.running,false);assert.equal(Boolean(live.active),false);
const finances=v=>({cash:v.cash,initialCash:v.initialCash,reservedCash:v.reservedCash,positions:v.positions.map(p=>({code:p.code,qty:p.qty,cost:p.cost,sellable:p.sellable})),orders:v.orders,trades:v.trades,flows:v.flows,signalsEnabled:v.signalsEnabled,tradingEnabled:v.tradingEnabled});
assert.deepEqual(finances(account),before.finances);assert.deepEqual(replay,before.replay);assert.equal(collector.automatic_enabled,before.automatic);
for(const [path,expected]of Object.entries(before.protected))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),expected,path);

const calendar=read(join(root,'outputs/live-market-data/calendar.json')).dates||[];
const db=new DatabaseSync(join(root,'outputs/live-market-data/market-center/market-center.sqlite'),{readOnly:true});
let samples;
try{
  assert.equal(Object.values(db.prepare('PRAGMA quick_check').get())[0],'ok');
  const rows=db.prepare('SELECT id,at,summary FROM batches WHERE at>=? AND at<=? ORDER BY id DESC').all(before.at,original.checkedAt).map(row=>({...row,summary:JSON.parse(row.summary)}));
  samples=original.quoteSamples.map(prior=>{
    const row=rows.find(row=>row.summary.providers.every(p=>p.rows===prior.requested));assert.ok(row,'missing persisted scale batch '+prior.requested);
    const s=row.summary,remaining=s.providers.filter(p=>p.rows>s.rejected.filter(r=>r.provider===p.provider).length);
    const providers=s.providers.map(p=>{
      const rejected=s.rejected.filter(r=>r.provider===p.provider),eligible=p.rows-rejected.length;
      const detailed=s.providerResults?.find(x=>x.provider===p.provider);
      assert.ok(detailed||eligible===0||remaining.length===1,'ambiguous historical provider outcomes');
      const accepted=detailed?.accepted??(eligible===0?0:s.accepted),duplicates=detailed?.duplicates??(eligible===0?0:s.duplicates);
      assert.equal(accepted+duplicates+rejected.length,p.rows);
      return {provider:p.provider,requestedRows:prior.requested,returnedRows:p.rows,accepted,duplicates,rejected:rejected.length,requestMs:p.requestMs??null,error:p.error||null,rejectionReasons:rejected.reduce((out,r)=>(out[r.reason]=(out[r.reason]||0)+1,out),{})};
    });
    assert.equal(providers.reduce((n,p)=>n+p.accepted,0),s.accepted);assert.equal(providers.reduce((n,p)=>n+p.duplicates,0),s.duplicates);
    const phase=snapshotPhase(row.at,calendar);assert.equal(phase,'closed','this recheck describes the saved after-hours trials only');
    return {...prior,batchId:row.id,at:row.at,sessionPhase:phase,fetchAndProcessWallMs:null,ingestMs:s.durationMs,acceptedEvents:s.accepted,duplicates:s.duplicates,rejected:s.rejected.length,providers,statisticsBasis:'persisted batch rows and per-provider rejection records; only one provider has non-rejected rows',realTimeCoverageAcceptancePassed:false,qualification:'收市后请求诊断；时间字段通过不等于有交易时段实时覆盖。完整端到端耗时未被旧版记录。'};
  });
}finally{db.close();}

// Verify the public pagination surface, not just the raw database count.
const counts={listed:0,delisted:0,SH:0,SZ:0,BJ:0},ids=new Set();
for(let offset=0;offset<state.masterCount;offset+=200){const page=await api('/market-center/api/master?limit=200&offset='+offset);assert.equal(page.total,state.masterCount);assert.equal(page.records.length,Math.min(200,state.masterCount-offset));for(const r of page.records){assert.ok(!ids.has(r.id));ids.add(r.id);counts[r.listingStatus]++;if(r.listingStatus==='listed')counts[r.exchange]++;}}
assert.deepEqual(counts,{listed:5582,delisted:338,SH:2320,SZ:2905,BJ:357});
const testLog=readFileSync(join(root,'outputs/live-market-data/market-center-tests.log'),'utf8');assert.match(testLog,/fail 0/);const tests=Number(testLog.match(/tests (\d+)/)?.[1]);assert.ok(tests>0);
const report={...original,recheckedAt:new Date().toISOString(),tests,quoteSamples:samples,realTimeScaleAcceptancePassed:false,centerRunning:state.collection.running,restoredTargets:state.collection.codes,financeUnchanged:true,originalCollectorAutomatic:collector.automatic_enabled,publicPaginationVerified:true,databaseQuickCheck:'ok',sourceRequestsInThisRecheck:0,newPaperOrders:0,newPaperTrades:0};
writeFileSync(join(dir,'registry-selfcheck.json'),JSON.stringify(report,null,2)+'\n');
writeFileSync(join(dir,'registry-existing-selfcheck.json'),JSON.stringify({ok:true,at:report.recheckedAt,counts,financeUnchanged:true,preservedFiles:Object.keys(before.protected).length,automatic:collector.automatic_enabled,centerRunning:state.collection.running,liveRunning:live.running,sourceRequests:0,statisticsLoaded:true,realTimeScaleAcceptancePassed:false,quoteSamples:samples},null,2)+'\n');
console.log(JSON.stringify({ok:true,counts,financeUnchanged:true,preservedFiles:Object.keys(before.protected).length,automatic:collector.automatic_enabled,centerRunning:state.collection.running,sourceRequests:0,realTimeScaleAcceptancePassed:false,quoteSamples:samples.map(({label,batchId,providers,sessionPhase,fetchAndProcessWallMs})=>({label,batchId,providers,sessionPhase,fetchAndProcessWallMs}))},null,2));
