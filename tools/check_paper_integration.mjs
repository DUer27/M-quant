// Local read-only smoke check. Does not click trade controls or touch browser storage.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { terminal } from '../platform/quant-factor-platform/tests/paper-terminal-harness.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)), base='http://127.0.0.1:5555';
const get=async(path,status=200,options)=>{
  const r=await fetch(base+path,options);assert.equal(r.status,status,path);return r;
};
const page=await(await get('/paper/')).text();assert.match(page,/marketSource/);
const assets=[];
for(const [,path] of page.matchAll(/(?:src|href)="(assets\/[^"]+)"/g)) {
  const actual=await(await get('/paper/'+path)).text();
  assert.equal(actual,readFileSync(join(root,'platform/quant-factor-platform/paper-terminal',path),'utf8'));assets.push(path);
}
await get('/paper/data/market.schema.json');await get('/paper/api/market?source=invalid',400);
await get('/paper/api/market',405,{method:'POST'});
await get('/paper/api/v1/market/bars/import',410,{method:'POST'});
const results=[];
for(const source of ['tdx','network','history']) {
  const data=await(await get('/paper/api/market?source='+source)).json();
  const t=terminal();assert.equal(t.load(data),true);t.flush();
  for(const s of data.symbols) for(const tf of ['分时','5日','日','周','月','季','年','1分']) {
    t.context.code=s.code;t.context.tf=tf;t.run('setSymbol(code);setTimeframe(tf);');
    for(const ind of ['MACD','KDJ','RSI','BOLL','WR','DMI','OBV']) { t.context.ind=ind;t.run('state.ind=ind;updateLegend();draw();'); }
    t.balanced();
  }
  assert.equal(t.stored.size,0);
  results.push({source,requested:data.meta.requested,available:data.meta.available,unavailable:data.meta.unavailable,warnings:data.meta.warnings,
    symbols:data.symbols.map(s=>({code:s.code,last:s.quote.last,daily:s.day.length,minutes:s.min.length,provenance:s.provenance})),executionAllowed:data.meta.executionAllowed});
}
const status=await(await get('/market-data-api/intraday/status')).json();

const session=JSON.parse(readFileSync(join(root,'outputs/live-market-data/intraday-trial/validation-session.json'),'utf8'));

const baseline=join(root,'outputs/live-market-data/paper-integration/before.json');
const before=existsSync(baseline)?JSON.parse(readFileSync(baseline,'utf8')):{};
const {createHash}=await import('node:crypto');
for(const [path,hash] of Object.entries(before))assert.equal(createHash('sha256').update(readFileSync(join(root,path))).digest('hex'),hash,path);
const report={checkedAt:new Date().toISOString(),ok:true,assets:assets.length,results,protectedFilesUnchanged:Object.keys(before).length,automaticEnabled:status.automatic_enabled,validationSession:session.id,accountWrites:0,
  validation:'Actual HTTP data loaded into bundled classic scripts, all supported chart periods and indicators drawn with finite-coordinate Canvas assertions. No browser visual sign-off.'};
const out=join(root,'outputs/live-market-data/paper-integration');mkdirSync(out,{recursive:true});writeFileSync(join(out,'selfcheck.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify({ok:report.ok,assets:report.assets,protectedFiles:report.protectedFilesUnchanged,results:results.map(r=>({source:r.source,stocks:r.available,daily:r.symbols.map(s=>s.daily),minutes:r.symbols.map(s=>s.minutes)})),accountWrites:0},null,2));
