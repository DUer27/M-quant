import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,chmodSync,readdirSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {digest,openDailyReader,withDailyReader,readPointer,warehouseDir,stamp,publicationPath} from '../daily-warehouse.mjs';
import {buildDailyWarehouse} from '../daily-warehouse-builder.mjs';
import {createDailyWarehouseManager} from '../daily-warehouse-manager.mjs';
import {createUnifiedHistory} from '../paper-unified-history.mjs';
import {runGapAudit} from '../backtest/gap-audit-worker.mjs';

function fixture(t){
  const projectRoot=mkdtempSync(join(tmpdir(),'mquant-warehouse-'));
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true,maxRetries:3}));
  const runtime=join(projectRoot,'outputs/live-market-data'),dir=warehouseDir(runtime);
  const put=(path,data)=>{
    mkdirSync(dirname(path),{recursive:true});
    const bytes=JSON.stringify(data);
    writeFileSync(path,bytes);
    return digest(bytes);
  };
  const dates=[];
  for(let ms=Date.parse('2025-01-06');dates.length<131;ms+=86400000){
    if(![0,6].includes(new Date(ms).getUTCDay()))dates.push(new Date(ms).toISOString().slice(0,10));
  }
  const target=dates.at(-1),now=new Date(target+'T20:00:00+08:00');
  const pub={schema:'mquant.paper-daily-records.v1',target,last_codes:['000001','000002','000003'],codes:{}};
  const rows=dates.map((d,i)=>({d,o:10,h:11,l:9,c:10,volume_shares:1000+i,amount:10*(1000+i),source:'fixture'}));
  put(join(runtime,'calendar.json'),{dates:[...dates,'2099-01-01']});
  put(join(projectRoot,'platform/quant-factor-platform/config/stock-library.json'),
    {version:1,stocks:pub.last_codes.map(code=>({code,name:code,daily:true}))});
  const basePath=code=>join(runtime,'unified-history',code+'.json');
  function stock(code,added=0){
    const info={code,name:code,adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:dates[0]};
    const size=code==='000001'?128:code==='000002'?0:131;
    const base=size?put(basePath(code),{...info,schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',
      count:size,as_of:dates[size-1],rows:rows.slice(0,size)}):null;
    let overlay=null;
    if(size<rows.length){
      const data={...info,schema:'mquant.daily-update-overlay.v1',base_sha256:base,checked_through:target,
        run_id:'revision-'+added,rows:rows.slice(size).map(row=>({...row,amount:row.amount+added}))};
      overlay=digest(JSON.stringify(data));
      put(join(runtime,'daily-updates/overlays',code+'.'+overlay+'.json'),data);
    }
    pub.codes[code]={code,rows:rows.length,data_date:target,checked_through:target,fingerprint:{base,overlay}};
  }
  for(const code of pub.last_codes)stock(code);
  const publish=()=>put(publicationPath(runtime),pub);
  publish();
  const options=()=>{
    const bytes=readFileSync(publicationPath(runtime));
    return {runtime,publication:JSON.parse(bytes),publicationHash:digest(bytes),today:target};
  };
  const build=(args={})=>buildDailyWarehouse({projectRoot,now,...args});
  return {projectRoot,runtime,dir,pub,stock,dates,rows,target,now,basePath,publish,options,build,put};
}

test('分块查询覆盖基包、仅增量、混合历史，日月线和区间缺口检查与原文件一致',t=>{
  const {projectRoot,runtime,dates,options,now,build}=fixture(t);
  const chart=()=>createUnifiedHistory({projectRoot,runtimeRoot:runtime,now:()=>now}).get();
  function audit(){
    const result=runGapAudit({projectRoot,id:'test',query:{start:dates[63],end:dates[128]}});
    delete result.finishedAt;
    return result;
  }
  const prior=chart(),before=audit();
  assert.equal(before.counts.readable,3);
  assert.equal(build().bars,393);
  assert.deepEqual(chart(),prior);
  assert.deepEqual(audit(),before);
  withDailyReader(options(),reader=>{
    for(const code of ['000001','000002','000003']){
      const full=reader.get(code),range=reader.get(code,{start:dates[63],end:dates[128]});
      assert.deepEqual(range.rows,full.rows.slice(63,129));
      assert.equal(range.count,131);
      assert.deepEqual([range.first_date,range.last_date],[dates[0],dates[130]]);
      assert.deepEqual(reader.get(code,{end:'2024-01-01'}).rows,[]);
      assert.deepEqual(reader.get(code,{start:'2026-01-01'}).rows,[]);
    }
    assert.deepEqual(reader.stats,{indexed:12,original:0});
    assert.throws(()=>reader.get('000001',{start:'2025-02-29'}),/日期/);
    assert.throws(()=>reader.get('000001',{start:dates[10],end:dates[0]}),/日期/);
    assert.throws(()=>reader.get('../bad'),/代码/);
    assert.throws(()=>reader.get('000004'),/回执/);
  });
});

