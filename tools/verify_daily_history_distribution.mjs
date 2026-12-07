// An offline restore using only the checked-out base ZIPs and daily bundle.
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {initializeUnifiedHistoryBundle} from '../platform/quant-factor-platform/paper-unified-bootstrap.mjs';
import {initializeDailyDataBundle} from '../platform/quant-factor-platform/daily-data-bundle.mjs';
import {createUnifiedHistory} from '../platform/quant-factor-platform/paper-unified-history.mjs';
import {readDailyCompletion} from '../platform/quant-factor-platform/daily-completion.mjs';
const repo=resolve(fileURLToPath(new URL('../',import.meta.url))),destination=process.argv[2]?resolve(process.argv[2]):null;
assert.ok(destination&&!existsSync(destination),'Pass a new, nonexistent restore directory');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
mkdirSync(join(destination,'platform/quant-factor-platform/config'),{recursive:true});writeFileSync(join(destination,'platform/quant-factor-platform/config/stock-library.json'),readFileSync(join(repo,'platform/quant-factor-platform/config/stock-library.json')));
const protectedFile=join(destination,'outputs/live-market-data/paper-desk/isolated-protection.json');mkdirSync(join(protectedFile,'..'),{recursive:true});writeFileSync(protectedFile,JSON.stringify({testOnly:true,cash:12345}));const protectedHash=sha(readFileSync(protectedFile)),started=Date.now();
const base=initializeUnifiedHistoryBundle({projectRoot:destination,bundleDirectory:join(repo,'data-bundles/paper-unified-history')});assert.equal(base.cache_complete,true,base.message);process.stdout.write(JSON.stringify({phase:'base_restored',stocks:base.stock_count})+'\n');
const daily=initializeDailyDataBundle({projectRoot:destination,bundleDirectory:join(repo,'data-bundles/paper-unified-history/daily')});assert.equal(daily.state,'initialized',daily.message);
const runtime=join(destination,'outputs/live-market-data'),publication=JSON.parse(readFileSync(join(runtime,'paper-market/daily-records.json'))),completed=readDailyCompletion(runtime),reader=createUnifiedHistory({projectRoot:destination,runtimeRoot:runtime}),samples=[];
for(const code of ['000001','600519','300750','688981','920319','920023','920171','920726']){const stock=reader.get(code).symbols[0];samples.push({code,daily:stock.day.length,monthly:stock.monthly.length,last:stock.day.at(-1).d,verifiedThrough:stock.provenance.dailyCollection?.checkedThrough});}
assert.equal(sha(readFileSync(protectedFile)),protectedHash);
const before=sha(readFileSync(join(runtime,'paper-market/daily-records.json'))),second=initializeDailyDataBundle({projectRoot:destination,bundleDirectory:join(repo,'data-bundles/paper-unified-history/daily')});assert.equal(second.state,'already_present',second.message);assert.equal(sha(readFileSync(join(runtime,'paper-market/daily-records.json'))),before);
const report={ok:true,method:'Offline restoration from repository files only; no original runtime or network',at:new Date().toISOString(),snapshotId:daily.snapshot_id,target:daily.target,publishedRecords:Object.keys(publication.codes).length,latestVerified:publication.last_codes.length,coverage:completed.coverage,dailyRows:Object.values(publication.codes).reduce((sum,row)=>sum+row.rows,0),allPublishedRowsAndHashesVerified:true,protectedAccountUnchanged:true,restartPreserved:true,samples,seconds:(Date.now()-started)/1000,base,daily};
writeFileSync(join(destination,'distribution-selfcheck.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
