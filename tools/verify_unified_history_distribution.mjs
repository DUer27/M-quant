// Restore solely from the repository-carried bundle into a new empty directory.
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {initializeUnifiedHistoryBundle} from '../platform/quant-factor-platform/paper-unified-bootstrap.mjs';
import {createUnifiedHistory} from '../platform/quant-factor-platform/paper-unified-history.mjs';
const repo=resolve(fileURLToPath(new URL('..',import.meta.url))),destination=process.argv[2]?resolve(process.argv[2]):null;
assert.ok(destination&&!existsSync(destination),'Pass a new, nonexistent verification directory');
mkdirSync(join(destination,'platform/quant-factor-platform/config'),{recursive:true});
writeFileSync(join(destination,'platform/quant-factor-platform/config/stock-library.json'),readFileSync(join(repo,'platform/quant-factor-platform/config/stock-library.json')));
const bundleDirectory=join(repo,'data-bundles/paper-unified-history'),descriptor=JSON.parse(readFileSync(join(bundleDirectory,'bundle.json'))),started=Date.now();
const result=initializeUnifiedHistoryBundle({projectRoot:destination,bundleDirectory});
assert.equal(result.cache_complete,true,JSON.stringify(result));assert.equal(result.local_differences,0);assert.equal(result.missing,0);
let verified=0;
for(const p of descriptor.parts)for(const f of p.files){
  const file=f.path.startsWith('unified/')?join(destination,'outputs/live-market-data/unified-history',f.path.slice(8)):join(destination,'outputs/live-market-data/after-hours/2026',f.path.slice(12));
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),f.sha256,f.path);verified++;
}
const samples=[],market=createUnifiedHistory({projectRoot:destination,runtimeRoot:join(destination,'outputs/live-market-data')});
for(const code of ['000001','600519','300750','688981','302132','920025']){
  if(!descriptor.stocks.some(s=>s.code===code))continue;
  const s=market.get(code).symbols[0],expected=descriptor.stocks.find(r=>r.code===code);
  assert.equal(s.day.length,expected.bars);assert.equal(s.monthly.length,expected.months);
  samples.push({code,first:s.day[0].d,last:s.day.at(-1).d,daily:s.day.length,monthly:s.monthly.length,afterHours:s.provenance.historyAfterHoursCoverage});
}
const report={schema:'mquant.unified-distribution-verification.v1',pass:true,at:new Date().toISOString(),method:'Empty-directory restoration using only repository ZIPs and stock configuration; no network or original runtime files',bundle_id:descriptor.id,archives:descriptor.parts.length,files_verified:verified,stocks:descriptor.stock_count,daily_bars:descriptor.daily_bars,monthly_bars:descriptor.monthly_bars,after_hours_known:descriptor.after_hours_known,seconds:(Date.now()-started)/1000,initialization:result,samples};
writeFileSync(join(destination,'distribution-selfcheck.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
