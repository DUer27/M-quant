// Recover only the documented legacy pending-only bug. Keeps original bytes and exact economic state.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,renameSync,existsSync,mkdirSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {recoverLegacyPending,auditReplay} from '../platform/quant-factor-platform/paper-account.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),dir=join(root,'outputs/live-market-data/paper-replay'),index=join(dir,'active.json');
const indexBefore=readFileSync(index,'utf8'),active=JSON.parse(indexBefore);assert.match(active.id,/^[0-9a-f-]{36}$/);
const original=join(dir,active.id+'.json'),bytes=readFileSync(original),state=JSON.parse(bytes),next=recoverLegacyPending(state);
const hash=v=>createHash('sha256').update(v).digest('hex'),path=join(dir,next.id+'.json');assert.equal(existsSync(path),false);
assert.equal(readFileSync(index,'utf8'),indexBefore);assert.equal(hash(readFileSync(original)),hash(bytes));
writeFileSync(path,JSON.stringify(next,null,2),{flag:'wx'});
assert.equal(readFileSync(index,'utf8'),indexBefore);assert.equal(hash(readFileSync(original)),hash(bytes));
const temp=index+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify({id:next.id},null,2));renameSync(temp,index);
const report={ok:true,originalId:state.id,recoveredId:next.id,originalHash:hash(bytes),originalPreserved:hash(readFileSync(original))===hash(bytes),pendingOrders:next.orders.length,
  economicsUnchanged:next.cash===state.cash&&JSON.stringify(next.position)===JSON.stringify(state.position)&&JSON.stringify(next.orders.map(o=>[o.side,o.price,o.qty,o.reserve,o.status]))===JSON.stringify(state.orders.map(o=>[o.side,o.price,o.qty,o.reserve,o.status])),integrity:auditReplay(next),newAccountFiles:1,originalAccountWrites:0,indexUpdates:1};
const out=join(root,'outputs/live-market-data/paper-bridge');mkdirSync(out,{recursive:true});writeFileSync(join(out,'legacy-recovery.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
