import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {runGapAudit,validateGapQuery} from '../backtest/gap-audit-worker.mjs';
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
