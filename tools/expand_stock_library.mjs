// Import the locally verified listed-security master without enabling collection.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createStockLibrary,readLibrary,mergeInactiveStocks,effectiveConfig,matchesHistoricalDailyPool} from '../platform/quant-factor-platform/stock-library.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),platform=join(root,'platform/quant-factor-platform');
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const digest=value=>createHash('sha256').update(value).digest('hex');
const configHashes=()=>Object.fromEntries(readdirSync(join(platform,'config')).filter(name=>name.endsWith('.json')&&name!=='stock-library.json').map(name=>[name,digest(readFileSync(join(platform,'config',name)))]));
const before=readLibrary(root),configsBefore=configHashes();
const db=new DatabaseSync(join(root,'outputs/live-market-data/market-center/market-center.sqlite'),{readOnly:true});
let records;
try{
  const last=db.prepare("SELECT state,at FROM registry_snapshots WHERE state='imported' ORDER BY at DESC LIMIT 1").get();
  assert.ok(last,'先在行情中心导入经核对的交易所名录，再扩充管理库');
  records=db.prepare("SELECT metadata FROM securities WHERE status='listed' ORDER BY exchange,code").all().map(row=>JSON.parse(row.metadata));
  assert.ok(records.length>=4500&&records.length<=6000,'本地上市主表数量需人工复核');
  assert.ok(records.every(row=>row.registrySnapshotId&&row.registrySourceStatus),'存在未经交易所名录核验的记录，本次未导入');
}finally{db.close();}
const stocks=mergeInactiveStocks(before.stocks,records),beforeCodes=new Set(before.stocks.map(s=>s.code));
const added=stocks.filter(stock=>!beforeCodes.has(stock.code));
const active=library=>Object.fromEntries(['daily','quote','minute','audit'].map(key=>[key,library.stocks.filter(s=>s[key]).map(s=>s.code)]));
const next={...before,stocks};
assert.deepEqual(active(next),active(before));
for(const old of before.stocks)assert.deepEqual(stocks.find(s=>s.code===old.code),old);
assert.ok(added.every(s=>!s.daily&&!s.quote&&!s.minute&&!s.audit));
const summary={schema:'stock-library-expansion.v1',at:new Date().toISOString(),applied:process.argv.includes('--apply'),before:before.stocks.length,after:stocks.length,added:added.length,capacity:6000,
  masterAsOf:[...new Set(records.map(s=>s.metadataAsOf))],masterExchanges:Object.fromEntries(['SH','SZ','BJ'].map(ex=>[ex,records.filter(s=>s.exchange===ex).length])),
  activeCounts:Object.fromEntries(Object.entries(active(before)).map(([key,codes])=>[key,codes.length])),collectionConfigurationUnchanged:true,marketDataRequested:false};
if(summary.applied){
  const directory=join(root,'outputs/live-market-data/library-capacity-expansion');mkdirSync(directory,{recursive:true});
  const controller=createStockLibrary({projectRoot:root,platformRoot:platform});
  const check=controller.preview(stocks,before.version);assert.equal(check.changes.length,added.length);
  if(added.length){writeFileSync(join(directory,`before-v${before.version}.json`),JSON.stringify(before,null,2)+'\n');controller.save(stocks,before.version,'扩充沪深北上市股票备用库，保持原采集名单和数据范围');}
  const after=readLibrary(root);assert.deepEqual(after.stocks,stocks);assert.deepEqual(active(after),active(before));assert.deepEqual(configHashes(),configsBefore);
  if(added.length)assert.equal(matchesHistoricalDailyPool(root,after,before.version),true);
  for(const kind of ['daily','intraday']){
    const {pool_version:oldVersion,...oldConfig}=effectiveConfig({},before,kind),{pool_version:newVersion,...newConfig}=effectiveConfig({},after,kind);
    assert.deepEqual(newConfig,oldConfig);
  }
  summary.version=after.version;summary.configHashes=configsBefore;
  writeFileSync(join(directory,'selfcheck.json'),JSON.stringify(summary,null,2)+'\n');
}
console.log(JSON.stringify(summary,null,2));
