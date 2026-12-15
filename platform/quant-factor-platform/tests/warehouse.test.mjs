import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {createWarehouse} from '../warehouse.mjs';

test('new datasets, overrides, lost files and recovery survive repeated scans',async t=>{
  const projectRoot=mkdtempSync(join(tmpdir(),'quant-catalog-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}));
  const api=createWarehouse({projectRoot,pythonExecutable:process.env.PYTHON||'python'});
  function add(path,value='{}'){
    const file=join(projectRoot,path);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,value);return file;
  }
  add('other/incoming/季报.xlsx');add('outputs/live-market-data/paper-ai/ledger.json');
  add('outputs/live-market-data/daily-warehouse/current.json');
  add('outputs/live-market-data/daily-warehouse/test.sqlite');
  add('newFolder/extra/xyz.json');add('misc/.env.local');add('outputs/qa/paper-market/daily.csv');
  const bar=add('unknown/kline/600000.csv','date,close');
  const run=api.scan();assert.equal(api.scan(),run);
  assert.equal(await run,true);
  const init=await api.read();
  assert.equal(init.scans[0].added,3);
  assert.ok(init.groups.some(x=>x.category==='finance'));
  const g=init.groups.find(x=>x.kind==='other');
  await api.read('label',{folder:g.folder,kind:g.kind,assigned:'strategy'});
  add('newFolder/extra/new.json');
  add('other/incoming/季报.xlsx','changed');
  unlinkSync(bar);
  assert.equal(await api.scan(),true);
  const next=await api.read();
  assert.equal(next.scans[0].added,1);
  assert.equal(next.scans[0].updated,1);
  assert.equal(next.scans[0].lost,1);
  assert.equal((await api.read('files',{type:'strategy'})).total,2);
  assert.equal((await api.read('files',{q:'600000'})).total,0);
  assert.equal((await api.read('files',{state:'missing'})).total,1);
  add('unknown/kline/600000.csv','date,close');
  assert.equal(await api.scan(),true);
  assert.equal((await api.read()).scans[0].restored,1);
  assert.equal((await api.read('files',{q:'600000'})).total,1);
  await assert.rejects(api.read('label',{folder:'../../',kind:'other',assigned:'bars'}));
});

test('warehouse routes alias and legacy reads through the same provider and never accepts file paths',async()=>{
  const errors=[],calls=[];
  const api=createWarehouse({projectRoot:tmpdir(),sendJson:(_,body,status)=>errors.push(status)});
  const deliver=(req,res,path)=>calls.push([req.url,path]);
  for(const path of ['/paper/api/market','/api/warehouse/read/market','/api/warehouse/read/__proto__','/api/warehouse/read/no-such-file']){
    await api.dispatchRead({url:path+'?code=600000'},null,path,deliver);
  }
  assert.deepEqual(errors,[404,404]);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(api.state().usage[0].count,2);
});
import {publishedKline} from '../warehouse-kline.mjs';
import {warehouseReaders} from '../warehouse-paths.mjs';

test('pressure chart binds published symbol and preserves units, dates and earlier batch labels',()=>{
  assert.equal(warehouseReaders.kline,'/position-stress-api/kline-search');
  const code='600000',name='浦发银行',target='2026-12-14';
  const symbol={code,name,provenance:{adjust:'none',daily:'unified',dailyCollection:{runId:'batch',checkedThrough:target}},
    day:[{d:target,o:9,h:12,l:8,c:10,v:123.45,amount:null}]};
  const feed={meta:{mode:'a-share-unified',publication:{target,runId:'batch'}},symbols:[symbol]};
  const market={
    dailyUniverse:({query})=>({records:[code,name].includes(query)?[{code,name}]:[]}),
    get:(source,options)=>{assert.equal(source,'a-share-unified');assert.deepEqual(options,{code});return feed;}
  };
  const {item}=publishedKline(market,name);
  assert.equal(item.publication.current,true);
  assert.equal(item.rows[0].volume,123.45);
  assert.equal(item.rows[0].amount,null);
  assert.equal(item.rows[0].security,'600000.XSHG');
  assert.deepEqual(publishedKline(market,'600000.XSHG').item,item);
  assert.throws(()=>publishedKline(market,'123456'),{status:404});
  feed.meta.publication.runId='next';assert.match(publishedKline(market,code).message,/历史批次/);
  symbol.provenance.dailyCollection.checkedThrough='2026-12-11';
  assert.throws(()=>publishedKline(market,name),/核验范围/);
  delete symbol.provenance.dailyCollection;
  assert.throws(()=>publishedKline(market,code),/发布日K回执/);
});

test('supply receipts stay separate from request counts and retain the latest version per source',async()=>{
  const api=createWarehouse({projectRoot:tmpdir()});
  const path='/api/warehouse/read/kline';
  await api.dispatchRead({url:path},null,path,()=>{});
  assert.equal(api.state().usage[0].name,'仓位压力测试');
  assert.deepEqual(api.state().supply,[]);
  api.supplied('仓位压力测试','不复权日K','first');
  api.supplied('仓位压力测试','不复权日K','next');
  const [r]=api.state().supply;
  assert.equal(r.count,2);assert.equal(r.version,'next');
  assert.equal(api.state().usage[0].count,1);
});
