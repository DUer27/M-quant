import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import {runGapAudit,validateGapQuery} from '../backtest/gap-audit-worker.mjs';
import {createGapAuditService} from '../backtest/gap-audit-service.mjs';
import {createStrategyBacktestService} from '../backtest/service.mjs';
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const write=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
const query={start:'2026-11-30',end:'2026-12-02',scope:'published'};
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-gap-audit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const runtime=path.join(root,'outputs/live-market-data');
  const rows=days=>days.map(d=>({d,o:10,h:11,l:9,c:10,volume_shares:100,amount:1000}));
  const publication={schema:'mquant.paper-daily-records.v1',target:'2026-12-02',last_run:'fixture',last_codes:['000001','000003'],codes:{}};
  for(const code of ['000001','000002']){const bars=rows(['2026-11-30','2026-12-02']);const saved={schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',code,name:'fixture '+code,adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:bars[0].d,as_of:bars.at(-1).d,count:bars.length,rows:bars};const file=path.join(runtime,'unified-history',code+'.json');write(file,saved);publication.codes[code]={code,rows:bars.length,data_date:bars.at(-1).d,checked_through:'2026-12-02',fingerprint:{base:code==='000002'?'0'.repeat(64):hash(fs.readFileSync(file)),overlay:null}};}
  const overlay={schema:'mquant.daily-update-overlay.v1',code:'000003',name:'overlay-only',adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:'2026-11-30',checked_through:'2026-12-02',base_sha256:null,rows:rows(['2026-11-30','2026-12-01','2026-12-02'])};const bytes=JSON.stringify(overlay),sha=hash(bytes);write(path.join(runtime,'daily-updates/overlays','000003.'+sha+'.json'),overlay);publication.codes['000003']={code:'000003',rows:3,data_date:'2026-12-02',checked_through:'2026-12-02',fingerprint:{base:null,overlay:sha}};write(path.join(runtime,'paper-market/daily-records.json'),publication);return root;
}
test('strict query rejects invalid dates, future dates, ranges and arbitrary paths',()=>{
  assert.deepEqual(validateGapQuery({start:query.start,end:query.end}),query);
  for(const input of [{...query,start:'2026-02-30'},{...query,start:'2026-12-03'},{...query,end:'2099-01-01'},{...query,start:'2024-01-01'},{...query,scope:'all'},{...query,path:'elsewhere'},[],null])assert.throws(()=>validateGapQuery(input));
});
test('scan separates absent rows from corrupt history, accepts overlay-only stocks and never grants admission',t=>{
  const root=fixture(t),before=fs.readFileSync(path.join(root,'outputs/live-market-data/paper-market/daily-records.json'));const progress=[];const result=runGapAudit({projectRoot:root,query,onProgress:p=>progress.push(p)});
  assert.equal(result.counts.stocks,3);assert.equal(result.counts.readable,2);assert.equal(result.counts.errors,1);assert.equal(result.counts.missingStockDays,1);assert.equal(result.stocks.find(s=>s.code==='000002').missing.length,0);assert.deepEqual(result.stocks.find(s=>s.code==='000001').missing,['2026-12-01']);assert.equal(result.stocks.find(s=>s.code==='000003').error,null);assert.equal(result.metadata.admissionGranted,false);assert.equal(result.counts.metadataUncovered,3);
  for(const row of result.matrix)assert.equal(row.present+row.missing+row.unreadable,3);assert.deepEqual(progress.at(-1),{processed:3,total:3});assert.deepEqual(fs.readFileSync(path.join(root,'outputs/live-market-data/paper-market/daily-records.json')),before);assert.equal(fs.existsSync(path.join(root,'outputs/backtest-gap-audit')),false);assert.throws(()=>runGapAudit({projectRoot:root,query:{...query,scope:'csi300'}}));
});
test('publication changing mid-scan is detected instead of making an apparently stable report',t=>{
  const root=fixture(t),file=path.join(root,'outputs/live-market-data/paper-market/daily-records.json');let changed=false;const result=runGapAudit({projectRoot:root,query,onProgress:()=>{if(changed)return;changed=true;const v=JSON.parse(fs.readFileSync(file));v.last_run='changed';write(file,v);}});assert.equal(result.checks.publicationStable,false);
});
test('jobs are deduplicated, results persist, filters paginate and failed checks retain prior successful results',t=>{
  const root=fixture(t),workers=[];const service=createGapAuditService({projectRoot:root,workerFactory:()=>{const w=new EventEmitter();workers.push(w);return w;}});const first=service.start(query);assert.equal(service.start(query).id,first.id);assert.equal(workers.length,1);
  const result=runGapAudit({projectRoot:root,query,id:first.id});workers[0].emit('message',{type:'result',result});workers[0].emit('exit',0);assert.equal(service.summary().state,'ready');assert.equal(service.detail({category:'error'}).total,1);assert.equal(service.detail({category:'missing'}).total,1);assert.equal(service.detail({category:'all',offset:'1',limit:'1'}).rows.length,1);assert.equal(service.detail({search:'000003'}).rows[0].code,'000003');
  for(const q of [{limit:'201'},{offset:'-1'},{path:'x'},{category:'unknown'}])assert.throws(()=>service.detail(q));assert.equal(createGapAuditService({projectRoot:root}).summary().result.id,first.id);
  service.start(query);workers[0].emit('exit',1);assert.equal(service.summary().state,'running');workers[1].emit('message',{type:'result',result:{...result,id:service.summary().id,checks:{...result.checks,publicationStable:false}}});assert.equal(service.summary().state,'failed');assert.equal(service.summary().result.id,first.id);workers[1].emit('exit',0);
});
test('API keeps same-origin write protection and rejects unknown and repeated parameters',async t=>{
  const root=fixture(t),workers=[];const handler=createStrategyBacktestService({projectRoot:root,getLiveStrategies:()=>[],getDefinitions:()=>[],workerFactories:{gapAudit:()=>{const w=new EventEmitter();workers.push(w);return w;}},sendJson:(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));},readJsonBody:async req=>{let text='';for await(const part of req)text+=part;return JSON.parse(text||'{}');}});
  const server=createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost').pathname));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));const url='http://127.0.0.1:'+server.address().port+'/strategy-backtest-api/gap-audit';
  assert.equal((await fetch(url)).status,200);assert.equal((await fetch(url+'?path=x')).status,400);assert.equal((await fetch(url+'/stocks?limit=1&limit=2')).status,400);assert.equal((await fetch(url+'/stocks?path=x')).status,400);
  const options={method:'POST',headers:{'Content-Type':'application/json',Origin:'https://other.invalid'},body:JSON.stringify(query)};assert.equal((await fetch(url+'/run',options)).status,403);assert.equal(workers.length,0);delete options.headers.Origin;assert.equal((await fetch(url+'/run',options)).status,202);assert.equal(workers.length,1);workers[0].emit('message',{type:'failure',message:'test completed'});workers[0].emit('exit',0);
});
