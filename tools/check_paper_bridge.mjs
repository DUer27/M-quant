// Real saved market samples, temporary accounts only; production accounts are read-only.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperReplay} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),out=join(root,'outputs/live-market-data/paper-bridge'),base='http://127.0.0.1:5555';
mkdirSync(out,{recursive:true});
const hash=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
function protectedFiles() {
  const paths=[];
  const walk=path=>{if(!existsSync(path))return;for(const e of readdirSync(path,{withFileTypes:true})){const p=join(path,e.name);if(e.isDirectory())walk(p);else if(e.isFile())paths.push(p);}};
  for(const p of ['platform/quant-factor-platform/config','outputs/live-market-data/paper-replay','outputs/live-market-data/tdx-history/cache','outputs/live-market-data/tdx-local','outputs/live-market-data/intraday-trial/cache','outputs/live-market-data/intraday-trial/validation'])walk(join(root,p));
  return Object.fromEntries(paths.map(p=>[relative(root,p),hash(p)]));
}
const get=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.json();};
if(process.argv.includes('--snapshot')) {
  const hashes=protectedFiles();writeFileSync(join(out,'before.json'),JSON.stringify(hashes,null,2));console.log(JSON.stringify({protectedFiles:Object.keys(hashes).length}));process.exit(0);
}
const before=protectedFiles(),original=await get('/paper/api/replay/state'),automatic=await get('/market-data-api/intraday/status?light=1');
const baseline=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));
let recovery=null;
if(existsSync(join(out,'legacy-recovery.json'))) {
  recovery=JSON.parse(readFileSync(join(out,'legacy-recovery.json'),'utf8'));
  assert.equal(recovery.originalPreserved,true);assert.equal(recovery.economicsUnchanged,true);assert.equal(recovery.integrity.ok,true);
  const oldPath=join('outputs','live-market-data','paper-replay',recovery.originalId+'.json'),newPath=join('outputs','live-market-data','paper-replay',recovery.recoveredId+'.json'),activePath=join('outputs','live-market-data','paper-replay','active.json');
  assert.equal(before[oldPath],recovery.originalHash);assert.equal(JSON.parse(readFileSync(join(root,activePath),'utf8')).id,recovery.recoveredId);
  const cleanBefore={...before},cleanBaseline={...baseline};delete cleanBefore[newPath];delete cleanBefore[activePath];delete cleanBaseline[activePath];assert.deepEqual(cleanBefore,cleanBaseline,'Only the documented recovery copy and active index may change');
}else assert.deepEqual(before,baseline,'Protected files changed during deployment');
const data=await get('/paper/api/market?source=tdx-history'),contract=await get('/paper/api/replay/instruction-contract'),index=await get('/paper/api/replay/accounts');
assert.equal(contract.schema,'paper.order.v1');assert.equal(contract.liveExecutionAllowed,false);
const html=await(await fetch(base+'/paper/')).text();for(const id of ['externalInstructions','accountManagement','instructionPreview','accountIntegrity'])assert.match(html,new RegExp('id="'+id+'"'));
for(const [,asset] of html.matchAll(/(?:src|href)="(assets\/[^\"]+)"/g))assert.equal((await fetch(base+'/paper/'+asset)).status,200);
const post=async(path,body,headers={})=>fetch(base+'/paper/api/replay/'+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
assert.equal((await post('instruction-submit',{}, {Origin:'http://example.invalid'})).status,403);
assert.equal((await post('instruction-submit',{})).status,400);
assert.equal((await post('instruction-submit',{oversized:'x'.repeat(17000)})).status,400);
assert.equal((await post('instruction-submit',{}, {'Content-Type':'text/plain'})).status,400);
assert.equal((await fetch(base+'/paper/api/replay/instruction-submit')).status,405);
const results=[],temp=mkdtempSync(join(tmpdir(),'mquant-bridge-real-'));
try {
  const api=createPaperReplay({projectRoot:temp,market:{get:()=>data}});
  for(const code of ['000001','600519','600036']) {
    const prior=api.status();let v=api.begin({source:'tdx-history',code,expected_id:prior.id,expected_revision:prior.revision});
    const act=body=>v=api.action({...body,id:v.id,expected_revision:v.revision});
    const build=(n,side)=>({account_id:v.id,expected_revision:v.revision,instruction:{schema:'paper.order.v1',instruction_id:'real-'+n,strategy_id:'isolated-qa',strategy_version:'v1',signal_id:'signal-'+n,mode:'historical',code,signal_date:v.date,data_hash:v.dataHash,side,order_type:'limit',limit_price:v.feed.symbols[0].quote.last,quantity:100}});
    act({action:'instruction-config',enabled:true});
    let accepted=0,duplicates=0;
    for(let n=0;n<Math.min(15,v.remaining);n++) {
      const body=build(n,v.position.qty?'sell':'buy'),pre=JSON.stringify(api.status());
      api.previewInstruction(body);assert.equal(JSON.stringify(api.status()),pre);
      v=api.submitInstruction(body);accepted+=Number(v.instructionReceipt.accepted);
      const retry=api.submitInstruction(body);assert.equal(retry.duplicate,true);assert.equal(retry.revision,v.revision);duplicates++;
      act({action:'step'});assert.equal(v.integrity.ok,true);
    }
    const ledger=api.exportAccount();assert.equal(ledger.integrity.ok,true);assert.equal(ledger.equity.at(-1).total,v.total);assert.ok(ledger.equity.every(e=>e.date<=v.date));
    const old=v,second=api.begin({source:'tdx-history',code,expected_id:v.id,expected_revision:v.revision}),accounts=api.accounts();
    v=api.restore({account_id:old.id,expected_id:second.id,expected_revision:second.revision});assert.equal(v.instructions.enabled,false);assert.equal(v.strategy.enabled,false);assert.equal(v.integrity.ok,true);
    const restart=createPaperReplay({projectRoot:temp,market:{get(){throw Error('must not reread market to restore');}}});assert.deepEqual(restart.status(),api.status());
    const t=terminal();t.context.view=v;t.run('applyReplay(view)');t.flush();t.balanced();assert.equal(t.stored.size,0);assert.match(t.nodes.get('accountIntegrity').textContent,/核对通过/);
    results.push({code,acceptedInstructions:accepted,duplicateRetries:duplicates,orders:v.orders.length,fills:v.trades.length,integrity:v.integrity.ok,restoredPaused:true,exportEquityRows:ledger.equity.length,archives:accounts.accounts.length});
  }
}finally{rmSync(temp,{recursive:true,force:true});}
assert.ok(results.some(r=>r.fills>0),'Real-source isolated samples must exercise model fills');
assert.deepEqual(await get('/paper/api/replay/state'),original);assert.deepEqual(protectedFiles(),before);
assert.equal((await get('/market-data-api/intraday/status?light=1')).automatic_enabled,automatic.automatic_enabled);
const report={ok:true,checkedAt:new Date().toISOString(),results,protectedFiles:Object.keys(before).length,originalUserAccountWrites:0,newRecoveryAccounts:recovery?1:0,activeIndexUpdates:recovery?1:0,recoveryPendingOrders:recovery?.pendingOrders||0,newCollectionRequests:0,automaticEnabled:automatic.automatic_enabled,productionAccountIntegrity:original.integrity,archiveCount:index.accounts.length,visualAcceptance:false,browserLimitation:'Local browser access is unavailable for this chat'};
writeFileSync(join(out,'selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
