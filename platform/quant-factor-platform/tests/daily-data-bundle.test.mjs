import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,copyFileSync,existsSync,readdirSync,unlinkSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {captureDailyBundle,initializeDailyDataBundle,canonical,durableWrite} from '../daily-data-bundle.mjs';
import {createDailyBundleManager} from '../daily-data-bundle-manager.mjs';
import {readDailyCompletion} from '../daily-completion.mjs';
import {readDailyUpdate} from '../paper-daily-update.mjs';
import {createUnifiedHistory} from '../paper-unified-history.mjs';
import {collectionDailyView} from '../assets/collection-model.js';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex'),now=()=>new Date('2026-12-05T12:00:00+08:00');
const write=(file,value)=>{mkdirSync(dirname(file),{recursive:true});const text=typeof value==='string'?value:JSON.stringify(value);writeFileSync(file,text);return sha(text);};
const read=file=>JSON.parse(readFileSync(file,'utf8'));
test('concurrent immutable publication accepts identical bytes only and cleans up temp files',()=>{
  const folder=mkdtempSync(join(tmpdir(),'mquant-immutable-')),file=join(folder,'data.json');
  durableWrite(file,'first',{exclusive:true});
  durableWrite(file,'first',{exclusive:true});
  assert.throws(()=>durableWrite(file,'different',{exclusive:true}));
  assert.equal(readFileSync(file,'utf8'),'first');
  assert.deepEqual(readdirSync(folder),['data.json']);
});
const bar=d=>({d,o:10,h:11,l:9,c:10,volume_shares:1000,amount:10000,fieldSources:{}});
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'mquant-daily-bundle-')),runtime=join(root,'outputs/live-market-data'),folder=join(runtime,'all-market-daily'),bundle=join(root,'data-bundles/paper-unified-history/daily');
  const library={version:7,stocks:[{code:'000001',name:'一'},{code:'600000',name:'二'},{code:'920319',name:'新股'}]};
  write(join(root,'platform/quant-factor-platform/config/stock-library.json'),library);write(join(root,'data-bundles/paper-unified-history/bundle.json'),{id:'fixture-base'});
  write(join(runtime,'calendar.json'),{dates:['2026-12-03','2026-12-04','2026-12-07']});write(join(folder,'universe.json'),{checked_date:'2026-12-04',complete:true,stocks:library.stocks});write(join(folder,'rollout.json'),{stage_index:4});
  const publication={schema:'mquant.paper-daily-records.v1',last_run:'a'.repeat(32),target:'2026-12-04',updated_at:'2026-12-04T19:00:00+08:00',last_codes:['000001','920319'],codes:{}},index={schema:'mquant.daily-update-index.v1',codes:{}};
  for(const stock of library.stocks){let base=null,baseHash=null;if(stock.code!=='920319'){base={schema:'mquant.unified-history.v1',provider:'mquant.unified.daily.raw',code:stock.code,name:stock.name,adjust:'none',volume_unit:'shares',amount_unit:'yuan',target_start:'2026-12-01',as_of:'2026-12-03',count:1,rows:[bar('2026-12-03')]};baseHash=write(join(runtime,'unified-history',stock.code+'.json'),base);}
    let overlayHash=null,rows=base?.rows||[],dataDate='2026-12-03',checkedThrough=dataDate;
    if(stock.code!=='600000'){rows=[...rows,bar('2026-12-04')];dataDate=checkedThrough='2026-12-04';const overlay={schema:'mquant.daily-update-overlay.v1',code:stock.code,name:stock.name,base_sha256:baseHash,adjust:'none',volume_unit:'shares',amount_unit:'yuan',checked_through:checkedThrough,target_start:'2026-12-01',run_id:publication.last_run,rows};const text=JSON.stringify(overlay);overlayHash=sha(text);const file='overlays/'+stock.code+'.'+overlayHash+'.json';write(join(runtime,'daily-updates',file),text);index.codes[stock.code]={file,sha256:overlayHash,as_of:dataDate,rows:rows.length};}
    publication.codes[stock.code]={code:stock.code,name:stock.name,run_id:checkedThrough===publication.target?publication.last_run:'old',checked_through:checkedThrough,data_date:dataDate,rows:rows.length,fingerprint:{base:baseHash,overlay:overlayHash},evidence:'original-only.gz'};
  }
  write(join(runtime,'daily-updates/index.json'),index);write(join(runtime,'paper-market/daily-records.json'),publication);
  const results={run_id:publication.last_run,expected_date:publication.target,stocks:library.stocks.map(stock=>({...publication.codes[stock.code],state:stock.code==='600000'?'stale':'fresh',reason:stock.code==='600000'?'保留缺口':''}))};
  const run={schema:'all-market-daily.v1',mode:'unified-incremental',run_id:publication.last_run,state:'partial',stage_index:4,stage_size:3,universe_total:3,checked_date:publication.target,expected_date:publication.target,started_at:'2026-12-04T18:30:00+08:00',finished_at:'2026-12-04T19:00:00+08:00',coverage:{total:3,processed:3,fresh:2,stale:1,failed:0},scope_complete:false,universe_complete:false};
  write(join(folder,'runs',run.run_id+'.json'),run);write(join(folder,'results.json'),results);write(join(folder,'status.json'),{state:'interrupted',run_id:'b'.repeat(32),coverage:{total:3,processed:1,fresh:1,stale:0,failed:0}});
  function client(){const target=mkdtempSync(join(tmpdir(),'mquant-daily-client-'));write(join(target,'platform/quant-factor-platform/config/stock-library.json'),library);for(const stock of library.stocks){const source=join(runtime,'unified-history',stock.code+'.json');if(existsSync(source)){mkdirSync(join(target,'outputs/live-market-data/unified-history'),{recursive:true});copyFileSync(source,join(target,'outputs/live-market-data/unified-history',stock.code+'.json'));}}return target;}
  return {root,runtime,folder,bundle,library,publication,results,run,client};
}

