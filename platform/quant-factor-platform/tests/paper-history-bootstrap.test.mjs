import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,copyFileSync,readFileSync,writeFileSync,rmSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {spawn} from 'node:child_process';
import {initializePaperHistoryBundle,readHistoryBundleEntries} from '../paper-history-bootstrap.mjs';
import {createPaperMarket} from '../paper-market.mjs';
import {createPaperReplay} from '../paper-replay.mjs';
import {createIndependentDaily} from '../independent-daily.mjs';

const repository=fileURLToPath(new URL('../../../',import.meta.url)),sourceBundle=join(repository,'data-bundles'),now=()=>new Date('2026-12-02T21:00:00+08:00');
const hash=b=>createHash('sha256').update(b).digest('hex'),read=p=>JSON.parse(readFileSync(p,'utf8'));
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'history-bundle-test-')),bundleDirectory=join(root,'bundle'),config=join(root,'platform/quant-factor-platform/config');mkdirSync(bundleDirectory,{recursive:true});mkdirSync(config,{recursive:true});
  copyFileSync(join(repository,'platform/quant-factor-platform/config/stock-library.json'),join(config,'stock-library.json'));
  copyFileSync(join(sourceBundle,'paper-history-bundle.json'),join(bundleDirectory,'paper-history-bundle.json'));const descriptor=read(join(bundleDirectory,'paper-history-bundle.json'));copyFileSync(join(sourceBundle,descriptor.archive),join(bundleDirectory,descriptor.archive));
  const archivedLibrary=join(root,'data-bundles/stock-library-history');mkdirSync(archivedLibrary,{recursive:true});copyFileSync(join(sourceBundle,'stock-library-history',descriptor.library_version+'.json'),join(archivedLibrary,descriptor.library_version+'.json'));
  const runtime=join(root,'outputs/live-market-data/providers/sina/daily-raw'),options={projectRoot:root,bundleDirectory,now};
  const write=(p,v)=>{mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,typeof v==='string'||Buffer.isBuffer(v)?v:JSON.stringify(v));};
  const entries=()=>readHistoryBundleEntries(readFileSync(join(bundleDirectory,descriptor.archive)));
  return {root,bundleDirectory,runtime,options,descriptor,config,write,entries,cleanup:()=>rmSync(root,{recursive:true,force:true})};
}
const use=fn=>{const f=fixture();try{return fn(f);}finally{f.cleanup();}};

