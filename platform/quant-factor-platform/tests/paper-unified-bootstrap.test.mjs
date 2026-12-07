import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {initializeUnifiedHistoryBundle} from '../paper-unified-bootstrap.mjs';
import {createUnifiedHistory,UNIFIED_PROVIDER} from '../paper-unified-history.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const encode=value=>Buffer.from(JSON.stringify(value));
function zip(items){
  const locals=[],centrals=[];let offset=0;
  for(const [name,raw] of items){
    const packed=deflateRawSync(raw),filename=Buffer.from(name),local=Buffer.alloc(30),central=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(8,8);local.writeUInt32LE(packed.length,18);local.writeUInt32LE(raw.length,22);local.writeUInt16LE(filename.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(8,10);central.writeUInt32LE(packed.length,20);central.writeUInt32LE(raw.length,24);central.writeUInt16LE(filename.length,28);central.writeUInt32LE(offset,42);
    locals.push(local,filename,packed);centrals.push(central,filename);offset+=local.length+filename.length+packed.length;
  }
  const directory=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(items.length,8);end.writeUInt16LE(items.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,directory,end]);
}
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'unified-seed-')),bundleDirectory=join(root,'bundle'),code='300001',name='测试股票';
  mkdirSync(bundleDirectory);mkdirSync(join(root,'platform/quant-factor-platform/config'),{recursive:true});
  const library=join(root,'platform/quant-factor-platform/config/stock-library.json');
  writeFileSync(library,JSON.stringify({version:5,stocks:[{code,name,daily:true}]}));
  const row=d=>({d,o:10,h:11,l:9,c:10,volume_shares:28639,amount:286390,source:'test',after_hours_volume_shares:100,afterHoursAmount:1000});
  const saved={schema:'mquant.unified-history.v1',provider:UNIFIED_PROVIDER,code,name,adjust:'none',volume_unit:'shares',amount_unit:'yuan',as_of:'2026-12-04',target_start:'2021-12-06',count:2,first_date:'2024-01-02',last_date:'2024-01-03',rows:[row('2024-01-02'),row('2024-01-03')]};
  function build(){
    const data=encode(saved),manifest=encode({schema:'mquant.unified-history-build.v1',pass:true,stocks:1,records:[{code,bars:2,sha256:hash(data)}]}),sidecar=encode({schema:'mquant.after-hours.v1',code,year:2026,source:'sina.KC_MarketDataService.getKLineData',status:'ok',adjust:'none',volume_unit:'shares',amount_unit:'yuan',as_of:'2026-12-04',rows:[]});
    const groups=[[['unified/'+code+'.json',data]],[['unified/manifest.json',manifest],['after-hours/'+code+'.json',sidecar]]];
    const parts=groups.map((members,i)=>{const archive='history-00'+(i+1)+'.zip',bytes=zip(members);writeFileSync(join(bundleDirectory,archive),bytes);return {archive,bytes:bytes.length,sha256:hash(bytes),uncompressed_bytes:members.reduce((n,[,v])=>n+v.length,0),files:members.map(([path,v])=>({path,bytes:v.length,sha256:hash(v)}))};});
    const descriptor={schema:'mquant.paper-unified-history-bundle.v1',id:'test-'+hash(data).slice(0,12),adjust:'none',volume_unit:'shares',amount_unit:'yuan',contains_accounts:false,contains_credentials:false,start:saved.target_start,end:saved.as_of,stock_count:1,daily_bars:2,monthly_bars:1,after_hours_known:2,stocks:[{code,name,bars:2,months:1,first:saved.first_date,last:saved.last_date,after_hours_known:2}],parts,archive_bytes:parts.reduce((n,p)=>n+p.bytes,0),uncompressed_bytes:parts.reduce((n,p)=>n+p.uncompressed_bytes,0)};
    writeFileSync(join(bundleDirectory,'bundle.json'),JSON.stringify(descriptor));return descriptor;
  }
  build();const options={projectRoot:root,bundleDirectory,now:()=>new Date('2026-12-05T12:00:00+08:00')};
  return {root,bundleDirectory,library,saved,build,options,cache:join(root,'outputs/live-market-data/unified-history/'+code+'.json'),cleanup:()=>rmSync(root,{recursive:true,force:true})};
}
test('fresh installation restores exact daily fields and directly powers unified daily/monthly charts',()=>{
  const f=fixture();try{
    const report=initializeUnifiedHistoryBundle(f.options);assert.equal(report.state,'initialized');assert.equal(report.imported,3);assert.equal(report.cache_complete,true);
    assert.deepEqual(JSON.parse(readFileSync(f.cache)),f.saved);
    const stock=createUnifiedHistory({projectRoot:f.root,runtimeRoot:join(f.root,'outputs/live-market-data'),now:f.options.now}).get('300001').symbols[0];
    assert.equal(stock.day.length,2);assert.equal(stock.day[0].v,286.39);assert.equal(stock.monthly.length,1);assert.equal(stock.monthly[0].afterHoursVolume,2);assert.equal(stock.monthly[0].afterHoursAmount,2000);
    const stamp=statSync(f.cache).mtimeMs,receipt=readFileSync(join(f.cache,'..','bundle-receipt.json'));
    assert.equal(initializeUnifiedHistoryBundle(f.options).state,'already_present');assert.equal(statSync(f.cache).mtimeMs,stamp);assert.deepEqual(readFileSync(join(f.cache,'..','bundle-receipt.json')),receipt);
  }finally{f.cleanup();}
});
test('check-only fully validates a clean bundle without creating runtime files',()=>{
  const f=fixture();try{const r=initializeUnifiedHistoryBundle({...f.options,checkOnly:true});assert.equal(r.state,'needs_initialization');assert.equal(r.missing,3);assert.equal(existsSync(join(f.root,'outputs')),false);}finally{f.cleanup();}
});
test('a corrupt later part prevents publication of the earlier valid part',()=>{
  const f=fixture();try{const path=join(f.bundleDirectory,'history-002.zip'),data=readFileSync(path);data[0]^=1;writeFileSync(path,data);assert.equal(initializeUnifiedHistoryBundle(f.options).state,'failed');assert.equal(existsSync(join(f.root,'outputs')),false);}finally{f.cleanup();}
});
test('changed source units, duplicate paths and stock-library mismatch cannot initialize',()=>{
  for(const invalid of ['units','duplicate','library']){
    const f=fixture();try{
      if(invalid==='units'){f.saved.volume_unit='hands';f.build();}
      if(invalid==='duplicate'){const d=f.build();d.parts[1].files[0].path=d.parts[0].files[0].path;writeFileSync(join(f.bundleDirectory,'bundle.json'),JSON.stringify(d));}
      if(invalid==='library')writeFileSync(f.library,JSON.stringify({stocks:[]}));
      assert.equal(initializeUnifiedHistoryBundle(f.options).state,invalid==='library'?'configuration_changed':'failed');assert.equal(existsSync(join(f.root,'outputs')),false);
    }finally{f.cleanup();}
  }
});
test('a new bundle updates only unchanged seed files and preserves local edits and account bytes',()=>{
  const f=fixture();try{
    assert.equal(initializeUnifiedHistoryBundle(f.options).cache_complete,true);
    f.saved.rows[0].amount=286391;f.build();const updated=initializeUnifiedHistoryBundle(f.options);assert.equal(updated.updated,2,JSON.stringify(updated));assert.equal(updated.cache_complete,true);
    const local=JSON.parse(readFileSync(f.cache));local.rows[0].amount=42;writeFileSync(f.cache,JSON.stringify(local));
    const account=join(f.root,'outputs/live-market-data/paper-replay/active.json');mkdirSync(join(account,'..'),{recursive:true});writeFileSync(account,'private account bytes');
    f.saved.rows[0].amount=286392;f.build();const r=initializeUnifiedHistoryBundle(f.options);assert.equal(r.state,'local_data_preserved');assert.equal(r.local_differences,1);assert.equal(r.cache_complete,false);
    assert.equal(JSON.parse(readFileSync(f.cache)).rows[0].amount,42);assert.equal(readFileSync(account,'utf8'),'private account bytes');
    const receipt=JSON.parse(readFileSync(join(f.cache,'..','bundle-receipt.json')));assert.equal(receipt.complete,false);assert.equal(receipt.files['unified/300001.json'],undefined);assert.ok(receipt.files['unified/manifest.json']);
  }finally{f.cleanup();}
});
