import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {createReceivedDataBrowser} from '../paper-received-data.mjs';
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mquant-received-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const paperRoot=path.join(root,'paper-only'),keys=[],accountId=crypto.randomUUID(),payloads=[];let verifies=0;
  for(const [engine,account]of [['core',accountId],['short',null]]){
    const id=crypto.randomUUID(),key=engine+'-'+id,dir=path.join(paperRoot,'packages',key),files=[],folder=engine==='core'?'core-backtest':'short-backtest';
    const put=(relative,value)=>{const bytes=Buffer.from(JSON.stringify(value));const file=path.join(dir,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);files.push({path:relative,bytes:bytes.length,sha256:hash(bytes)});return file;};
    const job={runId:id,status:'succeeded',strategyId:engine==='core'?'core_volume_price_trend_v1':'report_only',snapshotId:'a'.repeat(64),config:{period:{start:'2026-11-02',end:'2026-11-03'},account:{initialCash:100000}}};
    put('project/outputs/'+folder+'/runs/'+id+'/job.json',job);put('project/outputs/'+folder+'/runs/'+id+'/result.json',{private:'private-report-must-not-export',futureTrade:'2026-11-03'});
    if(account){put('project/outputs/core-backtest/latest-snapshot.json',{snapshotId:job.snapshotId,period:{start:'2026-11-02',end:'2026-11-03'},stocks:2,sessions:2});payloads.push(put('project/outputs/core-backtest/snapshots/'+job.snapshotId+'/data.json',{private:'frozen-payload'}));}
    const receipt={schema:'paper-auto-sync-receipt.v1',key,engine,runId:id,snapshotId:job.snapshotId,accountId:account,createdAt:'2026-12-11T10:00:00Z',files,reportSha256:files[1].sha256,reason:account?null:'执行未适配'};fs.writeFileSync(path.join(dir,'receipt.json'),JSON.stringify(receipt));keys.push(key);
  }
  const broken='core-'+crypto.randomUUID();fs.mkdirSync(path.join(paperRoot,'packages',broken),{recursive:true});keys.push(broken);
  const viewer=createReceivedDataBrowser({paperRoot,verifyPackage:key=>{verifies++;const dir=path.join(paperRoot,'packages',key),receipt=JSON.parse(fs.readFileSync(path.join(dir,'receipt.json')));for(const file of receipt.files)assert.equal(hash(fs.readFileSync(path.join(dir,file.path))),file.sha256);},getAccount:id=>({id,status:'ready',currentDate:'2026-11-02',revision:1,cursor:0,totalDays:2}),getChart:(id,code='000001')=>({code,name:'测试股票',source:'isolated-fixture',symbols:[{code:'000001',name:'平安银行'},{code:'000002',name:'<img onerror=alert(1)>'}],bars:[{date:'2026-11-01',open:10,high:11,low:9,close:10,volume:100},{date:'2026-11-02',open:10,high:11,low:9,close:10,volume:100},{date:'2026-11-03',open:99,high:100,low:98,close:99,volume:200}]})});
  return {root,paperRoot,keys,accountId,viewer,payloads,verifies:()=>verifies};
}
test('catalog reads receiving records only, classifies reports and damaged entries, searches and paginates',t=>{
  const f=fixture(t),value=f.viewer.catalog();assert.deepEqual(value.counts,{packages:3,accounts:1,reportOnly:1,damaged:1});assert.equal(f.verifies(),0);assert.equal(f.viewer.catalog({state:'reference_only'}).total,1);assert.equal(f.viewer.catalog({state:'damaged'}).total,1);assert.equal(f.viewer.catalog({search:f.keys[0]}).rows[0].key,f.keys[0]);assert.equal(f.viewer.catalog({offset:1,limit:1}).rows.length,1);assert.equal(fs.existsSync(path.join(f.root,'outputs')),false);
});
test('detail verifies files, exposes metadata and current cursor but never full reference result',t=>{
  const f=fixture(t),detail=f.viewer.detail({key:f.keys[0]});assert.equal(detail.verification,'sha256_verified');assert.equal(detail.input.stocks,2);assert.equal(detail.account.id,f.accountId);assert.equal(detail.visibleThrough,'2026-11-02');assert.ok(!JSON.stringify(detail).includes('private-report-must-not-export'));assert.ok(!JSON.stringify(detail).includes('futureTrade'));assert.equal(f.verifies(),1);
});
test('report-only packages have an honest empty market view and no fabricated account',t=>{
  const f=fixture(t),detail=f.viewer.detail({key:f.keys[1]});assert.equal(detail.account,null);assert.equal(detail.input,null);assert.equal(detail.files.length,2);assert.throws(()=>f.viewer.stocks({key:f.keys[1]}),/尚无模拟行情/);
});
test('stock and candle reads remain bounded by the current simulation date',t=>{
  const f=fixture(t),stocks=f.viewer.stocks({key:f.keys[0],search:'000001'});assert.equal(stocks.total,1);const bars=f.viewer.bars({key:f.keys[0],code:'000001',limit:1});assert.equal(bars.bars.length,1);assert.equal(bars.bars[0].date,'2026-11-02');assert.ok(!JSON.stringify(bars).includes('2026-11-03'));
});
test('unknown parameters, paths, invalid symbols and oversized pages fail closed',t=>{
  const f=fixture(t);for(const input of [{path:'../x'},{limit:101},{offset:-1},{state:'unknown'}])assert.throws(()=>f.viewer.catalog(input));for(const input of [{key:'../../escape'},{key:f.keys[0],path:'x'}])assert.throws(()=>f.viewer.detail(input));assert.throws(()=>f.viewer.bars({key:f.keys[0],code:'../x'}));assert.throws(()=>f.viewer.bars({key:f.keys[0],code:'000001',limit:121}));assert.throws(()=>f.viewer.stocks({key:f.keys[0],end:'2099-01-01'}));
});
test('a corrupt payload is not read from the original source or declared verified',t=>{
  const f=fixture(t);fs.appendFileSync(f.payloads[0],' ');assert.throws(()=>f.viewer.detail({key:f.keys[0]}));assert.equal(f.viewer.catalog({state:'account'}).rows[0].verification,'open_to_verify');
});