test('fresh offline initialization seeds 50 raw histories and supports a healthy account without Python/TDX',()=>use(f=>{
  const report=initializePaperHistoryBundle(f.options);assert.equal(report.state,'initialized');assert.equal(report.imported,50);assert.equal(report.missing,0);assert.equal(report.seeded_history,true);
  const market=createPaperMarket({projectRoot:f.root,now}),data=market.get('sina-daily');assert.equal(data.meta.available,50);assert.equal(data.meta.bundledHistoryStocks,50);assert.equal(data.symbols.reduce((n,s)=>n+s.day.length,0),12500);assert.match(data.meta.warnings.join(' '),/不代表本轮联网/);
  const account=createPaperReplay({projectRoot:f.root,market,now}).begin({source:'sina-daily',codes:data.symbols.slice(0,2).map(s=>s.code)});assert.equal(account.integrity.ok,true);assert.equal(account.sourceId,'sina-daily');assert.equal(existsSync(join(f.root,'outputs/live-market-data/tdx-history')),false);
  assert.equal(createIndependentDaily({projectRoot:f.root,python:'not-installed',now}).status().state,'bundled_history');
}));
test('repeated startup is idempotent and does not rewrite cache files, receipts or account data',()=>use(f=>{
  initializePaperHistoryBundle(f.options);const cache=join(f.runtime,'cache/000001.json'),receipt=join(f.runtime,'bundled-history.json');const market=createPaperMarket({projectRoot:f.root,now}),api=createPaperReplay({projectRoot:f.root,market,now});const account=api.begin({source:'sina-daily',code:'000001'});const accountPath=join(f.root,'outputs/live-market-data/paper-replay',account.id+'.json'),before=[cache,receipt,accountPath].map(p=>hash(readFileSync(p)));
  const report=initializePaperHistoryBundle(f.options);assert.equal(report.state,'already_present');assert.equal(report.imported,0);assert.equal(report.preserved,50);assert.equal(report.seeded_history,true);assert.deepEqual([cache,receipt,accountPath].map(p=>hash(readFileSync(p))),before);
}));
test('existing local cache, vendor report, controls, TDX data and ledgers are preserved byte for byte',()=>use(f=>{
  const entries=f.entries(),local={...JSON.parse(entries.get('cache/000001.json')),run_id:'newer-local-run',local_note:'keep'};
  const files=[[join(f.runtime,'cache/000001.json'),JSON.stringify(local)],[join(f.runtime,'latest.json'),'local report'],[join(f.runtime,'control.json'),JSON.stringify({state:'completed'})],[join(f.root,'outputs/live-market-data/tdx-history/latest.json'),'TDX original'],[join(f.root,'outputs/live-market-data/paper-replay/active.json'),'account original']];for(const [p,b] of files)f.write(p,b);
  const report=initializePaperHistoryBundle(f.options);assert.equal(report.imported,49);assert.equal(report.preserved,1);for(const [p,b] of files)assert.equal(readFileSync(p,'utf8'),b);
  const data=createPaperMarket({projectRoot:f.root,now}).get('sina-daily');assert.equal(data.meta.available,50);assert.equal(data.symbols.find(s=>s.code==='000001').provenance.cacheOrigin,'collection-cache');
}));
test('verification-only reports missing targets without creating runtime files',()=>use(f=>{
  const report=initializePaperHistoryBundle({...f.options,checkOnly:true});assert.equal(report.state,'needs_initialization');assert.equal(report.missing,50);assert.equal(existsSync(join(f.root,'outputs')),false);
}));
test('corrupt or missing tracked archive fails before any data file is installed',()=>use(f=>{
  const file=join(f.bundleDirectory,f.descriptor.archive),bytes=readFileSync(file);bytes[100]^=1;writeFileSync(file,bytes);assert.equal(initializePaperHistoryBundle(f.options).state,'failed');assert.equal(existsSync(join(f.root,'outputs')),false);rmSync(file);assert.equal(initializePaperHistoryBundle(f.options).state,'failed');
}));
test('changed daily targets or an unrelated library cannot inherit the seed package',()=>use(f=>{
  const p=join(f.config,'stock-library.json'),lib=read(p);lib.version++;lib.stocks.find(s=>s.daily).name='不同日线名称';f.write(p,lib);const before=readFileSync(p,'utf8');assert.equal(initializePaperHistoryBundle(f.options).state,'configuration_changed');assert.equal(readFileSync(p,'utf8'),before);assert.equal(existsSync(join(f.root,'outputs')),false);
}));

test('inactive full-market additions reuse the pinned history package without changing cache bytes',()=>use(f=>{
  const report=initializePaperHistoryBundle(f.options);assert.equal(report.state,'initialized');
  assert.ok(read(join(f.config,'stock-library.json')).stocks.length>500);
  const entries=f.entries();
  for(const name of [...entries.keys()].filter(name=>name.startsWith('cache/')))
    assert.equal(hash(readFileSync(join(f.runtime,name))),hash(entries.get(name)));
  const p=join(f.config,'stock-library.json'),lib=read(p);lib.id='unrelated-library';f.write(p,lib);
  assert.equal(initializePaperHistoryBundle(f.options).state,'configuration_changed');
}));
test('running or uncheckable collection controls defer initialization without changing the control',()=>use(f=>{
  const p=join(f.runtime,'control.json');for(const control of [{state:'running',started_at:now().toISOString()},{state:'running',started_at:'invalid'}]){f.write(p,control);const before=readFileSync(p,'utf8');assert.ok(['collection_active','control_unreadable'].includes(initializePaperHistoryBundle(f.options).state));assert.equal(readFileSync(p,'utf8'),before);assert.equal(existsSync(join(f.runtime,'cache')),false);}
}));
test('historical package dates cannot be installed as future or current-day prices',()=>use(f=>{
  assert.equal(initializePaperHistoryBundle({...f.options,now:()=>new Date('2026-12-01T23:00:00+08:00')}).state,'failed');assert.equal(existsSync(join(f.root,'outputs')),false);
}));

