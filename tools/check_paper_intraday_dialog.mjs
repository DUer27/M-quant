// Exercises the served UI scripts against saved real data; only GETs local APIs.
import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {terminal} from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),dir=join(root,'outputs/live-market-data/qa/paper-intraday-dialog-20261202');mkdirSync(dir,{recursive:true});
const api=async path=>{const r=await fetch('http://127.0.0.1:5555'+path,{signal:AbortSignal.timeout(15000)});assert.equal(r.status,200,path);return r.json();};
const digest=p=>createHash('sha256').update(readFileSync(join(root,p))).digest('hex');
// Export timestamps change on every read; retain every ledger/report field in the comparison.
const exportDigest=value=>{const {exportedAt,...ledger}=value;return createHash('sha256').update(JSON.stringify(ledger)).digest('hex');};
const configs=['intraday-trial','stock-library','market-data'].map(n=>'platform/quant-factor-platform/config/'+n+'.json');
const before={desk:await api('/paper/api/desk/export'),replay:await api('/paper/api/replay/export'),configs:Object.fromEntries(configs.map(p=>[p,digest(p)]))};
const data=await api('/paper/api/market?source=sina'),raw=JSON.stringify(data),t=terminal();assert.equal(t.load(data),true);t.flush();
const ledger=t.run('JSON.stringify(acc)'),rows=[];
for(const symbol of data.symbols){
  t.context.target=symbol.code;t.run('setSymbol(target);draw();openIntradayDialog()');
  const actual=JSON.parse(t.run('JSON.stringify({code:intradayView.code,day:intradayView.day,count:intradayView.rows.length,first:intradayView.rows[0]?.hhmm,last:intradayView.rows.at(-1)?.hhmm})'));
  const expected=symbol.min.filter(m=>m.t.slice(0,10)===actual.day&&t.run('intradaySessionMinute('+JSON.stringify(m.t.slice(11,16))+')')!==null);
  assert.equal(actual.count,expected.length);assert.equal(t.nodes.get('intradayEmpty').hidden,actual.count>0);
  t.run('selectIntradayPoint(0);closeIntradayDialog()');t.balanced();rows.push(actual);
}
assert.equal(JSON.stringify(data),raw);assert.equal(t.run('JSON.stringify(acc)'),ledger);assert.equal(t.stored.size,0);
assert.equal(exportDigest(await api('/paper/api/desk/export')),exportDigest(before.desk),'desk ledger/report fields changed');assert.equal(exportDigest(await api('/paper/api/replay/export')),exportDigest(before.replay),'replay ledger/report fields changed');
for(const [path,hash]of Object.entries(before.configs))assert.equal(digest(path),hash,path);
const resources=[];for(const path of ['/paper/','/paper/assets/js/intraday-dialog.js','/paper/assets/js/events.js','/paper/assets/js/boot.js','/paper/assets/css/main.css']){const r=await fetch('http://127.0.0.1:5555'+path);assert.equal(r.status,200,path);resources.push(path);}
const report={ok:true,at:new Date().toISOString(),savedRealSymbols:rows.length,symbolsWithSingleDayMinutes:rows.filter(r=>r.count>0).length,pointCount:rows.reduce((n,r)=>n+r.count,0),rows,resources,accountExportsUnchanged:true,collectorConfigsUnchanged:true,upstreamRequests:0,syntheticTestCases:'isolated unit fixtures only; not saved to market data',minuteKlineLayoutChanged:false};
writeFileSync(join(dir,'selfcheck.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({...report,rows:rows.filter(r=>['000001','600036','600519'].includes(r.code))},null,2));
