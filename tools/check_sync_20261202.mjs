// Isolated merged-server smoke test. Uses a random test-only login key and temporary port, never vendor APIs.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const base='http://127.0.0.1:5567',key=randomUUID();
let stderr='';const child=spawn(process.execPath,['platform/quant-factor-platform/server.mjs'],{cwd:process.cwd(),env:{...process.env,PORT:'5567',HOST:'127.0.0.1',PYTHON:process.env.PYTHON||'python',MQUANT_ACCESS_KEY:key},windowsHide:true,stdio:['ignore','ignore','pipe']});child.stderr.on('data',c=>stderr=(stderr+c).slice(-2500));
try{
  let ready=false;for(let i=0;i<60;i++){try{const r=await fetch(base+'/market-data-api/service/health',{signal:AbortSignal.timeout(1000)});if(r.ok){const h=await r.json();assert.equal(h.pid,child.pid);ready=true;break;}}catch{}if(child.exitCode!==null)throw Error('isolated server exited: '+stderr);await new Promise(r=>setTimeout(r,250));}assert.ok(ready,'isolated server did not start: '+stderr);
  const denied=[];for(const path of ['/paper/api/desk/state','/market-center/api/status','/market-data-api/stock-library','/quant-engineer-api/overview']){const r=await fetch(base+path);assert.equal(r.status,401,path);denied.push(path);}
  const login=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0],headers={cookie};
  const index=await(await fetch(base+'/',{headers})).text();for(const id of ['paper-nav-link','history-data-panel','source-catalog-panel','quant-engineer-view'])assert.ok(index.includes(id),id);assert.doesNotMatch(index,/data-view-target="paper-watch"/);
  const ids=[...index.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);assert.equal(ids.length,new Set(ids).size,'duplicate HTML IDs after merge');
  const lib=await(await fetch(base+'/market-data-api/stock-library',{headers})).json();assert.equal(lib.stocks.filter(s=>s.quote).length,100);assert.equal(lib.stocks.filter(s=>s.minute).length,50);
  const script=await fetch(base+'/paper/assets/js/intraday-dialog.js',{headers});assert.equal(script.status,200);assert.match(await script.text(),/openIntradayDialog/);
  const authBefore=await(await fetch(base+'/auth/status',{headers})).json();await fetch(base+'/market-data-api/service/health');const authAfter=await(await fetch(base+'/auth/status',{headers})).json();assert.equal(authAfter.activeCount,authBefore.activeCount);assert.equal(authAfter.maxSessions,null);
  const report={ok:true,at:new Date().toISOString(),isolatedPort:5567,anonymousBusinessApisDenied:denied.length,authenticatedPagesAndSources:true,nativePaperLinkRetained:true,removedPaperWatchNotRestored:true,sourceAndHistoryTabsRetained:true,uniqueHtmlIds:ids.length,quoteTargets:100,minuteTargets:50,localHealthDoesNotConsumeSession:true};
  if(process.env.MQUANT_SYNC_REPORT)writeFileSync(process.env.MQUANT_SYNC_REPORT,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
}finally{child.kill();}
