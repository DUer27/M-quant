// Saved-data acceptance on isolated historical accounts; production state stays read-only.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperReplay} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/portfolio-instructions');mkdirSync(out,{recursive:true});
function protect(){const result={};const walk=dir=>{if(!existsSync(dir))return;for(const e of readdirSync(dir,{withFileTypes:true})){const path=join(dir,e.name);if(e.isDirectory())walk(path);else result[relative(root,path)]=createHash('sha256').update(readFileSync(path)).digest('hex');}};for(const p of ['outputs/live-market-data/paper-replay','platform/quant-factor-platform/config','outputs/live-market-data/tdx-history/cache','outputs/live-market-data/tdx-local','outputs/live-market-data/intraday-trial/validation'])walk(join(root,p));return result;}
if(process.argv.includes('--snapshot')){const before=protect();writeFileSync(join(out,'before.json'),JSON.stringify(before,null,2));console.log(JSON.stringify({protectedFiles:Object.keys(before).length}));process.exit(0);}
const get=async path=>{const response=await fetch(base+path);assert.equal(response.status,200,path);return response.json();};
const before=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));assert.deepEqual(protect(),before);
const original=await get('/paper/api/replay/state'),automatic=await get('/market-data-api/intraday/status?light=1'),market=await get('/paper/api/market?source=tdx-history'),contract=await get('/paper/api/replay/instruction-contract');
assert.deepEqual(contract.accountTypes,['single','portfolio']);assert.equal(contract.liveExecutionAllowed,false);
const html=await(await fetch(base+'/paper/')).text();for(const id of ['instructionSymbol','instructionRiskSummary','instructionReceipts'])assert.match(html,new RegExp('id="'+id+'"'));
for(const path of ['/paper/assets/js/replay-ui.js','/paper/assets/css/main.css'])assert.equal((await fetch(base+path)).status,200);
const invalid=await fetch(base+'/paper/api/replay/instruction-submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({account_id:original.id,expected_revision:original.revision,instruction:{mode:'live'}})});assert.equal(invalid.status,400);
const temp=mkdtempSync(join(tmpdir(),'mquant-portfolio-instructions-')),results=[];
try {
  // Explicit Beijing cutoff for reproducible offline acceptance; not an external clock/freshness claim.
  const api=createPaperReplay({projectRoot:temp,market:{get:()=>market},now:()=>new Date('2026-12-02T12:00:00+08:00')});let serial=0;
  for(const codes of [['000001','600036','600519'],market.symbols.slice(0,10).map(s=>s.code)]) {
    const old=api.status();let v=api.begin({source:'tdx-history',codes,expected_id:old.id,expected_revision:old.revision});
    const act=body=>v=api.action({...body,id:v.id,expected_revision:v.revision});act({action:'instruction-config',enabled:true});
    let previews=0,retries=0,accepted=0,rejected=0;
    for(const [code,quantity,expected] of [['999999',100,'symbol_mismatch'],[codes[0],10000000,'budget_exceeded']]) {
      const stock=v.feed.symbols.find(s=>s.code===code)||v.feed.symbols[0],input={schema:'paper.order.v1',instruction_id:'qa-'+(++serial),strategy_id:'offline-external-sample',strategy_version:'v1',signal_id:'signal-'+serial,mode:'historical',code,signal_date:v.date,data_hash:v.dataHash,side:'buy',order_type:'limit',limit_price:stock.quote.last,quantity};
      const request={account_id:v.id,expected_revision:v.revision,instruction:input},file=join(temp,'outputs/live-market-data/paper-replay',v.id+'.json'),bytes=readFileSync(file,'utf8');
      const preview=api.previewInstruction(request);previews++;assert.equal(readFileSync(file,'utf8'),bytes);assert.equal(preview.instructionReceipt.code,expected);
      v=api.submitInstruction(request);rejected++;assert.equal(v.instructionReceipt.code,expected);const duplicate=api.submitInstruction(request);retries++;assert.equal(duplicate.duplicate,true);assert.equal(v.orders.length,0);
    }
    for(let day=0;day<6&&v.remaining;day++) {
      for(const code of codes) {
        const stock=v.feed.symbols.find(s=>s.code===code),position=v.positions[code];if(position.stale)continue;
        const side=position.qty>=100?'sell':'buy',quantity=100;
        const input={schema:'paper.order.v1',instruction_id:'qa-'+(++serial),strategy_id:'offline-external-sample',strategy_version:'v1',signal_id:'signal-'+serial,mode:'historical',code,signal_date:v.date,data_hash:v.dataHash,side,order_type:'limit',limit_price:stock.quote.last,quantity};
        const request={account_id:v.id,expected_revision:v.revision,instruction:input},file=join(temp,'outputs/live-market-data/paper-replay',v.id+'.json'),bytes=readFileSync(file,'utf8');
        const preview=api.previewInstruction(request);previews++;assert.equal(readFileSync(file,'utf8'),bytes);assert.equal(preview.revision,v.revision);
        v=api.submitInstruction(request);if(v.instructionReceipt.accepted)accepted++;else rejected++;
        const repeated=api.submitInstruction(request);retries++;assert.equal(repeated.duplicate,true);assert.equal(repeated.revision,v.revision);assert.equal(repeated.orders.length,v.orders.length);assert.equal(v.integrity.ok,true);
      }
      act({action:'step'});assert.equal(v.integrity.ok,true);assert.ok(v.availableCash>=0);
      for(const trade of v.trades){const receipt=v.instructions.receipts.find(r=>r.orderId===trade.id);assert.ok(receipt);assert.equal(trade.code,receipt.instruction.code);assert.equal(trade.instructionId,receipt.id);assert.ok(trade.date>receipt.instruction.signal_date);}
    }
    const t=terminal();t.context.view=v;t.run('applyReplay(view)');t.flush();t.balanced();assert.equal(t.nodes.get('externalInstructions').hidden,false);assert.match(t.nodes.get('instructionRiskSummary').textContent,/组合账户/);assert.match(t.nodes.get('instructionReceipts').innerHTML,/已接收/);assert.equal(Math.round(t.run('calcAccount().total')*100),Math.round(v.total*100));assert.equal(t.stored.size,0);
    const ledger=api.exportAccount();assert.equal(ledger.integrity.ok,true);assert.equal(ledger.account.instructions.receipts.length,previews);assert.equal(ledger.equity.at(-1).total,v.total);
    const firstRequest=v.instructions.receipts.find(r=>r.accepted);assert.ok(firstRequest);const index=api.accounts();v=api.restore({account_id:v.id,expected_id:index.activeId,expected_revision:index.activeRevision});assert.equal(v.instructions.enabled,false);assert.equal(v.integrity.ok,true);
    const restarted=createPaperReplay({projectRoot:temp,market:{get(){throw Error('must use pinned snapshot');}}});assert.deepEqual(restarted.status(),v);
    const duplicate=restarted.submitInstruction({account_id:v.id,expected_revision:1,instruction:firstRequest.instruction});assert.equal(duplicate.duplicate,true);assert.equal(duplicate.orders.length,v.orders.length);
    results.push({stocks:codes.length,daysAdvanced:6,readOnlyPreviews:previews,accepted,rejected,duplicateRetries:retries,orders:v.orders.length,fills:v.trades.length,expired:v.orders.filter(o=>o.status==='已失效').length,pausedOnRestore:true,originTraceChecked:true,exportAndRestartChecked:true,integrity:v.integrity.ok});
  }
}finally{rmSync(temp,{recursive:true,force:true});}
assert.ok(results.every(r=>r.fills>0));assert.deepEqual(protect(),before);assert.deepEqual(await get('/paper/api/replay/state'),original);assert.equal((await get('/market-data-api/intraday/status?light=1')).automatic_enabled,automatic.automatic_enabled);
const result={ok:true,checkedAt:new Date().toISOString(),offlineCutoff:'2026-12-02 Asia/Shanghai',results,protectedFiles:Object.keys(before).length,userAccountWrites:0,newCollectionRequests:0,automaticEnabled:automatic.automatic_enabled,originalAccount:{pending:original.orders.filter(o=>o.status==='待成交').length,archived:original.orders.filter(o=>o.archived).length,instructionsEnabled:original.instructions.enabled},liveExecutionAllowed:false,visualAcceptance:false};writeFileSync(join(out,'selfcheck.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
