import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createPaperInputArchive} from '../backtest/paper-input-archive.mjs';
const a='a'.repeat(64),b='b'.repeat(64);
const write=(file,value)=>{mkdirSync(dirname(file),{recursive:true});writeFileSync(file,JSON.stringify(value));};
function setup(t){
  const root=mkdtempSync(join(tmpdir(),'mquant-input-archive-')),storageRoot=join(root,'outputs/paper-backtest-inputs');t.after(()=>rmSync(root,{recursive:true,force:true}));
  const manifest={schema:'paper-backtest-input-manifest.v1',snapshotId:a,sha256:a,dataSource:'paper-daily',createdAt:'2026-12-08T12:00:00Z',period:{start:'2026-11-09',end:'2026-11-13',warmupStart:'2025-09-01'},stocks:300,sessions:5,bytes:100,strategies:['core_volume_price_trend_v1'],inputBinding:{counts:{stocks:300,paperRows:10,suspensionRows:0},publicationTarget:'2026-12-07',metadataSnapshotId:b}};
  const seed=(id,m=manifest)=>{write(join(storageRoot,'snapshots',id,'manifest.json'),m);write(join(storageRoot,'snapshots',id,'data.json'),{privateBars:'not exposed by catalog'});};seed(a);
  const resolver=id=>{assert.equal(id,a);return {manifest,snapshot:{paperInput:{...manifest.inputBinding,factorRebuild:{formulaSha256:a,scriptSha256:b},publicationSha256:b,publicationRunId:'publication'}}};};
  const archive=createPaperInputArchive({projectRoot:root,storageRoot,resolveInput:resolver});return {root,storageRoot,manifest,archive,seed};
}

test('仅列出独立输入目录，原行情、QA与模拟账户中的版本不进入正式档案',t=>{
  const {root,manifest,archive}=setup(t);
  for(const base of ['outputs/live-market-data/qa/test','outputs/core-backtest','outputs/live-market-data/paper-backtest'])write(join(root,base,'snapshots',b,'manifest.json'),{...manifest,snapshotId:b,sha256:b});
  assert.deepEqual(archive.list().archives.map(row=>row.snapshotId),[a]);assert.equal(archive.list().archives[0].verification,'verify_on_open');
  const detail=archive.detail(a);assert.equal(detail.verification,'sha256_verified');assert.equal(typeof detail.stocks,'number');assert.equal(JSON.stringify(detail).includes('privateBars'),false);assert.equal(detail.isolation.accountsStoredSeparately,true);
});

test('档案身份、缺失数据及未完成版本明确阻断，分页与路径参数受限',t=>{
  const {storageRoot,manifest,archive,seed}=setup(t);seed(b,{...manifest,snapshotId:a,sha256:a});
  assert.equal(archive.list().archives.find(row=>row.snapshotId===b).status,'unavailable');
  for(const query of [{path:'elsewhere'},{offset:-1},{limit:1000},[]])assert.throws(()=>archive.list(query));
  assert.throws(()=>archive.detail('../escape'),/ID无效/);
  const m=join(storageRoot,'snapshots',a,'manifest.json');write(m,{...manifest,period:{start:'2026-11-31',end:'2026-12-01'}});assert.throws(()=>archive.detail(a),/清单/);
  write(m,manifest);rmSync(join(storageRoot,'snapshots',a,'data.json'));assert.throws(()=>archive.detail(a),/数据文件缺失/);
});

test('关联回测严格匹配来源、数据SHA和配置；账户与旧清单保持只读',t=>{
  const {root,storageRoot,manifest,archive}=setup(t),config={period:{start:'2026-11-09',end:'2026-11-13'}};
  const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];
  for(let i=0;i<ids.length;i++){
    const id=ids[i],folder=join(root,'outputs/core-backtest/runs',id),job={runId:id,status:'succeeded',dataSource:i===1?'audited-core':'paper-daily',snapshotId:i===2?b:a,strategyId:'core_volume_price_trend_v1',configHash:a,config};
    const report={runId:id,status:'succeeded',provenance:{inputDataSource:'paper-daily',snapshotId:a},strategy:{id:job.strategyId,name:'原量价策略'},configHash:a,config:i===3?{period:{start:'2026-11-02',end:'2026-11-27'}}:config};
    write(join(folder,'job.json'),job);write(join(folder,'result.json'),report);
  }
  const account=join(root,'outputs/live-market-data/paper-backtest/keep/account.json'),latest=join(storageRoot,'latest-snapshot.json'),m=join(storageRoot,'snapshots',a,'manifest.json');
  write(account,{snapshotId:a,privateAccount:'keep'});write(latest,{...manifest,snapshotId:b,sha256:b});
  const before=[account,latest,m].map(file=>readFileSync(file));assert.deepEqual(archive.detail(a).runs.map(row=>row.runId),[ids[0]]);
  assert.equal(JSON.stringify(archive.detail(a)).includes('privateAccount'),false);
  [account,latest,m].forEach((file,i)=>assert.deepEqual(readFileSync(file),before[i]));
});
