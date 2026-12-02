// Actual saved data, isolated accounts only. Does not create or trade a production portfolio.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,readdirSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperReplay} from '../platform/quant-factor-platform/paper-replay.mjs';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),base='http://127.0.0.1:5555',out=join(root,'outputs/live-market-data/paper-portfolio');mkdirSync(out,{recursive:true});
function protect() {
  const result={};const walk=path=>{if(!existsSync(path))return;for(const entry of readdirSync(path,{withFileTypes:true})){const file=join(path,entry.name);if(entry.isDirectory())walk(file);else result[relative(root,file)]=createHash('sha256').update(readFileSync(file)).digest('hex');}};
  for(const path of ['outputs/live-market-data/paper-replay','platform/quant-factor-platform/config','outputs/live-market-data/tdx-history/cache','outputs/live-market-data/tdx-local','outputs/live-market-data/intraday-trial/validation'])walk(join(root,path));return result;
}
if(process.argv.includes('--snapshot')){const before=protect();writeFileSync(join(out,'before.json'),JSON.stringify(before,null,2));console.log(JSON.stringify({protectedFiles:Object.keys(before).length}));process.exit(0);}
const get=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.json();};
const before=JSON.parse(readFileSync(join(out,'before.json'),'utf8'));assert.deepEqual(protect(),before);
const original=await get('/paper/api/replay/state'),auto=await get('/market-data-api/intraday/status?light=1'),market=await get('/paper/api/market?source=tdx-history');
const html=await(await fetch(base+'/paper/')).text();for(const id of ['portfolioSetup','portfolioDefaults','portfolioStockPicker','portfolioBegin','portfolioAccount','portfolioPositions'])assert.match(html,new RegExp('id="'+id+'"'));
const headers={'Content-Type':'application/json'};
const invalid=await fetch(base+'/paper/api/replay/begin',{method:'POST',headers,body:JSON.stringify({source:'tdx-history',codes:['000001','000001'],expected_id:original.id,expected_revision:original.revision})});assert.equal(invalid.status,400);
const groups=[['000001','600036','600519'],market.symbols.slice(0,10).map(s=>s.code)],results=[];
const temp=mkdtempSync(join(tmpdir(),'mquant-portfolio-real-'));
try {
  const api=createPaperReplay({projectRoot:temp,market:{get:()=>market}});
  for(const codes of groups) {
    const previous=api.status();let v=api.begin({source:'tdx-history',codes,expected_id:previous.id,expected_revision:previous.revision});
    const dataHash=v.dataHash,startDate=v.date,act=body=>v=api.action({...body,id:v.id,expected_revision:v.revision});let maxReserved=0;
    for(let n=0;n<8&&v.remaining;n++) {
      for(const code of codes) {
        const stock=v.feed.symbols.find(i=>i.code===code),p=v.positions[code];if(p.stale)continue;
        const side=p.qty>=100?'sell':'buy',qty=100,price=stock.quote.last;
        act({action:'order',code,side,qty,price});maxReserved=Math.max(maxReserved,v.reservedCash);assert.ok(v.availableCash>=0);assert.equal(v.integrity.ok,true);
      }
      act({action:'step'});assert.equal(v.integrity.ok,true);assert.ok(v.trades.every(t=>t.date>startDate));assert.equal(v.dataHash,dataHash);
      const t=terminal();t.context.view=v;t.run('applyReplay(view)');t.flush();t.balanced();assert.equal(t.run('calcAccount().total'),v.total);assert.equal(t.stored.size,0);assert.equal(t.nodes.get('portfolioAccount').hidden,false);
      for(const code of codes){t.context.selected=code;t.run('setSymbol(selected)');assert.equal(t.run('state.code'),code);assert.equal(t.nodes.get('tCode').textContent,code);}
    }
    const ledger=api.exportAccount();assert.equal(ledger.integrity.ok,true);assert.equal(ledger.equity.at(-1).total,v.total);assert.ok(ledger.equity.every(e=>e.date<=v.date));
    const old=v,index=api.accounts();v=api.restore({account_id:v.id,expected_id:index.activeId,expected_revision:index.activeRevision});assert.equal(v.dataHash,old.dataHash);assert.deepEqual(v.positions,old.positions);assert.equal(v.cash,old.cash);
    const restarted=createPaperReplay({projectRoot:temp,market:{get(){throw Error('pinned data only');}}});assert.deepEqual(restarted.status(),v);
    results.push({stocks:codes.length,codes,datesAdvanced:8,orders:v.orders.length,fills:v.trades.length,expired:v.orders.filter(o=>o.status==='已失效').length,heldSymbols:Object.values(v.positions).filter(p=>p.qty>0).length,maxReserved,integrity:v.integrity.ok,netEquityChecked:true,restored:true});
  }
}finally{rmSync(temp,{recursive:true,force:true});}
assert.ok(results.every(r=>r.fills>0));assert.deepEqual(protect(),before);assert.deepEqual(await get('/paper/api/replay/state'),original);assert.equal((await get('/market-data-api/intraday/status?light=1')).automatic_enabled,auto.automatic_enabled);
const result={ok:true,checkedAt:new Date().toISOString(),results,protectedFiles:Object.keys(before).length,userAccountWrites:0,userPendingOrders:original.orders.filter(o=>o.status==='待成交').length,newCollectionRequests:0,automaticEnabled:auto.automatic_enabled,liveExecutionAllowed:false,visualAcceptance:false};writeFileSync(join(out,'selfcheck.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
