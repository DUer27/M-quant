// Isolated first-install acceptance: the tracked bundle supplies real histories
// automatically. An optional cache directory enables a one-symbol live check.
// The production cache, account files and automatic switches are never modified.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,cpSync,copyFileSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative,sep} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {request as httpRequest} from 'node:http';
const preview=process.env.MQUANT_SOURCE_PREVIEW==='1';
const root=mkdtempSync(join(tmpdir(),'paper-first-install-')),port=5568,base='http://127.0.0.1:'+port,key=preview?(process.env.MQUANT_SOURCE_PREVIEW_KEY||randomUUID()):randomUUID(),liveDirectory=process.argv[2];
const platform=join(process.cwd(),'platform/quant-factor-platform'),out=join(root,'outputs/live-market-data'),config=join(root,'platform/quant-factor-platform/config');
mkdirSync(out,{recursive:true});mkdirSync(join(root,'platform/quant-factor-platform'),{recursive:true});cpSync(join(platform,'config'),config,{recursive:true});
mkdirSync(join(root,'outputs/sources/akshare/results'),{recursive:true});
let stderr='';const child=spawn(process.execPath,[join(platform,'server.mjs')],{cwd:process.cwd(),env:{...process.env,HOST:'127.0.0.1',PORT:String(port),PYTHON:process.env.PYTHON||'python',M_QUANT_DATA_ROOT:root,MQUANT_ACCESS_KEY:key,MQUANT_PAPER_REMOTE:'1',MQUANT_PUBLIC_ORIGIN:'https://quant.example'},windowsHide:true,stdio:['ignore','ignore','pipe']});child.stderr.on('data',s=>stderr=(stderr+s).slice(-1800));
let cookie;
try {
  let ready=false;for(let i=0;i<100;i++){try{const r=await fetch(base+'/market-data-api/service/health',{signal:AbortSignal.timeout(800)});if(r.ok&&(await r.json()).pid===child.pid){ready=true;break;}}catch{}if(child.exitCode!==null)throw Error('Isolated startup failed: '+stderr);await new Promise(r=>setTimeout(r,150));}assert.ok(ready,'Isolated server did not become ready');
  assert.equal((await fetch(base+'/paper/api/replay/state')).status,401);
  assert.equal((await fetch(base+'/paper/api/intraday?code=000001')).status,401);
  const login=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key})});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
  const get=async p=>{const r=await fetch(base+p,{headers:{cookie}});return {status:r.status,data:await r.json()};};
  assert.equal((await get('/paper/api/intraday?code=000001')).data.state,'not_ready');
  assert.equal((await get('/paper/api/intraday?code=000001&provider=tdx')).status,400);
  const crossIntraday=await fetch(base+'/paper/api/intraday',{method:'POST',headers:{cookie,'Content-Type':'application/json',Origin:'https://other.example'},body:JSON.stringify({code:'000001',provider:'sina'})});assert.equal(crossIntraday.status,403);
  const post=(p,body,extra={})=>new Promise((resolve,reject)=>{const r=httpRequest(base+p,{method:'POST',headers:{cookie,'Content-Type':'application/json',...extra}},response=>{let text='';response.on('data',s=>text+=s);response.on('end',()=>{try{resolve({status:response.statusCode,data:JSON.parse(text)});}catch(e){reject(e);}});});r.on('error',reject);r.end(JSON.stringify(body));});
  assert.equal((await get('/paper/api/replay/state')).data.available,false);
  assert.equal((await get('/auth/status')).data.maxSessions,null,'Preserve the latest shared-login update');
  const missing=await get('/paper/api/market?source=tdx-history');assert.equal(missing.status,409);assert.equal(missing.data.code,'SOURCE_NOT_READY');assert.doesNotMatch(missing.data.error,/ENOENT|stat /);
  const options=(await get('/market-data-api/source-options')).data;assert.ok(options.sources.some(s=>s.id==='sina-daily'));
  assert.equal(options.bundled_history.state,'initialized');assert.equal(options.bundled_history.imported,50);const bootData=await get('/paper/api/market?source=sina-daily');assert.equal(bootData.status,200);assert.equal(bootData.data.meta.available,50);assert.equal(bootData.data.meta.bundledHistoryStocks,50);assert.equal(existsSync(join(out,'providers/sina/daily-raw/control.json')),false,'Offline initialization must not start a vendor acquisition');
  const html=await(await fetch(base+'/paper/',{headers:{cookie}})).text();assert.match(html,/公网来源 · 无需通达信/);assert.match(html,/data-default-source="sina-daily"/);assert.match(html,/id="paperLoginNotice"/);assert.match(html,/id="paperDataGuide"/);const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);assert.equal(ids.length,new Set(ids).size);
  const codes=['000001','600036','600519'],cacheDirectory=join(out,'providers/sina/daily-raw/cache');mkdirSync(cacheDirectory,{recursive:true});
  for(const code of codes){
    if(liveDirectory)copyFileSync(join(liveDirectory,'cache',code+'.json'),join(cacheDirectory,code+'.json'));
  }
  mkdirSync(join(out,'tdx-history'),{recursive:true});writeFileSync(join(out,'tdx-history/latest.json'),'invalid TDX cache');
  const raw=await get('/paper/api/market?source=sina-daily');assert.equal(raw.status,200);assert.equal(raw.data.meta.available,50);assert.equal(raw.data.symbols[0].provenance.daily,'sina.daily.raw');
  const created=await post('/paper/api/replay/begin',{source:'sina-daily',codes});assert.equal(created.status,200);let view=created.data;assert.equal(view.accountType,'portfolio');assert.equal(view.integrity.ok,true);assert.equal(view.sourceId,'sina-daily');
  const denied=await post('/paper/api/replay/begin',{source:'sina-daily',codes,expected_id:view.id,expected_revision:view.revision},{Host:'quant.example',Origin:'https://other.example'});assert.equal(denied.status,403);
  const throughProxy=await post('/paper/api/replay/begin',{source:'sina-daily',codes,expected_id:view.id,expected_revision:view.revision},{Host:'quant.example',Origin:'https://quant.example'});assert.equal(throughProxy.status,200);view=throughProxy.data;
  const code=view.code,price=view.feed.symbols.find(s=>s.code===code).quote.last;
  const ordered=await post('/paper/api/replay/action',{id:view.id,expected_revision:view.revision,action:'order',code,side:'buy',qty:100,price});assert.equal(ordered.status,200);view=ordered.data;assert.equal(view.orders.length,1);
  const step=await post('/paper/api/replay/action',{id:view.id,expected_revision:view.revision,action:'step'});assert.equal(step.status,200);assert.equal(step.data.integrity.ok,true);
  let liveAcquisition=null;
  if(liveDirectory){
    const started=await post('/market-data-api/source-refresh',{source:'sina-daily',codes:['000001'],expected_pool_version:options.pool_version,expected_source_revision:options.source_revision});assert.equal(started.status,202);assert.equal(started.data.accepted,true);
    for(let i=0;i<45;i++){const s=(await get('/market-data-api/source-refresh?source=sina-daily')).data;if(!s.active&&s.state==='failed')assert.fail('Independent worker failed: '+s.error);if(!s.active&&s.run){liveAcquisition=s;break;}await new Promise(r=>setTimeout(r,1000));}
    assert.ok(liveAcquisition,'Independent controller did not finish');assert.equal(liveAcquisition.coverage.ready,1);assert.equal(liveAcquisition.coverage.failed,0);
    assert.equal((await get('/paper/api/replay/state')).data.dataHash,view.dataHash,'Refreshing must not change pinned replay');
  }
  const report={ok:true,at:new Date().toISOString(),isolatedPort:port,noProductionAccountsTouched:true,emptyInstallAutomaticallySeeded:true,bundledStocksBeforeNetworkAcquisition:bootData.data.meta.available,defaultHistoricalSource:true,sharedLoginUnlimited:true,sourceOptions:options.sources.map(s=>s.id),realData:true,independentStocks:raw.data.meta.available,tdxBrokenButSinaPortfolioCreated:true,pinnedProvider:view.source,ledgerAfterOrderAndStepHealthy:true,httpsProxyPolicyPassed:true,crossOriginWriteDenied:true,liveControllerReady:liveAcquisition?.coverage.ready??null,uniqueHtmlIds:ids.length};
  if(process.env.MQUANT_SOURCE_REPORT)writeFileSync(process.env.MQUANT_SOURCE_REPORT,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
  if(preview){console.log('Isolated UI preview ready at '+base+'/paper/?source=sina-daily');await new Promise(resolve=>{const timer=setTimeout(resolve,600000);process.once('SIGINT',()=>{clearTimeout(timer);resolve();});process.once('SIGTERM',()=>{clearTimeout(timer);resolve();});});}
} finally {
  if(cookie)try{await fetch(base+'/auth/logout',{method:'POST',headers:{cookie}});}catch{}
  if(child.exitCode===null){child.kill();await Promise.race([once(child,'exit'),new Promise(r=>setTimeout(r,3000))]);}
  const name=relative(tmpdir(),root);assert.ok(name.startsWith('paper-first-install-')&&!name.includes(sep));if(child.exitCode!==null)rmSync(root,{recursive:true,force:true});
}
