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
