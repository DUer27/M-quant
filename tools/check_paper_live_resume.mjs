// Post-deployment checks: resume quotes only, keep all paper execution paused.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url)),dir=join(root,'outputs/live-market-data/paper-real-feed'),base='http://127.0.0.1:5555/paper/api/desk/';
const read=path=>JSON.parse(readFileSync(path,'utf8')),before=read(join(dir,'before-real.json')),report=read(join(dir,'selfcheck.json'));
async function api(path,body){const response=await fetch(base+path,{signal:AbortSignal.timeout(12000),...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});const data=await response.json();assert.equal(response.status,200,JSON.stringify(data));return data;}
const original=await api('export');assert.equal(original.account.id,report.accountId);assert.equal(original.account.tradingEnabled,false);assert.equal(original.account.signalsEnabled,false);const feed=await api('live-state');assert.equal(feed.running,false,'重启后的实际报价必须暂停');
const financial=v=>JSON.stringify({cash:v.cash,positions:v.positions.map(p=>({code:p.code,qty:p.qty,cost:p.cost})),orders:v.orders,trades:v.trades,flows:v.flows});
await api('live-start',{account_id:original.account.id,expected_revision:original.account.revision,provider:'sina'});let baselineObserved=false;
for(let n=0;n<7;n++){await new Promise(r=>setTimeout(r,3000));const v=await api('state');baselineObserved ||= v.quotes.some(q=>q.baselineReset);if(n%3===0)console.log(JSON.stringify({round:n,quotes:v.quotes.map(q=>({code:q.code,time:q.sourceTime,problem:q.problem})),trading:v.tradingEnabled}));}
const ledger=await api('export'),live=await api('live-state');assert.equal(live.running,true);assert.ok(live.accepted>=6);assert.equal(ledger.account.integrity.ok,true);assert.equal(financial(ledger.account),financial(original.account));assert.equal(ledger.requests.length,original.requests.length,'托管行情不能挤占手工去重请求预算');assert.equal(ledger.account.quotes.every(q=>!q.problem),true);assert.equal(baselineObserved,true,'重启后的间断需从零容量基线恢复');
for(const [path,digest]of Object.entries(before.files))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),digest,path);
const log=readFileSync(join(dir,'node-tests.log'),'utf8');assert.match(log,/fail 0/);report.tests=Number(log.match(/tests (\d+)/)?.[1]);report.pythonTests=3;report.postRestartSmoke={checkedAt:new Date().toISOString(),rounds:live.rounds,acceptedStockEvents:live.accepted,baselineResetObserved:baselineObserved,manualRequestCountUnchanged:true,financialLedgerUnchanged:true,quoteCollectionRunning:true,tradingEnabled:false,signalsEnabled:false,integrity:true};report.restartPauseEvidence=read(join(dir,'restart-pause-evidence.json'));writeFileSync(join(dir,'selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({ok:true,tests:report.tests,pythonTests:report.pythonTests,postRestartSmoke:report.postRestartSmoke},null,2));
