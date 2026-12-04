import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPaperMarket} from '../paper-market.mjs';
import {initializePaperAshare2026Bundle,readAshare2026BundleEntries} from '../paper-a-share-bootstrap.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const bytes=value=>Buffer.isBuffer(value)?value:Buffer.from(typeof value==='string'?value:JSON.stringify(value));
function zip(items){
  const locals=[],centrals=[];let offset=0;
  for(const {name,body} of items){
    const raw=bytes(body),packed=deflateRawSync(raw),filename=Buffer.from(name,'utf8');
    const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt16LE(8,8);local.writeUInt32LE(packed.length,18);local.writeUInt32LE(raw.length,22);local.writeUInt16LE(filename.length,26);
    locals.push(local,filename,packed);
    const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50,0);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(8,10);central.writeUInt32LE(packed.length,20);central.writeUInt32LE(raw.length,24);central.writeUInt16LE(filename.length,28);central.writeUInt32LE(offset,42);
    centrals.push(central,filename);offset+=local.length+filename.length+packed.length;
  }
  const centralBytes=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(items.length,8);end.writeUInt16LE(items.length,10);end.writeUInt32LE(centralBytes.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,centralBytes,end]);
}
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'mquant-a-share-bundle-')),bundleDirectory=join(root,'bundle');mkdirSync(bundleDirectory,{recursive:true});
  const code='000001',name='测试股票',dailyName=`daily/${code}.csv`,monthlyName=`monthly/${code}.json`;
  const daily=Buffer.from(['date,code,name,open,high,low,close,volume,volume_unit,amount,turnover_rate_pct,source,adjust',
    `2026-12-02,${code},${name},9,11,8,10,100,hands,100000,1,tencent.ifzq.kline.raw,none`,
    `2026-12-03,${code},${name},10,12,9,11,120,hands,130000,1.2,tencent.ifzq.kline.raw,none`].join('\n')+'\n');
  const monthly=Buffer.from(JSON.stringify({schema:'paper.a-share-2026-monthly.v1',code,name,adjust:'none',provider:'tencent',bars:[{month:'2026-12',d:'2026-12-02',o:9,h:12,l:8,c:11,v:220,amount:230000,turnoverRate:2.2,days:2}]}));
  const manifest={schema:'paper.a-share-2026-universe.v1',poolId:'test-pool',poolVersion:5,start:'2026-01-01',end:'2026-12-03',requested:1,processed:1,ready:1,missing:0,monthlyBars:1,stocks:[{code,name,state:'ready',dailyBars:2,months:1,completedMonths:0,firstDate:'2026-12-02',lastDate:'2026-12-03',provider:'tencent'}]};
  const manifestBytes=Buffer.from(JSON.stringify(manifest));
  const payloads=[[dailyName,daily],[monthlyName,monthly],['manifest.json',manifestBytes]];
  const index={schema:'mquant.paper-a-share-2026-bundle-index.v1',poolId:'test-pool',poolVersion:5,end:manifest.end,stockCount:1,dailyBars:2,monthlyBars:1,
    entries:payloads.map(([path,body])=>({path,bytes:body.length,sha256:hash(body)})).sort((a,b)=>a.path.localeCompare(b.path))};
  const indexBytes=Buffer.from(JSON.stringify(index)),archive=zip([...payloads,['bundle-index.json',indexBytes]].map(([name,body])=>({name,body})));
  const descriptor={schema:'mquant.paper-a-share-2026-bundle.v1',id:'test',archive:'universe.zip',sha256:hash(archive),index_sha256:hash(indexBytes),pool_id:'test-pool',pool_version:5,start:manifest.start,end:manifest.end,stock_count:1,daily_bars:2,monthly_bars:1,entry_count:4,uncompressed_bytes:daily.length+monthly.length+manifestBytes.length+indexBytes.length,archive_bytes:archive.length,adjust:'none',contains_accounts:false,contains_credentials:false};
  for(const [path,value] of [['universe.zip',archive],['bundle.json',JSON.stringify(descriptor)],])writeFileSync(join(bundleDirectory,path),value);
  mkdirSync(join(root,'platform/quant-factor-platform/config'),{recursive:true});
  writeFileSync(join(root,'platform/quant-factor-platform/config/stock-library.json'),JSON.stringify({version:5,stocks:[{code,name,daily:true,quote:false,minute:false,audit:false}]}));
  return {root,bundleDirectory,cleanup:()=>rmSync(root,{recursive:true,force:true})};
}

test('full-A bundle initializes missing daily and monthly files and powers the existing market adapter',()=>{
  const f=fixture(),code='000001';try{
    const report=initializePaperAshare2026Bundle({projectRoot:f.root,bundleDirectory:f.bundleDirectory});
    assert.equal(report.state,'initialized');assert.equal(report.imported,3);assert.equal(report.stock_count,1);assert.equal(report.cache_complete,true);
    const parseCsv=text=>{const [header,...rows]=text.trim().split(/\r?\n/);return rows.map(line=>Object.fromEntries(header.split(',').map((key,i)=>[key,line.split(',')[i]])));};
    const market=createPaperMarket({projectRoot:f.root,parseCsv,now:()=>new Date('2026-12-04T18:00:00+08:00')});
    const list=market.dailyUniverse({query:code});assert.equal(list.total,1);assert.equal(list.records[0].year2026.dailyBars,2);
    const loaded=market.get('a-share-2026',{code});assert.equal(loaded.symbols[0].monthly.length,1);assert.equal(loaded.symbols[0].day.at(-1).c,11);
    assert.equal(initializePaperAshare2026Bundle({projectRoot:f.root,bundleDirectory:f.bundleDirectory}).state,'already_present');
  }finally{f.cleanup();}
});

test('full-A bundle check-only reports missing files without creating runtime data',()=>{
  const f=fixture();try{
    const report=initializePaperAshare2026Bundle({projectRoot:f.root,bundleDirectory:f.bundleDirectory,checkOnly:true});
    assert.equal(report.state,'needs_initialization');assert.equal(report.missing,3);assert.equal(existsSync(join(f.root,'outputs')),false);
  }finally{f.cleanup();}
});

test('full-A bundle hash or stock-library mismatch prevents import',()=>{
  const f=fixture();try{
    const archivePath=join(f.bundleDirectory,'universe.zip'),before=readFileSync(archivePath);before[0]^=1;writeFileSync(archivePath,before);
    assert.equal(initializePaperAshare2026Bundle({projectRoot:f.root,bundleDirectory:f.bundleDirectory}).state,'failed');assert.equal(existsSync(join(f.root,'outputs')),false);
  }finally{f.cleanup();}
  const g=fixture();try{
    const libraryPath=join(g.root,'platform/quant-factor-platform/config/stock-library.json'),library=JSON.parse(readFileSync(libraryPath,'utf8'));library.stocks[0].name='名称不符';writeFileSync(libraryPath,JSON.stringify(library));
    assert.equal(initializePaperAshare2026Bundle({projectRoot:g.root,bundleDirectory:g.bundleDirectory}).state,'configuration_changed');assert.equal(existsSync(join(g.root,'outputs')),false);
  }finally{g.cleanup();}
});

test('full-A ZIP reader rejects traversal and duplicate package paths',()=>{
  for(const name of ['../paper-replay/active.json','/tmp/cache.csv','daily/../../x.csv'])assert.throws(()=>readAshare2026BundleEntries(zip([{name,body:'x'}])),/路径/);
  assert.throws(()=>readAshare2026BundleEntries(zip([{name:'manifest.json',body:'a'},{name:'manifest.json',body:'b'}])),/重复条目/);
});
