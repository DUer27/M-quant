// Controlled expansion: preserve every existing switch, add quote-only stocks from the verified master.
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readLibrary,validateStocks} from '../platform/quant-factor-platform/stock-library.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)),dir=join(root,'outputs/live-market-data/quote-pool-expansion-20261202');mkdirSync(dir,{recursive:true});
const api=async(path,body)=>{const r=await fetch('http://127.0.0.1:5555'+path,{signal:AbortSignal.timeout(20000),...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});const value=await r.json();assert.ok(r.ok,path+' '+JSON.stringify(value).slice(0,200));return value;};
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const exportHash=value=>{const {exportedAt,...rest}=value;return createHash('sha256').update(JSON.stringify(rest)).digest('hex');};
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const beforeFile=join(dir,'before.json'),lib=readLibrary(root);let before=existsSync(beforeFile)?read(beforeFile):null;
if(!before){
  const protectedFiles={},walk=path=>{if(!existsSync(path))return;for(const item of readdirSync(path,{withFileTypes:true})){const file=join(path,item.name);if(item.isDirectory())walk(file);else protectedFiles[relative(root,file)]=hash(file);}};
  for(const folder of ['intraday-trial/minute-cache','cache','tdx-history','paper-desk','paper-replay'])walk(join(root,'outputs/live-market-data',folder));
  before={at:new Date().toISOString(),library:lib,deskHash:exportHash(await api('/paper/api/desk/export')),replayHash:exportHash(await api('/paper/api/replay/export')),automatic:(await api('/market-data-api/intraday/summary')).automatic_enabled,protectedFiles};
  writeFileSync(beforeFile,JSON.stringify(before,null,2)+'\n');
}
const stocks=before.library.stocks.map(s=>({...s})),present=new Set(stocks.map(s=>s.code)),added=[];
const preferred='600000 600009 600010 600011 600015 600016 600018 600019 600025 600028 600029 600031 600048 600050 600066 600089 600104 600111 600150 600176 000027 000039 000050 000060 000066 000069 000089 000402 000423 000513 000550 000630 000703 000709 000733 000768 000800 000807 000898 000960 300059 300122 300124 300274 300308 300347 300408 300450 300750 300760 600309 600406 600690 601166 601288 601328 601668 601688 601857 601939 601988 603259 603288 603501 603799 603986'.split(' ');
const db=new DatabaseSync(join(root,'outputs/live-market-data/market-center/market-center.sqlite'),{readOnly:true});
try{for(const code of preferred){if(stocks.filter(s=>s.quote).length>=100)break;if(present.has(code))continue;const record=db.prepare('SELECT metadata FROM securities WHERE code=?').get(code);if(!record)continue;const s=JSON.parse(record.metadata);if(s.listingStatus!=='listed'||s.nameRisk||!s.quoteAdapterSupported)continue;const item={code:s.code,name:s.name,daily:false,quote:true,minute:false,audit:false,priority:2};stocks.push(item);added.push(item);present.add(code);}}finally{db.close();}
validateStocks(stocks);assert.equal(stocks.filter(s=>s.quote).length,100);assert.equal(stocks.filter(s=>s.minute).length,50);assert.equal(stocks.filter(s=>s.daily).length,50);
const plan={beforeVersion:before.library.version,library:stocks.length,quotes:100,minutes:50,daily:50,added,automaticPreserved:before.automatic};writeFileSync(join(dir,'plan.json'),JSON.stringify(plan,null,2)+'\n');
if(!process.argv.includes('--apply')){console.log(JSON.stringify(plan,null,2));process.exit(0);}
if(lib.version===before.library.version){const preview=await api('/market-data-api/stock-library',{action:'preview',stocks,expected_version:lib.version});assert.equal(preview.counts.quote,100);await api('/market-data-api/stock-library',{action:'save',stocks,expected_version:lib.version});}
else assert.deepEqual(lib.stocks,stocks,'a different pool edit occurred; nothing else will be changed');
const started=performance.now(),start=await api('/market-data-api/intraday/probe',{lane:'quote'});assert.ok(start.accepted,'quote collector did not accept: '+JSON.stringify(start));
let status;for(let i=0;i<70;i++){await new Promise(r=>setTimeout(r,500));status=await api('/market-data-api/intraday/summary');if(status.lanes.quote.state!=='running')break;}
assert.notEqual(status.lanes.quote.state,'running','quote collector did not finish');
const wallMs=Math.round((performance.now()-started)*100)/100,report=read(join(root,'outputs/live-market-data/intraday-trial/quote-lane/status.json'));
assert.equal(report.pool_version,before.library.version+1);assert.equal(report.codes.length,100);assert.equal(report.lane,'quote');
const quotes=report.rounds.at(-1).checks.filter(c=>c.kind==='quote'&&c.stage!=='recovery').map(c=>({provider:c.source,returned:c.data?.length||0,requested:c.requested_codes?.length||100,chunkRequests:c.chunk_results?.filter(r=>r.request_sent).length??1,chunkErrors:c.chunk_results?.filter(r=>!r.ok).map(r=>r.error)||[],error:c.error||null,sourceTimes:[...new Set((c.data||[]).map(r=>r.source_time))].sort()}));
const market=await api('/paper/api/market?source=sina'),tdx=await api('/paper/api/market?source=tdx-history');
assert.equal(market.meta.requested,100);assert.equal(market.meta.available,100);assert.equal(market.meta.coverage.quotes,100);assert.equal(market.meta.coverage.minutes,50);assert.equal(market.meta.coverage.daily,50);assert.equal(tdx.meta.available,50);
for(const original of before.library.stocks)assert.deepEqual(readLibrary(root).stocks.find(s=>s.code===original.code),original,'existing stock settings changed');
for(const [path,expected]of Object.entries(before.protectedFiles))assert.equal(hash(join(root,path)),expected,path);
assert.equal(exportHash(await api('/paper/api/desk/export')),before.deskHash);assert.equal(exportHash(await api('/paper/api/replay/export')),before.replayHash);assert.equal(status.automatic_enabled,before.automatic);
const result={ok:true,at:new Date().toISOString(),plan,run:report.run_id,marketContext:report.market_context,workerSeconds:report.elapsed_seconds,requestStageSeconds:report.metrics.quote_batch_seconds,observedCompletionWallMs:wallMs,observedWallNote:'includes polling confirmation; not pure HTTP request latency',requestCount:report.metrics.request_count,providers:quotes,coverage:market.meta.coverage,originalMinuteAndDailyCacheFilesUnchanged:Object.keys(before.protectedFiles).length,accountExportsUnchanged:true,automatic:status.automatic_enabled,tdxDailyAvailable:tdx.meta.available,reusedDailyCacheVersion:tdx.meta.cachePoolVersion,realTimeAcceptancePassed:false};
writeFileSync(join(dir,'selfcheck.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({...result,plan:{...plan,added:added.map(s=>s.code)},providers:quotes.map(p=>({...p,sourceTimes:p.sourceTimes.length}))},null,2));