function zip(items){
  const local=[],central=[];let offset=0;
  for(const {name,body=Buffer.from('{}'),size=body.length} of items){const filename=Buffer.from(name),compressed=deflateRawSync(body),header=Buffer.alloc(30);header.writeUInt32LE(0x04034b50);header.writeUInt16LE(8,8);header.writeUInt32LE(compressed.length,18);header.writeUInt32LE(size,22);header.writeUInt16LE(filename.length,26);local.push(header,filename,compressed);
    const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(8,10);c.writeUInt32LE(compressed.length,20);c.writeUInt32LE(size,24);c.writeUInt16LE(filename.length,28);c.writeUInt32LE(offset,42);central.push(c,filename);offset+=header.length+filename.length+compressed.length;}
  const directory=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(items.length,8);end.writeUInt16LE(items.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...local,directory,end]);
}
test('ZIP paths, duplicate entries and oversized payloads are rejected rather than extracted',()=>{
  for(const name of ['../paper-replay/active.json','/tmp/cache.json','cache/../../file.json','.env.local'])assert.throws(()=>readHistoryBundleEntries(zip([{name}])),/不允许的文件路径/);
  assert.throws(()=>readHistoryBundleEntries(zip([{name:'latest.json'},{name:'latest.json'}])),/重复条目/);
  assert.throws(()=>readHistoryBundleEntries(zip([{name:'latest.json',size:999999999}])),/超限/);
});
test('member hashes still protect payloads when the outer ZIP digest was regenerated',()=>use(f=>{
  const entries=f.entries();entries.set('cache/000001.json',Buffer.from('{}'));const bytes=zip([...entries].map(([name,body])=>({name,body})));f.write(join(f.bundleDirectory,f.descriptor.archive),bytes);f.write(join(f.bundleDirectory,'paper-history-bundle.json'),{...f.descriptor,sha256:hash(bytes)});assert.equal(initializePaperHistoryBundle(f.options).state,'failed');assert.equal(existsSync(join(f.root,'outputs')),false);
}));
test('concurrent first starts do not overwrite or corrupt cache payloads',async()=>{
  const f=fixture(),script=join(repository,'tools/bootstrap_paper_history.mjs');
  const start=()=>new Promise((resolve,reject)=>{const child=spawn(process.execPath,[script,'--data-root',f.root],{stdio:['ignore','pipe','pipe'],windowsHide:true});let output='';child.stdout.on('data',s=>output+=s);child.stderr.on('data',s=>output+=s);child.once('error',reject);child.once('close',code=>code===0?resolve():reject(Error(output)));});
  try{
    // Wait for both writers before cleanup so a real failure is not hidden by ENOTEMPTY.
    const outcomes=await Promise.allSettled([start(),start()]);
    for(const result of outcomes)if(result.status==='rejected')throw result.reason;
    const entries=f.entries();
    for(const code of read(join(f.config,'stock-library.json')).stocks.filter(s=>s.daily).map(s=>s.code))assert.equal(hash(readFileSync(join(f.runtime,'cache',code+'.json'))),hash(entries.get('cache/'+code+'.json')));
    assert.equal(read(join(f.runtime,'bundled-history.json')).schema,'mquant.bundled-history-receipt.v1');
    assert.equal(readdirSync(join(f.runtime,'cache')).filter(n=>n.endsWith('.tmp')).length,0);
  }finally{f.cleanup();}
});