test('重启的中断进度与完整保存的核验结果分开，异常数量不被清零',()=>{
  const f=fixture(),saved=readDailyCompletion(f.runtime);assert.equal(saved.coverage.fresh,2);assert.equal(saved.coverage.stale,1);
  const view=collectionDailyView({...read(join(f.folder,'status.json')),expected_date:'2026-12-04',last_completed:saved});
  assert.equal(view.usingSaved,true);assert.equal(view.fresh,2);assert.equal(view.total,3);assert.equal(view.held,1);assert.equal(view.taskCoverage.processed,1);assert.equal(view.issues.length,1);
});
test('自动归档只包含小型增量及核验回执，空目录导入后行情与原机器完全一致',()=>{
  const f=fixture(),status=captureDailyBundle({projectRoot:f.root,bundleDirectory:f.bundle,now});assert.equal(status.state,'saved');assert.equal(status.stocks,3);
  const target=f.client(),account=join(target,'outputs/live-market-data/paper-desk/protected.json');write(account,{cash:12345});const before=readFileSync(account);
  const installed=initializeDailyDataBundle({projectRoot:target,bundleDirectory:f.bundle,now});assert.equal(installed.state,'initialized',installed.message);assert.equal(installed.imported,3);assert.deepEqual(readFileSync(account),before);
  const original=createUnifiedHistory({projectRoot:f.root,runtimeRoot:f.runtime,now}),restored=createUnifiedHistory({projectRoot:target,runtimeRoot:join(target,'outputs/live-market-data'),now});
  for(const stock of f.library.stocks){const a=original.get(stock.code).symbols[0],b=restored.get(stock.code).symbols[0];assert.deepEqual(b.day,a.day);assert.deepEqual(b.monthly,a.monthly);}
  assert.equal(readDailyCompletion(join(target,'outputs/live-market-data')).coverage.fresh,2);
  assert.equal(initializeDailyDataBundle({projectRoot:target,bundleDirectory:f.bundle,now}).state,'already_present');
  const installedIndex=read(join(target,'outputs/live-market-data/daily-updates/index.json')),entry=installedIndex.codes['000001'],overlay=read(join(target,'outputs/live-market-data/daily-updates',entry.file));assert.equal(overlay.rows.length,1);
  assert.equal(read(join(target,'outputs/live-market-data/all-market-daily/receipts/2026-12-04-000001.json')).fingerprint.overlay,entry.sha256);
});
test('原机器归档及重启不改原始覆盖层、发布回执和进行中进度',()=>{
  const f=fixture(),paths=['paper-market/daily-records.json','daily-updates/index.json','all-market-daily/status.json'],before=paths.map(path=>sha(readFileSync(join(f.runtime,path))));
  captureDailyBundle({projectRoot:f.root,bundleDirectory:f.bundle,now});assert.equal(initializeDailyDataBundle({projectRoot:f.root,bundleDirectory:f.bundle,now}).state,'already_present');
  assert.deepEqual(paths.map(path=>sha(readFileSync(join(f.runtime,path)))),before);
});
test('清单指针、压缩包或基包被改动时阻断，不切发布索引',()=>{
  const f=fixture();captureDailyBundle({projectRoot:f.root,bundleDirectory:f.bundle,now});const pointer=read(join(f.bundle,'latest.json')),descriptor=read(join(f.bundle,pointer.manifest));
  const target=f.client(),base=join(target,'outputs/live-market-data/unified-history/000001.json');writeFileSync(base,readFileSync(base)+' ');
  assert.equal(initializeDailyDataBundle({projectRoot:target,bundleDirectory:f.bundle,now}).state,'failed');assert.equal(existsSync(join(target,'outputs/live-market-data/paper-market/daily-records.json')),false);
  const part=join(f.bundle,descriptor.parts[0].file);writeFileSync(part,readFileSync(part).subarray(0,25));
  const clean=f.client(),result=initializeDailyDataBundle({projectRoot:clean,bundleDirectory:f.bundle,now});assert.equal(result.state,'failed');assert.match(result.message,/SHA/);assert.equal(existsSync(join(clean,'outputs/live-market-data/daily-updates')),false);
});
test('只检查不写入；未完成或未来轮次不能归档',()=>{
  const f=fixture();captureDailyBundle({projectRoot:f.root,bundleDirectory:f.bundle,now});const target=f.client(),before=readdirSync(join(target,'outputs/live-market-data'));
  assert.equal(initializeDailyDataBundle({projectRoot:target,bundleDirectory:f.bundle,checkOnly:true,now}).state,'present');assert.deepEqual(readdirSync(join(target,'outputs/live-market-data')),before);
  write(join(f.folder,'runs',f.run.run_id+'.json'),{...f.run,coverage:{...f.run.coverage,processed:1}});assert.throws(()=>captureDailyBundle({projectRoot:f.root,bundleDirectory:f.bundle,now}),/完整保存/);
  write(join(f.folder,'runs',f.run.run_id+'.json'),f.run);assert.throws(()=>captureDailyBundle({projectRoot:f.root,bundleDirectory:f.bundle,now:()=>new Date('2026-12-04T15:00:00+08:00')}),/闭合/);
});
test('本机相同或更新的合格版本保留，新的导入不覆盖现有任务状态',()=>{
  const f=fixture();captureDailyBundle({projectRoot:f.root,bundleDirectory:f.bundle,now});const target=f.client(),runtime=join(target,'outputs/live-market-data');
  const task={state:'interrupted',run_id:'c'.repeat(32),coverage:{total:3,processed:1,fresh:1,stale:0,failed:0}};write(join(runtime,'all-market-daily/status.json'),task);
  assert.equal(initializeDailyDataBundle({projectRoot:target,bundleDirectory:f.bundle,now}).state,'initialized');assert.deepEqual(read(join(runtime,'all-market-daily/status.json')),task);
});
test('自动归档后台去重，失败保留已有包并退让重试',()=>{
  const f=fixture(),worker=new EventEmitter();let starts=0;const manager=createDailyBundleManager({projectRoot:f.root,bundleDirectory:f.bundle,now,workerFactory:()=>{starts++;return worker;}});
  assert.equal(manager.sync(),true);assert.equal(manager.sync(),false);worker.emit('message',{type:'failure',message:'fixture interrupted'});assert.equal(manager.status().state,'failed');assert.equal(manager.sync(),false);assert.equal(starts,1);
});
test('丢失的已归档覆盖层可恢复，相同日期的新数据和原有文件不被回退',()=>{
  const f=fixture();captureDailyBundle({projectRoot:f.root,bundleDirectory:f.bundle,now});const target=f.client(),runtime=join(target,'outputs/live-market-data');
  assert.equal(initializeDailyDataBundle({projectRoot:target,bundleDirectory:f.bundle,now}).state,'initialized');
  const index=read(join(runtime,'daily-updates/index.json')),file=join(runtime,'daily-updates',index.codes['000001'].file);unlinkSync(file);
  const result=initializeDailyDataBundle({projectRoot:target,bundleDirectory:f.bundle,now});assert.equal(result.state,'initialized',result.message);assert.equal(existsSync(file),true);
});