test('相同目标日修订触发新索引，旧连接仍读原发布，未改变的股票可以复用',t=>{
  const {build,stock,publish,options,rows}=fixture(t);
  build();
  const first=openDailyReader(options());
  try{
    stock('000002',9);publish();
    const last=reader=>reader.get('000002').rows.at(-1).amount;
    withDailyReader(options(),reader=>{
      assert.equal(last(reader),rows.at(-1).amount+9);
      assert.deepEqual(reader.stats,{indexed:0,original:1});
    });
    assert.equal(build().reused,2);
    assert.equal(last(first),rows.at(-1).amount);
    assert.equal(first.stats.indexed,1);
    withDailyReader(options(),reader=>{
      assert.equal(last(reader),rows.at(-1).amount+9);
      assert.equal(reader.stats.indexed,1);
    });
  }finally{first.close();}
});

test('发布、日历或源文件在构建中变化时保留旧版本，清理未发布文件',t=>{
  const {build,dir,runtime,pub,publish,basePath}=fixture(t);
  const prior=build();
  assert.throws(()=>build({onProgress(){pub.last_run='changed';publish();}}),/变化/);
  assert.throws(()=>build({onProgress(){writeFileSync(join(runtime,'calendar.json'),' ',{flag:'a'});}}),/变化/);
  assert.throws(()=>build({onProgress(){writeFileSync(basePath('000001'),' ',{flag:'a'});}}),/变化/);
  assert.deepEqual(readPointer(runtime),prior);
  assert.deepEqual(readdirSync(dir).sort(),[prior.file,'current.json'].sort());
});

test('禁用、丢失、损坏的仓库可回退，macOS 元数据变动无需重建',t=>{
  const {build,dir,options,put}=fixture(t);
  const p=build(),path=join(dir,p.file);
  const check=(args,indexed)=>withDailyReader({...options(),...args},reader=>{
    assert.equal(reader.get('000001').count,131);
    assert.deepEqual(reader.stats,{indexed,original:1-indexed});
  });
  check({useIndex:false},0);
  chmodSync(path,0o600);
  check({},1);
  const db=new DatabaseSync(path);
  try{db.exec("UPDATE chunks SET payload=x'01' WHERE code='000001' AND seq=1");}finally{db.close();}
  put(join(dir,'current.json'),{...p,fileStamp:stamp(path)});
  check({},0);
  rmSync(path);
  check({},0);
  writeFileSync(join(dir,'current.json'),'{');
  check({},0);
});

test('索引只加速已核验数据，不能绕过日线闭合、原始文件或回执校验',t=>{
  const {build,runtime,options,basePath,pub,dates,target,publish}=fixture(t);
  build();
  assert.throws(()=>build({now:new Date(target+'T16:29:59+08:00')}),/闭合/);
  assert.throws(()=>withDailyReader({...options(),closedThrough:dates[129]},r=>r.get('000001')),/闭合/);
  writeFileSync(basePath('000001'),' ',{flag:'a'});
  assert.throws(()=>withDailyReader(options(),r=>r.get('000001')),/指纹/);
  const overlay=pub.codes['000002'].fingerprint.overlay;
  writeFileSync(join(runtime,'daily-updates/overlays','000002.'+overlay+'.json'),' ',{flag:'a'});
  assert.throws(()=>withDailyReader(options(),r=>r.get('000002')),/SHA/);
  pub.codes['000003'].rows++;publish();
  assert.throws(()=>withDailyReader(options(),r=>r.get('000003')),/条数/);
});

test('自动刷新避开采集，单次只开一个任务，失败后退让且新发布可以重试',t=>{
  const {projectRoot,stock,publish}=fixture(t),workers=[],errors=[];
  let busy=true,ms=0;
  const m=createDailyWarehouseManager({projectRoot,busy:()=>busy,now:()=>ms,report:msg=>errors.push(msg),
    workerFactory:()=>{const worker=new EventEmitter();workers.push(worker);return worker;}});
  assert.equal(m.sync(),false);busy=false;
  assert.equal(m.sync(),true);assert.equal(m.sync(),false);
  workers[0].emit('message',{progress:{processed:1}});
  assert.equal(m.status().progress.processed,1);
  workers[0].emit('error',Error('failed'));
  assert.equal(m.status().state,'fallback');assert.equal(m.sync(),false);
  stock('000002',7);publish();
  assert.equal(m.sync(),true);
  workers[0].emit('exit',1);
  assert.equal(m.status().state,'building');
  workers[1].emit('exit',1);ms+=300001;
  assert.equal(m.sync(),true);assert.equal(errors.length,2);
  const stop=m.schedule();stop();
});

test('真实后台任务建库且重复检查不重建，环境开关覆盖自动刷新和读取',async t=>{
  const {projectRoot,options}=fixture(t);
  const m=createDailyWarehouseManager({projectRoot});
  assert.equal(m.sync(),true);
  for(let i=0;i<500&&m.status().state==='building';i++)await delay(10);
  assert.equal(m.status().state,'ready');assert.equal(m.status().stocks,3);
  assert.equal(m.sync(),false);
  const prior=process.env.MQUANT_DAILY_WAREHOUSE;
  try{
    process.env.MQUANT_DAILY_WAREHOUSE='0';
    assert.equal(m.status().state,'disabled');assert.equal(m.sync(),false);
    withDailyReader({...options(),useIndex:true},r=>{r.get('000001');assert.equal(r.stats.original,1);});
  }finally{
    if(prior===undefined)delete process.env.MQUANT_DAILY_WAREHOUSE;
    else process.env.MQUANT_DAILY_WAREHOUSE=prior;
  }
});
